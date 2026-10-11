import { readFile, rm } from "node:fs/promises";
import { git } from "#core/git";
import { readJson, sha256, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { nextAction } from "#work/next";
import { listWorkItems } from "#work/work-items";
import { listHumanGates } from "#work/human-gate";
import { generateCurrent } from "#work/handoff";
import { hostCli } from "#agents/host-cli";
import { clearHeld, contextGate, holdPrompt, readHeld, takeAllHeld } from "#agents/context-gate";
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
 * Desde 12.0.0 el límite se cumple (`#agents/context-gate`): al 30 % la sesión
 * no sigue y el relevo es inmediato, esté o no el propietario. La presencia sólo
 * decide si se despierta otra sesión y si una sesión es suya (adoptada).
 *
 * Aquí vive cada decisión: cuándo relevar, cuándo pedir `/clear` porque no se
 * puede y cuándo dejar parar. El estado (presencia, cadena) es de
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

/** Por qué no se pudo relevar, dicho para el propietario; el detalle técnico queda en la cadena. */
async function failRelay(root, sessionId, reason, plain) {
  await recordFailure(root, { session_id: sessionId, reason });
  return { unavailable: plain };
}

/**
 * Releva la sesión a una nueva en segundo plano, con contexto 0. Los mensajes
 * del propietario retenidos por el límite viajan con ella: los recibe en su
 * contexto de arranque y dejan de estar retenidos.
 *
 * La relevada, si es un relevo que el propietario no adoptó, se detiene tras
 * lanzar la nueva; la del propietario nunca: el límite ya no la deja seguir, y
 * su chat dice a qué sesión pasó el trabajo.
 */
export async function relaySession({ root, input, payload, deps, chain, presence, gate, held = [], handoff }) {
  const sessionId = input.session_id;
  const host = hostCli(input.host ?? "claude", deps);
  const mode = host.modeFor(input.permission_mode);
  if (!mode) {
    return failRelay(root, sessionId, `el modo de permisos ${input.permission_mode ?? "(ninguno)"} no se puede reproducir`,
      "Nilo no puede abrir otra sesión con los mismos permisos que esta, y nunca abre una con más.");
  }
  const own = relayEntryFor(chain, sessionId);
  const n = chain.filter((entry) => entry.event === "relay").length + 1;
  const name = `nilo-relevo-${n}`;
  const model = relayModel(gate.measured);
  const launched = await host.launch({ cwd: root, name, mode, model,
    prompt: `${RELAY_MARKER} Relevo ${n} de Nilo: sigue el trabajo${held.length ? " y atiende el mensaje del propietario" : ""}; `
      + "el estado autoritativo llega en el contexto." });
  if (!launched.ok) {
    return failRelay(root, sessionId, `${host.launcher} no abrió la sesión (${launched.detail})`, "Nilo no pudo abrir otra sesión para seguir el trabajo.");
  }
  // Lo que hizo la sesión relevada desde que empezó: desde su lanzamiento si era
  // un relevo, o desde el último mensaje del propietario en ella.
  const work = await workSince(root, own?.snapshot ?? (await readPresence(root))[sessionId]?.snapshot ?? null);
  const entry = await appendChain(root, { event: "relay", host: host.host, n, name, short_id: launched.short, ...(launched.pid ? { pid: launched.pid } : {}),
    from_session: sessionId, from_short: shortId(sessionId), mode, model,
    measure: { used_pct: gate.verdict.used_pct ?? null, window: gate.verdict.window ?? null, source: gate.verdict.source ?? null },
    step: payload.next?.do ?? null, handoff, ...(held.length ? { held: held.map((prompt) => prompt.text) } : {}),
    work: { units: work.units, commits: work.commits }, snapshot: work.snapshot });
  if (held.length) await clearHeld(root, sessionId);
  const stopped = own && !presence.adopted ? own : null;
  if (stopped) {
    await appendChain(root, { event: "stopped", short_id: own.short_id, reason: `relevada por ${name}` });
    hostOf(own, deps).stopDetached(root, own);
  }
  return { relayed: { entry, host, stopped } };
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

const hookDeps = (deps = {}) => ({ ...deps, now: deps.now ?? (() => new Date()) });

/**
 * Al límite de contexto, el relevo es inmediato, esté o no el propietario
 * (C2, 12.0.0). Hasta 11.x la presencia decidía entre relevar y pedir `/clear`,
 * y escribir la renovaba: mientras el propietario escribiera, el relevo no
 * llegaba nunca. El estado y el HANDOFF se dejan al día siempre; se releva si
 * hay un paso que seguir sin el propietario o un mensaje suyo retenido. Si no,
 * dice por qué, en palabras sencillas, y el chat le pide `/clear`.
 */
async function handOff({ root, input, deps, chain, gate }) {
  const settings = await autonomySettings(root);
  const handoff = await regenerateHandoff(root);
  if (!settings.enabled) return { unavailable: "El trabajo automático está apagado en este proyecto." };
  const held = await readHeld(root, input.session_id);
  const payload = await nextAction({ project: root, sessionId: input.session_id, transcriptPath: input.transcript_path });
  if (!executableStep(payload).ok && !held.length) return { unavailable: "No queda trabajo que pueda seguir sin ti." };
  const presence = presenceOf(await readPresence(root), input.session_id, { now: deps.now(), minutes: settings.presence_minutes });
  return relaySession({ root, input, payload, deps, chain, presence, gate, held, handoff });
}

/**
 * Qué hacer al terminar un turno. Devuelve la respuesta del hook: `{}` deja
 * parar.
 */
export async function evaluateTurnEnd({ root, input, deps: given }) {
  const deps = hookDeps(given);
  if (!input.session_id || pendingWork(input)) return {};
  const chain = await readChain(root);
  const live = await liveRelay(root, deps, chain);
  // Otra sesión lleva el trabajo: ésta ni sigue ni se releva, para no pisarse.
  if (live && live.short_id !== shortId(input.session_id)) return {};
  const gate = await contextGate({ root, input });
  if (gate.over) return { systemMessage: turnEndMessage(await handOff({ root, input, deps, chain, gate }), gate.verdict, input) };
  if (!(await autonomySettings(root)).enabled) return {};
  const payload = await nextAction({ project: root, sessionId: input.session_id, transcriptPath: input.transcript_path });
  return executableStep(payload).ok ? continueSession(root, input, payload) : {};
}

/** Contexto que recibe una sesión de relevo al arrancar: quién es y el HANDOFF. */
async function relayStartContext(root, entry) {
  const handoff = await readFile(harnessPaths(root).handoff, "utf8").catch(() => null);
  return [`<nilo-relevo n="${entry.n}">`,
    `Eres ${entry.name}: una sesión nueva que sigue el trabajo de ${entry.from_short}. No hay conversación previa; `
      + "lo que sabes está en el estado de Nilo y en este HANDOFF. Sigue el paso de `next`.",
    ...(entry.held?.length ? ["El propietario escribió esto en la sesión anterior y no le llegó por el límite de contexto; atiéndelo:",
      ...entry.held.map((text) => `<mensaje-del-propietario>\n${text}\n</mensaje-del-propietario>`)] : []),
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

/** Los mensajes que el límite retuvo, para la sesión a la que vuelve el propietario (C3, 12.0.0). */
const heldText = (held) => (held.length ? ["<nilo-mensajes-retenidos>",
  "El propietario escribió esto en la conversación anterior y no llegó por el límite de contexto; atiéndelo ahora:",
  ...held.map((prompt) => `<mensaje-del-propietario>\n${prompt.text}\n</mensaje-del-propietario>`), "</nilo-mensajes-retenidos>"].join("\n") : null);

/**
 * El propietario vuelve con `/clear` o con una sesión nueva: retoma aquí, con
 * sus mensajes retenidos. Un relevo vivo que no adoptó se detiene y la cadena
 * se cierra; uno adoptado es su otra sesión y sigue.
 */
async function ownerSessionStart(root, input, deps) {
  const held = await takeAllHeld(root);
  const report = await ownerReturnReport(root, input, deps);
  return { text: [report, heldText(held)].filter(Boolean).join("\n") || null, held };
}

async function ownerReturnReport(root, input, deps) {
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

/** Cómo empieza el propietario una conversación nueva con su proveedor. */
const freshChat = (input) => hostCli(input.host ?? "claude").freshChat;

/**
 * Dónde sigue el trabajo y cómo volver: cada comando va solo en su línea, para
 * que quien no está delante lo copie tal cual.
 */
const whereLines = (resume, input, here = "Para seguir aquí en su lugar") => ["Para verla, escribe esto en una terminal:", resume,
  `${here}, escribe esto y la otra sesión se detendrá:`, freshChat(input)];

/** Lo que el chat dice al terminar el turno en el límite: a qué sesión pasó el trabajo, o por qué no pasó. */
function turnEndMessage(outcome, verdict, input) {
  const limit = `Nilo: esta conversación llegó al límite de memoria (${verdict.used_pct} %).`;
  if (outcome.relayed) {
    const { entry, host, stopped } = outcome.relayed;
    const relayed = stopped ? `Nilo: ${stopped.name} llegó al límite de memoria (${verdict.used_pct} %) y se detuvo.` : limit;
    return [`${relayed} El trabajo sigue solo en una sesión nueva llamada ${entry.name}, y el estado del proyecto quedó guardado.`,
      ...whereLines(host.resumeHint(entry), input)].join("\n");
  }
  return [`${limit} No puede seguir, y el estado del proyecto quedó guardado. ${outcome.unavailable}`,
    "Para seguir, empieza una conversación nueva escribiendo esto; tendrá todo el estado del proyecto:", freshChat(input)].join("\n");
}

/** Lo que lee el propietario cuando su mensaje no llega al modelo por el límite de contexto. */
function heldReason(verdict, outcome, input) {
  const limit = `Esta conversación ya usó el ${verdict.used_pct} % de su memoria y Nilo no la deja pasar del ${verdict.hand_off_pct} %, `
    + "porque a partir de ahí el trabajo pierde calidad.";
  if (outcome.live) {
    return [`${limit} Tu mensaje no se envió, pero está guardado. El trabajo sigue en la sesión ${outcome.live.name}.`,
      ...whereLines(outcome.live.resume, input, "Para seguir aquí con tu mensaje")].join("\n");
  }
  if (outcome.relayed) {
    const { entry, host } = outcome.relayed;
    return [`${limit} Tu mensaje pasó a una sesión nueva llamada ${entry.name}, que ya trabaja en él.`,
      ...whereLines(host.resumeHint(entry), input)].join("\n");
  }
  return [`${limit} Tu mensaje no se envió, pero está guardado. ${outcome.unavailable}`,
    "Para seguir, empieza una conversación nueva escribiendo esto; tendrá todo el estado del proyecto y tu mensaje volverá solo:",
    freshChat(input)].join("\n");
}

/**
 * Respuesta del hook de relevo para cada evento: presencia y aviso en
 * UserPromptSubmit, arranque del relevo o vuelta del propietario en
 * SessionStart, y decisión en Stop.
 */
export async function relayHook({ project = ".", host, input: received = {}, deps: given } = {}) {
  // El proveedor que ejecuta la sesión lo dice su hook (X3, 12.0.0); sin él, Claude Code.
  const input = host ? { ...received, host } : received;
  const root = await resolveProject(input.cwd || project);
  const event = input.hook_event_name;
  const deps = hookDeps(given);
  const context = (text) => (text ? { hookSpecificOutput: { hookEventName: event, additionalContext: text } } : {});
  if (event === "UserPromptSubmit") {
    // El límite de contexto (C1, 12.0.0): pasado el 30 %, el mensaje del propietario
    // no llega al modelo; se guarda para que no se pierda. El primer mensaje de una
    // sesión que abrió Nilo nunca se retiene: esa sesión empieza en 0. Un mensaje
    // bloqueado no termina ningún turno: si nadie lleva el trabajo, el relevo sale
    // de aquí, con el mensaje (C2).
    const gate = isNiloPrompt(input.prompt) ? null : await contextGate({ root, input });
    if (gate?.over) {
      await recordPresence(root, input.session_id, input.prompt, { snapshot: await stateSnapshot(root) });
      await holdPrompt(root, input.session_id, input.prompt);
      const chain = await readChain(root);
      const live = await liveRelay(root, deps, chain);
      const outcome = live && live.short_id !== shortId(input.session_id) ? { live } : await handOff({ root, input, deps, chain, gate });
      return { decision: "block", reason: heldReason(gate.verdict, outcome, input) };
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
    if (!["clear", "startup"].includes(input.source)) return {};
    const back = await ownerSessionStart(root, input, deps);
    return { ...context(back.text),
      ...(back.held.length ? { systemMessage: `Nilo: ${back.held.length === 1 ? "tu mensaje guardado llegó" : `tus ${back.held.length} mensajes guardados llegaron`} a esta conversación.` } : {}) };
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
