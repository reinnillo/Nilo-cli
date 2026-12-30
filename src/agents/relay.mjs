import { join } from "node:path";
import { scmFor } from "#core/scm";
import { t, toOwner } from "#core/texts";
import { endSubagents } from "#runtime/live-subagents";
import { riskyApprovals } from "#work/risky-approvals";
import { measureUnownedChanges, recordUnownedMeasure } from "#work/unowned-changes";
import { readJson, sha256, writeJsonAtomic } from "#core/json";
import { exists, ownerHome, resolveProject } from "#core/paths";
import { endOwner } from "#core/process-owners";
import { withReadScope } from "#core/read-scope";
import { nextAction } from "#work/next";
import { listWorkItems } from "#work/work-items";
import { listHumanGates } from "#work/human-gate";
import { autonomySettings, carriedInitiatives, lastPresence, readPresence, recordPresence, recordTurnEnd, relayPaths, releaseLease, renewLeases, SESSION_END_LOCK_MS, takeLease } from "#agents/relay-state";
import { CHAT_ENV, UNATTENDED_ENV, tokenWarnings } from "#autonomy/machine";
import { autonomyReport } from "#autonomy/report";
import { unattendedAuthority } from "#autonomy/activation";
import { inspectionNotice } from "#knowledge/inspection-triage";
import { codexLaunchHook } from "#agents/delegation-store";
import { recallForPrompt } from "#agents/memory-delivery";
import { sessionPurpose, unclaimedWork, worksTheQueue } from "#agents/session-purpose";
import { settleStatusline } from "#agents/statusline";
import { isOpenStatus } from "#work/unit-states";

/**
 * Autonomía de la sesión (A2 y A3, 6.0.0): seguir sin el propietario y el parte
 * de lo que pasó mientras no estaba.
 *
 * Hasta 14.x aquí vivía también el relevo: al límite de contexto, la sesión
 * pasaba el trabajo a otra nueva en segundo plano (`claude --bg`, `codex exec`)
 * y la cadena de relevos decía quién lo llevaba. Sin límite (C1, 15.0.0) no hay
 * a quién relevar (C2): la compactación es la del proveedor, `next` se
 * reinyecta al compactar y el trabajo sigue en la misma sesión.
 *
 * Queda cada decisión de seguir: al terminar un turno con un paso ejecutable que
 * no es del propietario, Stop hace seguir a la sesión mientras el trabajo avance.
 * El estado (presencia, progreso) es de `#agents/relay-state`.
 */

/** Foto del estado para saber qué cambió: HEAD y el estado de cada unit. */
export async function stateSnapshot(root) {
  const items = await listWorkItems(root);
  return { at: new Date().toISOString(), head: await scmFor(root).headId(),
    units: Object.fromEntries(items.map((item) => [item.id, item.status])) };
}

/** Lo que cambió desde una foto: units que cambiaron de estado y commits nuevos de HEAD. */
export async function workSince(root, base) {
  const snapshot = await stateSnapshot(root);
  const units = Object.entries(snapshot.units).filter(([id, status]) => base?.units?.[id] !== status)
    .map(([id, status]) => ({ id, from: base?.units?.[id] ?? null, to: status }));
  const moved = base?.head && snapshot.head && base.head !== snapshot.head;
  const commits = moved ? (await scmFor(root).log(base.head, snapshot.head)).slice(0, 30) : [];
  return { units, commits, snapshot };
}

/**
 * ¿Hay algo que la sesión pueda hacer sin el propietario? No si no hay units
 * abiertas o si el paso es una decisión suya. Ningún comando de Nilo es por sí
 * mismo un gate del propietario (P1, 8.0.0).
 */
export function executableStep(payload) {
  const step = payload.next;
  if (!payload?.open_units && step?.maintenance !== "memory") return { ok: false, reason: t("no hay units abiertas") };
  if (!step?.command) return { ok: false, reason: t("next no da un comando") };
  if (step.owner_decision) return { ok: false, reason: t("el paso es una decisión del propietario") };
  return { ok: true };
}

