import { spawn } from "node:child_process";
import { readFile, rm } from "node:fs/promises";
import { git } from "#core/git";
import { readJson, sha256, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { nextAction } from "#work/next";
import { listWorkItems } from "#work/work-items";
import { listHumanGates } from "#work/human-gate";
import { generateCurrent } from "#work/handoff";
import { cliEntry } from "#agents/hooks";
import { measureSessionContext } from "#agents/session-context";
import { hostCli } from "#agents/host-cli";
import { contextGate, holdPrompt } from "#agents/context-gate";
import { wokenStartContext } from "#agents/wake-state";
import { RELAY_MARKER, appendChain, isNiloPrompt, autonomySettings, lastPresence, openRelay, presenceOf, readChain,
  readPresence, recordFailure, recordPresence, relayEntryFor, relayPaths, shortId } from "#agents/relay-state";

/**
 * Relevo autónomo de la sesión (A1, 6.0.0).
 *
 * La política era «no llegar a compactar»: al llegar al umbral el agente
 * escribía el HANDOFF y paraba, y una persona tenía que escribir `/clear` o
 * abrir otra sesión. Sin el propietario, el trabajo se quedaba parado. Ningún
 * hook puede ejecutar `/clear`, pero Claude Code puede abrir una sesión nueva en
 * segundo plano (`claude --bg`), que empieza con el contexto en 0 y recibe el
 * estado de Nilo del SessionStart, igual que tras un `/clear`.
 *
 * Aquí vive cada decisión: cuándo relevar, cuándo pedir `/clear` al propietario
 * presente y cuándo dejar parar. El estado (presencia, cadena) es de
 * `#agents/relay-state`; el CLI del proveedor se invoca sólo a través de su
 * adaptador (`#agents/host-cli`), que las pruebas sustituyen.
 */

/** El adaptador del proveedor de una entrada de la cadena: sin `host`, Claude Code. */
export const hostOf = (entry, deps = {}) => hostCli(entry?.host ?? "claude", deps);

/**
 * El relevo abierto y si sigue vivo. Uno que su proveedor ya no ve vivo se
 * cierra en la cadena; si no se puede saber, cuenta como vivo: nunca dos relevos.
 */
export async function liveRelay(root, deps = {}, chain = null) {
  const entries = chain ?? await readChain(root);
  const open = openRelay(entries);
  if (!open) return null;
  const host = hostOf(open, deps);
  const { known, alive, session } = (await host.probe(root))(open);
  if (!alive) {
    await appendChain(root, { event: "closed", short_id: open.short_id, reason: host.gone });
    return null;
  }
  return { ...open, session, known, resume: host.resumeHint(open) };
}

/** Foto del estado para saber qué cambió: HEAD y el estado de cada unit. */
export async function stateSnapshot(root) {
  const items = await listWorkItems(root);
  return { at: new Date().toISOString(), head: git(root, ["rev-parse", "HEAD"], { optional: true }),
    units: Object.fromEntries(items.map((item) => [item.id, item.status])) };
}

/** Lo que cambió desde una foto: units que cambiaron de estado y commits nuevos de HEAD. */
export async function workSince(root, base) {
  const snapshot = await stateSnapshot(root);
  const units = Object.entries(snapshot.units).filter(([id, status]) => base?.units?.[id] !== status)
    .map(([id, status]) => ({ id, from: base?.units?.[id] ?? null, to: status }));
  const range = base?.head && snapshot.head && base.head !== snapshot.head ? `${base.head}..${snapshot.head}` : null;
  const commits = range ? (git(root, ["log", "--oneline", "--no-decorate", range], { optional: true }) ?? "")
    .split("\n").filter(Boolean).slice(0, 30) : [];
  return { units, commits, snapshot };
}

/**
 * ¿Hay algo que la sesión pueda hacer sin el propietario? No si no hay units
 * abiertas o si el paso es una decisión suya. Ningún comando de Nilo es por sí
 * mismo un gate del propietario (P1, 8.0.0).
 */
export function executableStep(payload) {
  if (!payload?.open_units) return { ok: false, reason: "no hay units abiertas" };
  const step = payload.next;
  if (!step?.command) return { ok: false, reason: "next no da un comando" };
  if (step.owner_decision) return { ok: false, reason: "el paso es una decisión del propietario" };
  return { ok: true };
}

/** Trabajo en vuelo que despertará a la sesión: no se releva ni se la empuja. */
const pendingWork = (input) => (input.background_tasks?.length ?? 0) + (input.session_crons?.length ?? 0) > 0;

/** El modelo de la sesión nueva: el de la statusline, con `[1m]` si la ventana es de 1M. */
function relayModel(measure) {
  const model = measure?.model;
  if (!model) return null;
  return measure.window >= 1_000_000 && !/\[1m\]$/i.test(model) ? `${model}[1m]` : model;
}

async function regenerateHandoff(root) {
  try {
    await generateCurrent(root);
    return "regenerado";
  } catch (error) {
    // Se registra en la cadena: el relevo sigue porque el estado de Nilo le llega
    // a la sesión nueva igual, por el SessionStart.
    return `no regenerado: ${error instanceof Error ? error.message : String(error)}`;
  }
}

async function failRelay(root, sessionId, reason) {
  await recordFailure(root, { session_id: sessionId, reason });
  return { systemMessage: `Nilo no pudo relevar la sesión: ${reason}. La sesión espera; \`nilo relay:status\` lo detalla.` };
}

/**
 * Releva la sesión a una nueva en segundo plano, con contexto 0.
 *
 * La relevada, si es un relevo que el propietario no adoptó, se detiene tras
 * lanzar la nueva; la del propietario nunca: termina su turno con el aviso de
 * a qué sesión pasó el trabajo.
 */
export async function relaySession({ root, input, payload, deps, chain, presence }) {
  const sessionId = input.session_id;
  const host = hostCli(input.host ?? "claude", deps);
  const mode = host.modeFor(input.permission_mode);
  if (!mode) return failRelay(root, sessionId, `el modo de permisos ${input.permission_mode ?? "(ninguno)"} no se puede reproducir`);
  const measure = await measureSessionContext({ root, sessionId, transcriptPath: input.transcript_path });
  const handoff = await regenerateHandoff(root);
  const own = relayEntryFor(chain, sessionId);
  const n = chain.filter((entry) => entry.event === "relay").length + 1;
  const name = `nilo-relevo-${n}`;
  const model = relayModel(measure);
  const launched = await host.launch({ cwd: root, name, mode, model,
    prompt: `${RELAY_MARKER} Relevo ${n} de Nilo: sigue el trabajo; el estado autoritativo llega en el contexto.` });
  if (!launched.ok) return failRelay(root, sessionId, `${host.launcher} no abrió la sesión (${launched.detail})`);
  const short = launched.short;
  // Lo que hizo la sesión relevada desde que empezó: desde su lanzamiento si era
  // un relevo, o desde el último mensaje del propietario en ella.
  const work = await workSince(root, own?.snapshot ?? (await readPresence(root))[sessionId]?.snapshot ?? null);
  const entry = await appendChain(root, { event: "relay", host: host.host, n, name, short_id: short, from_session: sessionId, from_short: shortId(sessionId),
    mode, model, measure: { used_pct: payload.session?.used_pct ?? null, window: payload.session?.window ?? null,
      source: payload.session?.source ?? null }, step: payload.next?.do ?? null, handoff,
    work: { units: work.units, commits: work.commits }, snapshot: work.snapshot });
  const where = `El trabajo sigue en ${name} (${short}): \`${host.resumeHint(entry)}\` para verla, \`nilo relay:status\` para el estado.`;
  if (own && !presence.adopted) {
    await appendChain(root, { event: "stopped", short_id: own.short_id, reason: `relevada por ${name}` });
    hostOf(own, deps).stopDetached(root, own);
    return { systemMessage: `Nilo: relevo ${own.n} relevado. ${where}` };
  }
  return { systemMessage: `Nilo: contexto al ${payload.session?.used_pct ?? "?"} % y el propietario ausente. ${where}` };
}

/** Bloqueos seguidos sin progreso tras los que la sesión deja de empujarse y para. */
export const MAX_BLOCKS_WITHOUT_PROGRESS = 2;

/**
 * Progreso: lo que avanza cuando el trabajo avanza —la unit, su estado, la ronda
 * del code run, el paso de `next` y HEAD—, no el reloj ni el porcentaje de
 * contexto, que cambian solos en cada turno.
 */
function progressKey(root, payload) {
  const active = payload.active ?? {};
  return sha256({ unit: active.unit_id ?? null, status: active.status ?? null, run: active.code_run?.state ?? null,
    round: active.code_run?.round ?? null, command: payload.next?.command ?? null,
    head: git(root, ["rev-parse", "HEAD"], { optional: true }) });
}

/**
 * Sigue sin el propietario (A2): bloquea el fin de turno con el paso de `next`
 * como razón, mientras el trabajo avance. Si dos bloqueos seguidos no mueven
 * nada, deja parar: empujar otra vez sólo gastaría contexto.
 */
async function continueSession(root, input, payload) {
  const path = relayPaths(root).progress(input.session_id);
  const previous = (await exists(path)) ? await readJson(path).catch(() => null) : null;
  const key = progressKey(root, payload);
  const unchanged = previous?.key === key ? (previous.unchanged ?? 0) + 1 : 0;
  await writeJsonAtomic(path, { key, unchanged, at: new Date().toISOString() });
  if (unchanged >= MAX_BLOCKS_WITHOUT_PROGRESS) return {};
  const step = payload.next;
  // Un paso con `actor` es de un subagente (S1, 9.0.0): el orchestrator no lo ejecuta, lo relanza si no está en marcha.
  const actor = step.actor ? `Lo ejecuta el subagente ${step.actor.agent_id} (${step.actor.role}): si no está en marcha, relánzalo con su launch_prompt.` : null;
  return { decision: "block",
    reason: [`Nilo: sigue sin esperar al propietario. Paso: ${step.do} — \`${step.command}\``, step.why ? `(${step.why})` : null, actor,
      unchanged ? "El estado no cambió desde el último aviso: si no puedes avanzar, dilo y para." : null].filter(Boolean).join(" ") };
}

/** Arranca `relay:watch`, que vuelve a mirar cuando vence la presencia. */
export function spawnWatcher(root, sessionId) {
  const child = spawn(process.execPath, [cliEntry(), "relay:watch", "--project", root, "--session-id", sessionId],
    { cwd: root, detached: true, stdio: "ignore", windowsHide: true, env: { ...process.env, NILO_AGENT: "1" } });
  child.on("error", () => {});
  child.unref();
  return child.pid ?? null;
}

const processAlive = (pid) => {
  if (!Number.isInteger(pid)) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === "EPERM"; }
};

