import { randomUUID } from "node:crypto";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { withLock } from "#core/lock";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { recordStages } from "#runtime/timing-ledger";
import { runPath, runUnit } from "#execution/code-run-store";
import { STABILIZE_EVENT } from "#execution/run-events";
import { unitFile, unitKey } from "#work/unit-ref";

/**
 * Cómo se mueve el run de una unit: sus estados, qué transición da cada suceso, y el turno con que se escribe. Aparte de
 * `#execution/code-run`, que además ejecuta y juzga: `claim`, que él importa, también lo mueve (IE1, 1.8.2).
 */

// Tres FAIL de auditoría por unit (N1, 9.0.0): al tercero entra el debugger. Es
// el único límite de los intentos del developer; que un fallo se repita no lo
// adelanta.
export const DEFAULT_MAX_ROUNDS = 3;

// Sesiones del debugger por run, a demanda o por escalación (N2, 9.0.0): tras
// ellas, ni un FAIL sin presupuesto escala ni se abre otra; el run termina y la
// unit va al planner (N1). Sin tope, el vaivén developer-debugger no acabaría.
export const MAX_DEBUG_SESSIONS = 2;

export const CODE_RUN_STATES = Object.freeze([
  "PENDING", "DEVELOPING", "AUDITING", "COMPLETED", "ESCALATED", "DEBUGGING", "FAILED",
]);

export const TERMINAL_STATES = Object.freeze(["COMPLETED", "FAILED"]);

export const LEGAL_TRANSITIONS = Object.freeze({
  PENDING: ["DEVELOPING"],
  DEVELOPING: ["AUDITING", "DEBUGGING", "FAILED"],
  AUDITING: ["COMPLETED", "DEVELOPING", "ESCALATED", "DEBUGGING", "FAILED"],
  ESCALATED: ["DEBUGGING", "FAILED"],
  DEBUGGING: ["AUDITING", "DEVELOPING", "FAILED", "COMPLETED"],
  COMPLETED: [],
  FAILED: [],
});

/**
 * Sin presupuesto, el FAIL escala al debugger mientras le queden sesiones; sin
 * ellas el run termina y la unit va al planner con el dossier (N1, 9.0.0).
 * Hasta 8.1.0 un FAIL tras el debugger volvía a escalar al debugger sin fin.
 */
const escalation = ({ debugSessionsLeft }) => (debugSessionsLeft ? "ESCALATED" : "FAILED");

const EVENT_TARGET = Object.freeze({
  start: () => "DEVELOPING",
  develop: () => "AUDITING",
  "audit-pass": () => "COMPLETED",
  "audit-fail": (context) => (context.round < context.maxRounds ? "DEVELOPING" : escalation(context)),
  // La infraestructura no es un intento del developer: escala siempre.
  "audit-block": () => "ESCALATED",
  // La clase del fallo no admite otro reintento del developer aunque quede presupuesto.
  "audit-escalate": escalation,
  "open-debug": () => "DEBUGGING",
  // Una apertura sin sesiones que dar: la unit va al planner (N2, 9.0.0).
  "debug-exhausted": () => "FAILED",
  "debug-retry": () => "AUDITING",
  // El diagnóstico vuelve al developer que lo pidió, en la misma ronda.
  "debug-return": () => "DEVELOPING",
  "debug-fail": () => "FAILED",
  // Su aceptación cambia de resultado: la estabiliza el rol de la unit (IE1, 1.8.2).
  [STABILIZE_EVENT]: () => "DEVELOPING",
  // El developer no puede seguir sin una decisión que no es suya: va al planner (P2, 9.0.0).
  "escalate-planner": () => "FAILED",
});

export function nextState(state, event, { round = 1, maxRounds = DEFAULT_MAX_ROUNDS, debugSessionsLeft = true } = {}) {
  const target = EVENT_TARGET[event];
  if (!target) throw new Error(`CODE-RUN-UNKNOWN-EVENT: ${event}`);
  const to = target({ round, maxRounds, debugSessionsLeft });
  if (!LEGAL_TRANSITIONS[state]?.includes(to)) throw new Error(`CODE-RUN-ILLEGAL-TRANSITION: ${state} -> ${to}`);
  return to;
}