/** Trabajo en vuelo que despertará a la sesión: no se la empuja. */
const pendingWork = (input) => (input.background_tasks?.length ?? 0) + (input.session_crons?.length ?? 0) > 0;

/** Bloqueos seguidos sin progreso tras los que la sesión deja de empujarse y para. */
export const MAX_BLOCKS_WITHOUT_PROGRESS = 2;

/**
 * Progreso: lo que avanza cuando el trabajo avanza —la unit, su estado, la ronda
 * del code run, el paso de `next` y HEAD—, no el reloj ni el porcentaje de
 * contexto, que cambian solos en cada turno.
 */
async function progressKey(root, payload) {
  const active = payload.active ?? {};
  return sha256({ unit: active.unit_id ?? null, status: active.status ?? null, run: active.code_run?.state ?? null,
    round: active.code_run?.round ?? null, command: payload.next?.command ?? null,
    head: await scmFor(root).headId() });
}

/**
 * Sigue sin el propietario (A2): bloquea el fin de turno con el paso de `next`
 * como razón, mientras el trabajo avance. Si dos bloqueos seguidos no mueven
 * nada, deja parar: empujar otra vez sólo gastaría contexto.
 */
async function continueSession(root, input, payload) {
  const path = relayPaths(root).progress(input.session_id);
  const previous = (await exists(path)) ? await readJson(path).catch(() => null) : null;
  const key = await progressKey(root, payload);
  const unchanged = previous?.key === key ? (previous.unchanged ?? 0) + 1 : 0;
  await writeJsonAtomic(path, { key, unchanged, at: new Date().toISOString() });
  if (unchanged >= MAX_BLOCKS_WITHOUT_PROGRESS) return {};
  const step = payload.next;
  // Un paso con `actor` es de un subagente (S1, 9.0.0): el orchestrator no lo ejecuta, lo relanza si no está en marcha.
  const actor = step.actor ? t`Lo ejecuta el subagente ${step.actor.agent_id} (${step.actor.role}): si no está en marcha, relánzalo con su launch_prompt.` : null;
  return { decision: "block",
    reason: [t`Nilo: sigue sin esperar al propietario. Paso: ${step.do} — \`${step.command}\``, step.why ? `(${step.why})` : null, actor,
      unchanged ? t("El estado no cambió desde el último aviso: si no puedes avanzar, dilo y para.") : null].filter(Boolean).join(" ") };
}

/**
 * La sesión para con lo suyo hecho o esperando (SS1, 1.8.0): se nombra una vez lo
 * que hay fuera, para que quien quiera seguir lo pida, y no cada vez que para.
 */
async function workLeftOut(root, input, carried) {
  const left = await unclaimedWork(root, carried);
  const path = relayPaths(root).progress(input.session_id);
  const previous = (await exists(path)) ? await readJson(path).catch(() => null) : null;
  const named = left.map((initiative) => initiative.id).sort().join(",");
  if (!named || previous?.left_out === named) return {};
  await writeJsonAtomic(path, { ...previous, left_out: named, at: new Date().toISOString() });
  return { systemMessage: toOwner(() => {
    const titles = left.slice(0, 3).map((initiative) => t`«${initiative.title}»`).join(", ");
    return t`Nilo: esta sesión no empieza sola otro trabajo. Queda pendiente ${titles}${left.length > 3 ? t` y ${left.length - 3} más` : ""}: pídelo si quieres que siga con ello.`;
  }) };
}

/**
 * Qué hacer al terminar un turno. Devuelve la respuesta del hook: `{}` deja
 * parar. La barra queda con el paso de ahora, no con el del principio del turno (EI3, 1.8.0).
 */
export async function evaluateTurnEnd(options) {
  const { root, input } = options;
  let payload = null;
  const answer = await decideTurnEnd({ ...options, decided: (value) => { payload = value; } });
  if (input.session_id) {
    await settleStatusline(root, input.session_id, { payload,
      isOpen: async (unit) => (await listWorkItems(root)).some((item) => item.id === unit && isOpenStatus(item.status)) });
  }
  return answer;
}