/**
 * Con el propietario presente no se releva: se le pide `/clear`. Si se va sin
 * hacerlo, nada se queda parado esperando a alguien que no está: un vigilante
 * vuelve a mirar cuando vence la presencia y releva si sigue ausente.
 */
async function armWatch(root, input, deadline, deps) {
  const path = relayPaths(root).watch(input.session_id);
  const current = (await exists(path)) ? await readJson(path).catch(() => null) : null;
  const watch = { session_id: input.session_id, transcript_path: input.transcript_path ?? null,
    permission_mode: input.permission_mode ?? null, deadline, pid: current?.pid ?? null };
  if (!processAlive(watch.pid)) watch.pid = deps.spawnWatcher(root, input.session_id);
  await writeJsonAtomic(path, watch);
  return watch;
}

const hookDeps = (deps = {}) => ({ ...deps, now: deps.now ?? (() => new Date()),
  spawnWatcher: deps.spawnWatcher ?? spawnWatcher, sleep: deps.sleep ?? ((ms) => new Promise((resolve) => { setTimeout(resolve, ms); })) });

/**
 * Qué hacer al terminar un turno, o cuando vence la presencia (`relay:watch`).
 * Devuelve la respuesta del hook: `{}` deja parar.
 */
export async function evaluateTurnEnd({ root, input, deps: given, fromWatch = false }) {
  const deps = hookDeps(given);
  const settings = await autonomySettings(root);
  if (!settings.enabled || !input.session_id || pendingWork(input)) return {};
  const chain = await readChain(root);
  const live = await liveRelay(root, deps, chain);
  // Otra sesión lleva el trabajo: ésta ni sigue ni se releva, para no pisarse.
  if (live && live.short_id !== shortId(input.session_id)) return {};
  const payload = await nextAction({ project: root, sessionId: input.session_id, transcriptPath: input.transcript_path });
  if (!executableStep(payload).ok) return {};
  const session = payload.session ?? {};
  if (!(session.measured && session.action === "HAND-OFF-NOW")) return fromWatch ? {} : continueSession(root, input, payload);
  const now = deps.now();
  const presence = presenceOf(await readPresence(root), input.session_id, { now, minutes: settings.presence_minutes });
  if (presence.present) {
    if (fromWatch) return {};
    await regenerateHandoff(root);
    const deadline = new Date(Date.parse(presence.last_prompt_at) + settings.presence_minutes * 60_000).toISOString();
    await armWatch(root, input, deadline, deps);
    return { systemMessage: `Nilo: contexto al ${session.used_pct} % de ${session.window} tokens. Escribe /clear para seguir `
      + "con contexto 0: el estado de Nilo se recarga solo. Si te vas, la sesión se relevará sola cuando pasen "
      + `${settings.presence_minutes} minutos sin mensajes tuyos.` };
  }
  return relaySession({ root, input, payload, deps, chain, presence });
}

