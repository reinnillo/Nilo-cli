/**
 * Qué units cubre una delegación. Es una hoja: la leen el registro de rondas
 * (`code-run`), `next` y el cierre, y ninguno puede importar el módulo de
 * delegaciones sin arrastrar el resto de `agents`.
 *
 * Una delegación de unit cubre su `work_item_id`. La de un bloque que se audita
 * entero (8.1.0, #84) cubre cada unit que nombra en `work_item_ids`: es un solo
 * encargo al auditor que juzga el bloque.
 */
export function delegationCovers(delegation, unitId) {
  return Boolean(unitId) && (delegation?.work_item_id === unitId || (delegation?.work_item_ids ?? []).includes(unitId));
}
