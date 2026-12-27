/**
 * Los sucesos con que un ciclo de código termina o cambia fuera de su tabla de
 * transiciones. Sin importar nada: los nombra también quien sólo lee runs, y
 * `#execution/code-run`, que los emite, carga todo lo que ejecuta (MT1, 1.8.0).
 */

/** El evento con que el developer escala su ciclo al planner (`code:run:escalate`). */
export const ESCALATE_PLANNER_EVENT = "escalate-planner";

/**
 * Las otras salidas fuera de LEGAL_TRANSITIONS, por la misma razón: el run
 * congela el contrato de la unit al abrirse, y el planner lo deja sin vigencia
 * al enmendarlo (#70) o al retirar la unit (`work:remove`, 10.0.0). Sólo las
 * emite `endRunByPlanning`, y ningún otro evento gana con ellas una salida a
 * FAILED desde un estado abierto.
 */
export const CONTRACT_AMEND_EVENT = "contract-amend";

export const UNIT_REMOVE_EVENT = "unit-remove";

/**
 * Un cambio de contrato que sólo amplía el alcance (C1, 20.1.0) no cierra el
 * run: lo que se entregó cumpliendo el alcance anterior cumple el nuevo. Lo
 * emite `widenRunContract`, fuera de LEGAL_TRANSITIONS como los de arriba.
 */
export const CONTRACT_WIDEN_EVENT = "contract-widen";

/** Una entrega cuya aceptación cambia de resultado vuelve a su rol para que la estabilice (IE1, 1.8.2). */
export const STABILIZE_EVENT = "stabilize";