async function decideTurnEnd({ root, input, env = process.env, decided }) {
  if (!input.session_id || pendingWork(input)) return {};
  const unattended = env[UNATTENDED_ENV] || null;
  // Sólo una sesión de trabajo sigue y toma leases (SES1, 1.4.0): una consulta o una sin propósito terminan su turno.
  if (!unattended && !(await worksTheQueue(root, input.session_id))) return {};
  // Lo que el turno dejó fuera de toda reserva (L1) se mide aquí, en vivo, y se guarda: next enseña esta medida
  // con su hora en vez de recorrer el árbol en cada mensaje (RD2, 1.6.0).
  const unowned = await recordUnownedMeasure(root, await measureUnownedChanges(root, { persist: true }));
  if (!(await autonomySettings(root)).enabled) return {};
  // Una sesión desatendida sigue sólo con lo que la autoriza (la lista o la inspección encendida): si no, su supervisor la cierra.
  const authority = unattended ? await unattendedAuthority(root, { env }) : null;
  if (authority && !authority.active) return {};
  // Una atendida sigue sólo con lo que ya llevaba (SS1, 1.8.0): empezar otra initiative es del propietario. Con un frente o
  // una lista fijados, `next` ya se ciñe a ellos; la que aún no lleva ninguna puede tomar la primera.
  const own = authority ? null : await sessionPurpose(root, input.session_id);
  const carried = !own || own.stream || own.initiatives ? [] : await carriedInitiatives(root, input.session_id);
  const scope = authority ? authority.scope : carried.length ? carried : null;
  // `next` deja fuera las initiatives que trabaja otra sesión viva (AU4, 1.3.0); la que elige, esta sesión la toma o la renueva.
  // El propietario escribiendo en su chat ya no detiene a la desatendida: sólo `autonomy:off` o el relevo.
  const payload = await nextAction({ project: root, sessionId: input.session_id, transcriptPath: input.transcript_path, unowned, ...(scope ? { scope } : {}) });
  decided(payload);
  if (!executableStep(payload).ok) return carried.length ? workLeftOut(root, input, carried) : {};
  const initiative = payload.active?.initiative_id ?? null;
  if (initiative && !(await takeLease(root, input.session_id, { initiative, unattended })).held) return {};
  return continueSession(root, input, payload);
}

/** Las preguntas del Human-Gate sin responder: lo único que el trabajo autónomo espera del propietario. */
async function pendingHumanGate(root) {
  return (await listHumanGates({ project: root })).initiatives
    .flatMap((entry) => entry.questions.map((question) => ({ initiative_id: entry.initiative_id, id: question.id, question: question.question })));
}

/**
 * `nilo report`, el parte de ausencia (A3): lo que pasó desde la última vez que
 * el propietario escribió, sacado del estado de Nilo y de git, no de ninguna
 * conversación. Desde 21.6.0, también los despertares, las sesiones
 * desatendidas y la lista autorizada.
 */
export async function absenceReport({ project = ".", since = null } = {}) {
  const root = await resolveProject(project);
  const presence = since ?? lastPresence(await readPresence(root));
  const work = await workSince(root, presence?.snapshot ?? null);
  const payload = await nextAction({ project: root, observer: true });
  const tokens = await tokenWarnings({ root });
  const risky = await riskyApprovals(root, presence?.last_prompt_at ?? null);
  return { since: presence?.last_prompt_at ?? null, units: work.units, commits: work.commits,
    // Lo delicado que se aprobó sin él y quién lo juzgó (RA1, 1.8.0).
    ...(risky.length ? { risky_approved: risky } : {}), human_gate: await pendingHumanGate(root),
    // Lo que hizo la autonomía mientras no estaba: la lista, los despertares y cada sesión desatendida.
    autonomy: await autonomyReport(root, presence?.last_prompt_at ?? null),
    ...(tokens.length ? { token_warnings: tokens.map(({ account, expires_at: expires, days_left: days, why, command }) => ({ account, expires_at: expires, days_left: days, why, command })) } : {}),
    active: payload.active ? { unit_id: payload.active.unit_id, initiative_id: payload.active.initiative_id, stream: payload.active.stream } : null,
    // Lo que el propietario pausó, para que no se olvide (FRE2, 1.4.0).
    ...(payload.paused_streams ? { paused_streams: payload.paused_streams } : {}),
    next: payload.next ? { do: payload.next.do, command: payload.next.command } : null };
}