/**
 * `nilo relay:watch`: duerme hasta que vence la presencia del propietario en la
 * sesión y vuelve a evaluar. Si el propietario escribió entretanto, el plazo se
 * movió y sigue durmiendo; si la sesión se relevó o se limpió, termina.
 */
export async function watchSession({ project = ".", sessionId, deps: given } = {}) {
  const root = await resolveProject(project);
  const deps = hookDeps(given);
  const path = relayPaths(root).watch(sessionId);
  for (;;) {
    const watch = (await exists(path)) ? await readJson(path).catch(() => null) : null;
    if (!watch) return { status: "no-watch" };
    const wait = Date.parse(watch.deadline) - deps.now().getTime();
    if (wait > 0) { await deps.sleep(Math.min(wait + 1000, 2_147_483_647)); continue; }
    await rm(path, { force: true });
    const result = await evaluateTurnEnd({ root, fromWatch: true, deps: given,
      input: { session_id: sessionId, transcript_path: watch.transcript_path, permission_mode: watch.permission_mode } });
    return { status: result.systemMessage ? "evaluated" : "idle", ...result };
  }
}

/** Contexto que recibe una sesión de relevo al arrancar: quién es y el HANDOFF. */
async function relayStartContext(root, entry) {
  const handoff = await readFile(harnessPaths(root).handoff, "utf8").catch(() => null);
  return [`<nilo-relevo n="${entry.n}">`,
    `Eres ${entry.name}: una sesión nueva que sigue el trabajo de ${entry.from_short}. No hay conversación previa; `
      + "lo que sabes está en el estado de Nilo y en este HANDOFF. Sigue el paso de `next`.",
    handoff ? handoff.trim() : "(sin HANDOFF.md)", "</nilo-relevo>"].join("\n");
}

