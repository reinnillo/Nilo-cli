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
  COMPLETED: "AWAITING_ORCHESTRATOR",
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
const BEYOND_THE_RUN = new Set(["DONE", "AWAITING_SECURITY_RETEST"]);

export function unitStatusForRunState(state, current = null) {
  if (BEYOND_THE_RUN.has(current)) return null;
  const target = UNIT_STATUS_FOR_RUN_STATE[state] ?? null;
  if (target === "READY" && current === "IN_PROGRESS") return null;
  if (target === "BLOCKED" && state === "DEBUGGING" && current === "IN_PROGRESS") return null;
  return target;
}
