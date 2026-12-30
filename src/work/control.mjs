import { withLock } from "#core/lock";
import { harnessPaths } from "#core/paths";

/**
 * El candado `control`: lo toma quien cambia el reparto del trabajo (claims, delegaciones, preguntas, hallazgos, el árbol), y
 * se pide sólo aquí. No es reentrante: quien ya lo tiene no lo vuelve a pedir.
 */
export const withControl = (root, operation) => withLock(harnessPaths(root).locks, "control", operation);