/** Las preguntas del Human-Gate sin responder: lo único que el trabajo autónomo espera del propietario. */
async function pendingHumanGate(root) {
  return (await listHumanGates({ project: root })).initiatives
    .flatMap((entry) => entry.questions.map((question) => ({ initiative_id: entry.initiative_id, id: question.id, question: question.question })));
}

/**
 * Parte de ausencia (A3): lo que pasó desde la última vez que el propietario
 * escribió, sacado del estado de Nilo y de git, no de ninguna conversación.
 */
export async function absenceReport({ project = ".", since = null } = {}) {
  const root = await resolveProject(project);
  const presence = since ?? lastPresence(await readPresence(root));
  const from = presence?.last_prompt_at ?? null;
  const chain = await readChain(root);
  const relays = chain.filter((entry) => entry.event === "relay" && (!from || Date.parse(entry.at) >= Date.parse(from)));
  const work = await workSince(root, presence?.snapshot ?? relays[0]?.snapshot ?? null);
  const payload = await nextAction({ project: root });
  return { since: from, relays: relays.map(({ n, name, short_id, at, measure, step }) => ({ n, name, short_id, at, used_pct: measure?.used_pct ?? null, step })),
    units: work.units, commits: work.commits, human_gate: await pendingHumanGate(root),
    next: payload.next ? { do: payload.next.do, command: payload.next.command } : null };
}

