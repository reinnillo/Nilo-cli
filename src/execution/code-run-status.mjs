import { t } from "#core/texts";
import { isClosed } from "#work/unit-states";
import { CONTRACT_WIDEN_EVENT, STABILIZE_EVENT } from "#execution/run-events";

/**
 * Traducción única entre el estado del run de código y el estado de la unit.
 *
 * Quién puede reclamar una unit se decide por `item.status`; en qué fase está el
 * ciclo lo sabe el run. Mientras las dos cosas se escribieron por separado —el
 * run por sus transiciones, la unit por la regla `cycles >= 2` de `history`—
 * existían dos definiciones del mismo hecho ("el presupuesto de rondas se
 * agotó") y se contradecían con cualquier `--max-rounds` distinto de 2: el run
 * escalaba con la unit en READY, donde el debugger no puede reclamar, o la unit
 * quedaba BLOCKED con rondas de developer todavía por gastar. En ambos casos el
 * ciclo se detenía sin que ningún rol pudiera continuarlo.
 *
 * Vive en su propio módulo, sin dependencias, porque lo consultan tanto el run
 * que lo escribe como `claims`, que decide con él.
 */
const UNIT_STATUS_FOR_RUN_STATE = Object.freeze({
  PENDING: null,
  DEVELOPING: "READY",
  AUDITING: "AWAITING_AUDIT",
  ESCALATED: "BLOCKED",
  DEBUGGING: "BLOCKED",
  COMPLETED: "DONE",
  FAILED: "BLOCKED",
});

/**
 * Estado que le corresponde a la unit, o `null` si el run no manda sobre ella.
 *
 * `current` evita degradar una fase que ya está en curso: READY e IN_PROGRESS
 * son la misma fase sin y con claim, y el debugger reclama desde BLOCKED, lo que
 * deja la unit IN_PROGRESS mientras el run sigue en DEBUGGING. Una unit cerrada
 * o en retest de seguridad ya no la gobierna el run: el PASS de una unit l5 la
 * manda a `AWAITING_SECURITY_RETEST`, que el run no distingue de su COMPLETED.
 */
/** Fases que el run no gobierna: la unit ya salió del ciclo de código. */
const beyondTheRun = (status) => isClosed(status) || status === "AWAITING_SECURITY_RETEST";

export function unitStatusForRunState(state, current = null) {
  if (beyondTheRun(current)) return null;
  const target = UNIT_STATUS_FOR_RUN_STATE[state] ?? null;
  if (target === "READY" && current === "IN_PROGRESS") return null;
  if (target === "BLOCKED" && state === "DEBUGGING" && current === "IN_PROGRESS") return null;
  return target;
}

/** Estados en que el ciclo sigue abierto: COMPLETED y FAILED son terminales. */
const OPEN_RUN_STATES = new Set(["PENDING", "DEVELOPING", "AUDITING", "ESCALATED", "DEBUGGING"]);

/**
 * La dirección contraria de `unitStatusForRunState` (#68, #69): ¿a qué fase
 * devolverá el run una unit que alguien fuera de él lleva de `current` a `to`?
 * `null` si el run no la contradice.
 *
 * `claim` reconcilia la unit con el run porque el run manda mientras está
 * abierto, pero nada impedía que `history:record` la moviera
 * sin él: el resultado se registraba y el claim siguiente lo deshacía. Con el
 * ciclo terminado, o con la unit ya fuera de él, el run no dicta nada. Sacarla
 * del ciclo con el run abierto sí lo contradice: un PASS l5 a
 * AWAITING_SECURITY_RETEST volvería a AWAITING_AUDIT tras el retest.
 */
export function runContradiction(state, current, to) {
  if (!OPEN_RUN_STATES.has(state) || beyondTheRun(current)) return null;
  const target = UNIT_STATUS_FOR_RUN_STATE[state];
  if (to === target || (target === "READY" && to === "IN_PROGRESS")) return null;
  return target ?? t("la fase que le dé el run");
}

/** Dónde se anota la auditoría: la ronda del implementador o la del debugger. */
export function auditTarget(document) {
  // Ampliar el alcance devuelve a la auditoría la entrega que ya estaba: no es una entrega nueva (C1, 20.1.0).
  const last = [...document.transitions].reverse().find((entry) => entry.to === "AUDITING" && entry.event !== CONTRACT_WIDEN_EVENT);
  if (last?.event === "debug-retry") return { kind: "debug", entry: document.debug_rounds.at(-1) };
  return { kind: "round", entry: document.rounds.at(-1) };
}

/** Las veces que una entrega inestable vuelve a su rol por run (IE1, 1.8.2): tras ellas decide la sesión, para no estabilizar sin fin. */
export const MAX_STABILIZATIONS = 2;

/**
 * La auditoría que dejó sin juzgar la entrega vigente porque su aceptación dio resultados distintos con el mismo candidato, o
 * null. Se lee del run, que sabe si después se entregó otra cosa. `left`, las veces que aún puede volver a su rol.
 */
export function unstableAudit(run) {
  const audit = run?.state === "AUDITING" ? auditTarget(run).entry?.audit : null;
  if (audit?.classification?.class !== "INESTABLE") return null;
  return { audit, left: MAX_STABILIZATIONS - run.transitions.filter((entry) => entry.event === STABILIZE_EVENT).length };
}

/** Estados en que el run ya no gobierna la unit: el ciclo terminó, con arreglo o sin él. */
export const CLOSED_RUN_STATES = Object.freeze(new Set(["COMPLETED", "FAILED"]));

// Desde dónde se abre la depuración (N2, 9.0.0): en desarrollo, esperando
// auditoría o escalado. El debugger vuelve a quien lo pidió.
export const DEBUG_ORIGINS = Object.freeze({ DEVELOPING: ["DEVELOPING", "FAILED"], AUDITING: ["AUDITING", "FAILED"], ESCALATED: ["AUDITING", "FAILED"] });

/** La apertura de la sesión de depuración en curso: desde dónde, quién la pidió y por qué. */
export function debugOpening(document) {
  return [...(document.transitions ?? [])].reverse().find((entry) => entry.event === "open-debug") ?? null;
}

/** Los outcomes que admite la sesión en curso: vuelve a quien la pidió, o termina sin arreglo. */
export function debugOutcomes(document) {
  return DEBUG_ORIGINS[debugOpening(document)?.from] ?? DEBUG_ORIGINS.ESCALATED;
}