/**
 * `nilo autonomy:hook`: presencia del propietario en UserPromptSubmit, la
 * decisión de seguir en Stop y el mando que se suelta en SessionEnd. Nunca bloquea un mensaje del propietario.
 */
export function autonomyHook(options = {}) {
  // El hook es una operación (N3, 1.0.24): la decisión y lo que mide después leen la instalación una vez.
  return withReadScope(() => runAutonomyHook(options));
}

/**
 * La sesión dice que terminó, y un proceso aparte cierra lo que dejó de prueba
 * (RC3, 1.8.0): cerrarlo no cabe en los 3 s que deja Codex. Sólo Linux dice qué era suyo.
 */
async function closeSessionLeftovers(root, { session_id: id, reason }, { env, detach }) {
  const sessionId = String(id);
  // Con `/clear` y `/resume` acaba la conversación, no su programa: lo que dejó trabajando de fondo puede seguir.
  const programOpen = ["clear", "resume"].includes(reason);
  await endOwner(sessionId, env, { programOpen });
  if (!programOpen) await endSubagents(root, sessionId);
  if (process.platform !== "linux") return;
  const start = detach ?? (await import("#agents/external-agents")).detachNilo;
  await start(["processes:clean", "--session-id", sessionId, "--apply"], join(ownerHome(env), "processes-clean.log"), env);
}

async function runAutonomyHook({ project = ".", input = {}, env = process.env, detach = null } = {}) {
  const root = await resolveProject(project);
  const event = input.hook_event_name;
  if (event === "UserPromptSubmit") {
    // Codex también avisa del encargo de un subagente: no lo escribió el propietario (HK1, 1.8.6), pero dice qué agente es (HK2).
    if (input.agent_id) { await codexLaunchHook({ project: root, input }); return {}; }
    // La prompt de una sesión desatendida es la de `wake`, no un mensaje del propietario (W2, 21.6.0): no es presencia.
    if (!env[UNATTENDED_ENV]) {
      await recordPresence(root, input.session_id, { snapshot: await stateSnapshot(root), chat: Boolean(env[CHAT_ENV]) });
      // Su mensaje renueva las initiatives que trabaja esta sesión; no le quita ninguna a la desatendida (AU4, 1.3.0).
      await renewLeases(root, input.session_id);
      // Lo que la inspección encontró y espera su decisión (AU2, 1.3.0): llega a su conversación una vez y por cambio, sin depender del modelo.
      const notice = await inspectionNotice(root, input.session_id);
      // Lo que la memoria sabe del mensaje (MEM3, 1.4.0), en este mismo proceso y en los dos proveedores.
      const recall = await recallForPrompt(root, input.session_id ?? null, String(input.prompt ?? ""));
      const context = [notice, recall].filter(Boolean).join("\n\n");
      if (context) return { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: context } };
    }
    return {};
  }
  if (event === "Stop") {
    const answer = await evaluateTurnEnd({ root, input, env });
    if (!answer.decision && input.session_id && !pendingWork(input) && !env[UNATTENDED_ENV]) await recordTurnEnd(root, input.session_id, { message: input.last_assistant_message });
    return answer;
  }
  // La sesión que termina suelta el mando si lo tiene (U4, 22.4.1), dentro del plazo de su host (CX1, 1.7.1).
  if (event === "SessionEnd") {
    await releaseLease(root, { holder: input.session_id ?? null, lockMs: SESSION_END_LOCK_MS });
    if (input.session_id) await closeSessionLeftovers(root, input, { env, detach });
    return {};
  }
  return {};
}