function reportText(report, notice) {
  const list = (values, render, empty = "ninguno") => (values.length ? values.map(render).join("; ") : empty);
  return [`<nilo-parte-de-ausencia desde="${report.since ?? "el inicio"}">`, notice,
    `Relevos: ${list(report.relays, (entry) => `${entry.name} (${entry.short_id}) ${entry.at}${entry.used_pct === null ? "" : ` al ${entry.used_pct} %`}`)}`,
    `Units: ${list(report.units, (entry) => `${entry.id} ${entry.from ?? "nueva"}→${entry.to}`, "sin cambios")}`,
    `Commits: ${list(report.commits.slice(0, 10), (entry) => entry)}${report.commits.length > 10 ? ` y ${report.commits.length - 10} más` : ""}`,
    `Preguntas del Human-Gate sin responder: ${list(report.human_gate, (entry) => `${entry.initiative_id} ${entry.id}: ${entry.question}`, "ninguna")}`,
    `Paso actual: ${report.next ? `${report.next.do} — ${report.next.command}` : "ninguno"}`,
    "</nilo-parte-de-ausencia>"].filter(Boolean).join("\n");
}

/**
 * El propietario vuelve con `/clear` o con una sesión nueva: retoma aquí. Un
 * relevo vivo que no adoptó se detiene y la cadena se cierra; uno adoptado es
 * su otra sesión y sigue.
 */
async function ownerSessionStart(root, input, deps) {
  const chain = await readChain(root);
  const live = await liveRelay(root, deps, chain);
  const since = lastPresence(await readPresence(root));
  await rm(relayPaths(root).failure, { force: true });
  if (!live) return null;
  const adopted = Object.keys(await readPresence(root)).some((session) => shortId(session) === live.short_id);
  if (adopted) {
    return reportText(await absenceReport({ project: root, since }), `El relevo ${live.name} (${live.short_id}) es una sesión tuya `
      + `(escribiste en ella) y sigue viva: no se detiene. Si trabajas aquí, no piséis la misma unit; \`${live.resume}\` la abre.`);
  }
  const stopped = await hostOf(live, deps).stop(root, live);
  await appendChain(root, { event: "closed", short_id: live.short_id, by_session: input.session_id,
    reason: stopped.ok ? "el propietario retomó el trabajo en su chat" : `${stopped.command} falló: ${stopped.detail}` });
  return reportText(await absenceReport({ project: root, since }), stopped.ok
    ? `Retomas aquí: el relevo ${live.name} (${live.short_id}) se detuvo y la cadena quedó cerrada.`
    : `No se pudo detener el relevo ${live.name} (${live.short_id}); detenlo con \`nilo relay:stop\` antes de seguir aquí.`);
}

/**
 * El propietario escribe en una sesión mientras otra lleva el trabajo: se le
 * dice una vez por relevo, con el parte, para que elija dónde seguir.
 */
async function ownerPromptWithLiveRelay(root, input, deps) {
  const live = await liveRelay(root, deps);
  if (!live || live.short_id === shortId(input.session_id)) return null;
  const sessions = await readPresence(root);
  if (sessions[input.session_id]?.notified_relay === live.short_id) return null;
  const report = await absenceReport({ project: root, since: lastPresence(sessions) });
  return { short: live.short_id, text: reportText(report, `Otra sesión está trabajando: ${live.name} (${live.short_id}). Para retomar aquí, `
    + `escribe /clear (la detiene y te trae el estado); para seguir en ella, \`${live.resume}\`.`) };
}

