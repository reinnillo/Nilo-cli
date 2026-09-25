import { RETIRED_ROLE_IDS, RETIRED_ROLE_REPLACEMENT } from "#agents/roles";

/**
 * Alcance de la certificación: qué units la exigen y qué roles entregan lo que
 * se certifica. Es un módulo hoja a propósito: `history` decide a qué estado
 * lleva cada entrega y no puede importar `certification` ni
 * `role-requirements`, que ya importan `history`. Sin él, `history` repetía a
 * mano la condición y mandaba a auditoría entregas sin candidato (#62).
 */

export const AUDITED_RISKS = new Set(["high", "critical", "l5"]);

/**
 * Unit que `close` no cierra sin un certificado: la misma regla que aplica
 * `close`. Todo `kind=code` la cumple aunque su riesgo sea bajo o medio, porque
 * el ciclo de código termina en `code:run:audit`, que exige el runner aislado.
 * Los avisos previos (`next`, `quality:doctor`) tienen que usar esta misma
 * definición o el bloqueo sólo aparece después de haber hecho el trabajo.
 */
export function requiresCertification(item) {
  return item?.kind === "code" || AUDITED_RISKS.has(item?.risk);
}

/**
 * Roles que producen un candidato auditable: los que entregan código o diseño,
 * y los retirados cuyo sucesor es uno de ellos. El auditor certifica un diff
 * contra su Quality Plan; una propuesta o un plan no son eso.
 */
const PRODUCERS = new Set(["developer", "product-designer"]);
export const CANDIDATE_ROLES = new Set([...PRODUCERS,
  ...RETIRED_ROLE_IDS.filter((role) => PRODUCERS.has(RETIRED_ROLE_REPLACEMENT[role]))]);