export function logPath(paths, id) {
  return unitFile(join(paths.codeRuns, "logs"), runUnit(id), ".jsonl");
}

/** Evento de log: exactamente estos campos, sin prompts ni salidas de comando. */
export function logEvent(document, { event, result = null, agent = "harness", agentId = null, model = null }) {
  return {
    ts: new Date().toISOString(),
    unit_id: document.unit_id,
    run_id: document.run_id,
    round: document.round,
    state: document.state,
    agent,
    agent_id: agentId,
    model,
    event,
    result,
  };
}

export async function appendLogEvents(paths, unitId, events) {
  if (!events.length) return;
  const path = logPath(paths, unitId);
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, events.map((entry) => `${JSON.stringify(entry)}\n`).join(""), "utf8");
}

/** Las sesiones del debugger que lleva el run: cada apertura de la depuración es una. */
export function debugSessions(document) {
  return (document.transitions ?? []).filter((entry) => entry.event === "open-debug").length;
}

export function applyTransition(document, event, { actor, reason }) {
  const to = nextState(document.state, event, { round: document.round, maxRounds: document.max_rounds,
    debugSessionsLeft: debugSessions(document) < MAX_DEBUG_SESSIONS });
  const at = new Date().toISOString();
  document.transitions.push({ from: document.state, to, event, actor, reason, at });
  document.state = to;
  document.updated_at = at;
  return to;
}

/** Sólo las transiciones que acaba de producir el dueño; no recompone runs anteriores. */
export async function persistTimedRun(root, path, document, previousCount = 0) {
  const transitions = document.transitions;
  const stages = [];
  const first = Number.isInteger(document.timing_transition) && document.timing_transition === previousCount - 1
    ? previousCount - 1 : previousCount;
  if (transitions.length > previousCount) {
    document.timing_id ??= randomUUID();
    for (let index = Math.max(0, first); index < transitions.length; index += 1) {
      const transition = transitions[index];
      if (TERMINAL_STATES.includes(transition.to)) continue;
      stages.push({ id: `cycle:${document.timing_id}:${index}`, kind: "cycle", source: "code-run", unit: document.unit_id,
        run_id: document.run_id, state: transition.to, agent_id: transition.actor ?? null,
        started_at: transition.at, ended_at: transitions[index + 1]?.at ?? null,
        outcome: transitions[index + 1]?.to ?? "ACTIVE" });
    }
    document.timing_transition = transitions.length - 1;
  }
  await writeJsonAtomic(path, document);
  await recordStages(root, stages);
}

/**
 * El turno del run de una unit (TU1, 1.8.2). El run es un fichero por unit, y por unit se espera: hasta 1.8.1 el turno era uno
 * para todo el proyecto, y una entrega lenta hacía fallar a las de las demás. Lo demás que se escribe dentro tiene su propio
 * candado o sólo añade líneas. Se toma siempre antes que `control`: al revés, dos órdenes podrían esperarse la una a la otra.
 */
export const withRunLock = (root, id, operation) => withLock(harnessPaths(root).locks, `code-run-${unitKey(id)}`, operation);

/** `held`: quien llama ya tiene el turno del run. */
export async function mutateRun(project, id, mutator, { held = false } = {}) {
  const root = await resolveProject(project);
  const paths = harnessPaths(root);
  const mutate = async () => {
    const path = runPath(paths, id);
    if (!(await exists(path))) throw new Error(`CODE-RUN-NOT-FOUND: ${id}`);
    const document = await readJson(path);
    const previousCount = document.transitions.length;
    const events = [];
    const outcome = await mutator({ root, paths, document, log: (entry) => events.push(logEvent(document, entry)) });
    await persistTimedRun(root, path, document, previousCount);
    await appendLogEvents(paths, document.unit_id, events);
    return outcome ?? document;
  };
  return held ? mutate() : withRunLock(root, id, mutate);
}