/** Lo que lee el propietario cuando su mensaje no llega al modelo por el límite de contexto. */
function heldReason(verdict) {
  return [`Esta conversación ya usó el ${verdict.used_pct} % de su memoria y Nilo no la deja pasar del ${verdict.hand_off_pct} %, `
    + "porque a partir de ahí el trabajo pierde calidad. Tu mensaje no se envió, pero está guardado.",
  "Para seguir, empieza una conversación nueva escribiendo esto; tendrá todo el estado del proyecto y tu mensaje volverá solo:",
  "/clear"].join("\n");
}

/**
 * Respuesta del hook de relevo para cada evento: presencia y aviso en
 * UserPromptSubmit, arranque del relevo o vuelta del propietario en
 * SessionStart, y decisión en Stop.
 */
export async function relayHook({ project = ".", input = {}, deps: given } = {}) {
  const root = await resolveProject(input.cwd || project);
  const event = input.hook_event_name;
  const deps = hookDeps(given);
  const context = (text) => (text ? { hookSpecificOutput: { hookEventName: event, additionalContext: text } } : {});
  if (event === "UserPromptSubmit") {
    // El límite de contexto (C1, 12.0.0): pasado el 30 %, el mensaje del propietario
    // no llega al modelo; se guarda para que no se pierda. El primer mensaje de una
    // sesión que abrió Nilo nunca se retiene: esa sesión empieza en 0.
    const gate = isNiloPrompt(input.prompt) ? null : await contextGate({ root, input });
    if (gate?.over) {
      await recordPresence(root, input.session_id, input.prompt, { snapshot: await stateSnapshot(root) });
      await holdPrompt(root, input.session_id, input.prompt);
      return { decision: "block", reason: heldReason(gate.verdict) };
    }
    // El aviso se calcula antes de registrar el mensaje: el parte va desde la
    // presencia anterior, no desde este mismo mensaje.
    const notice = isNiloPrompt(input.prompt) ? null : await ownerPromptWithLiveRelay(root, input, deps);
    await recordPresence(root, input.session_id, input.prompt, { snapshot: await stateSnapshot(root), notifiedRelay: notice?.short });
    return context(notice?.text);
  }
  if (event === "SessionStart") {
    // Una sesión que Nilo despertó para una petición (W3, 10.1.0) empieza en ella, no en el parte del propietario.
    if (input.source === "startup") {
      const woken = await wokenStartContext(root, input.session_id);
      if (woken) return context(woken);
    }
    const entry = relayEntryFor(await readChain(root), input.session_id);
    if (entry) return context(input.source === "startup" ? await relayStartContext(root, entry) : null);
    return context(["clear", "startup"].includes(input.source) ? await ownerSessionStart(root, input, deps) : null);
  }
  if (event === "Stop") return evaluateTurnEnd({ root, input, deps: given });
  return {};
}

/** `nilo relay:status`: la cadena, el relevo vivo y su estado según Claude Code. */
export async function relayStatus({ project = ".", deps } = {}) {
  const root = await resolveProject(project);
  const chain = await readChain(root);
  const live = await liveRelay(root, deps, chain);
  const failure = (await exists(relayPaths(root).failure)) ? await readJson(relayPaths(root).failure).catch(() => null) : null;
  const relays = chain.filter((entry) => entry.event === "relay");
  const presence = lastPresence(await readPresence(root));
  return { autonomy: await autonomySettings(root), relays: relays.length,
    live: live ? { name: live.name, short_id: live.short_id, since: live.at, step: live.step,
      status: live.session?.status ?? (live.known ? null : "desconocido"), state: live.session?.state ?? null,
      attach: live.resume } : null,
    last_owner_prompt_at: presence?.last_prompt_at ?? null,
    last_failure: failure, recent: chain.slice(-10) };
}

/** `nilo relay:stop`: detiene el relevo vivo y cierra la cadena. */
export async function stopRelay({ project = ".", deps } = {}) {
  const root = await resolveProject(project);
  const live = await liveRelay(root, deps);
  if (!live) return { status: "no-relay" };
  const stopped = await hostOf(live, deps).stop(root, live);
  if (!stopped.ok) throw new Error(`RELAY-STOP-FAILED: ${stopped.command}: ${stopped.detail}`);

  await appendChain(root, { event: "stopped", short_id: live.short_id, reason: "nilo relay:stop" });
  return { status: "stopped", name: live.name, short_id: live.short_id };
}
