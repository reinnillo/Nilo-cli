import { p, t } from "#core/texts";
import { affectedBy, buildWorkspaceGraph, scopeAffected } from "#execution/workspace-graph";
import { resolveOperationCwd } from "#execution/operation-cwd";
import { containerTouched } from "#execution/container-check";
import { outputPlace } from "#work/command-outputs";
import { CONTAINER_CATEGORY, CONTRACT_CATEGORY } from "#quality/quality-validations";

/**
 * Qué corre en una auditoría además de la aceptación de cada unit (H2, 9.0.0):
 * las validaciones que el proyecto registró para las categorías que pide el
 * riesgo, una vez por auditoría.
 *
 * - `unit` para todo riesgo salvo `docs`: la suite del proyecto.
 * - `integration` desde `high`.
 * - `l5` añade el hack, que no es una categoría sino un rol.
 * - la que se probó contra fallos reales (`proven_by`, RF2 1.6.1), en cualquier
 *   riesgo: existe porque ese defecto ya se repitió y sólo lo veía un auditor.
 * - la que junta los dos lados de una interfaz ya cerrada (`contrato`, CT2 1.8.0),
 *   en cualquier riesgo: cada lado, por su cuenta, pasa contra su propia idea del otro.
 *
 * - la que construye y arranca el contenedor (`container`, CM1 1.8.0), aparte: la corre
 *   Nilo desde un árbol con sólo lo que se guarda, si el bloque cambió algo que entra en él.
 *
 * Una categoría exigida sin validación registrada no detiene nada: es un
 * seguimiento del bloque que encauza la sesión del orchestrator. Nilo no inventa comandos.
 */

export const AUDIT_CATEGORIES_BY_RISK = Object.freeze({
  docs: Object.freeze([]),
  low: Object.freeze(["unit"]),
  medium: Object.freeze(["unit"]),
  high: Object.freeze(["unit", "integration"]),
  critical: Object.freeze(["unit", "integration"]),
  l5: Object.freeze(["unit", "integration"]),
});

export function auditCategories(risk) {
  return AUDIT_CATEGORIES_BY_RISK[risk] ?? AUDIT_CATEGORIES_BY_RISK.medium;
}

/**
 * Las validaciones a correr para `items` (las units auditadas juntas) y las
 * categorías que faltan, cada una con las units que la exigen. Cada validación
 * registrada corre una vez, en su `cwd` resuelto como en el resto de Nilo.
 *
 * Sólo corre la que comprueba algo que el bloque cambió (BL1, 1.3.0): con
 * `paths`, las rutas que el bloque toca, una validación cuyo `scope` no las
 * contiene ni depende de ellas por el grafo queda en `skipped` con su motivo.
 * La de raíz o sin `scope` corre siempre; sin rutas conocidas, todas.
 *
 * `also` son categorías que quien pregunta quiere ver aunque el juicio no las
 * exija, por ejemplo tipos y estilo antes de entregar (EN6, 1.8.4): sus
 * validaciones salen con `beyond_audit`.
 */
export async function auditValidationPlan(root, config, items, { paths = null, also = [] } = {}) {
  const required = new Map();
  for (const item of items) {
    for (const category of auditCategories(item.risk)) required.set(category, [...(required.get(category) ?? []), item.id]);
  }
  const registered = config?.quality?.validations ?? [];
  const always = registered.filter((entry) => entry.proven_by?.length || entry.category === CONTRACT_CATEGORY);
  const wished = registered.filter((entry) => also.includes(entry.category));
  const graph = registered.length && (required.size || always.length || wished.length) ? await buildWorkspaceGraph(root) : null;
  const affected = affectedBy(graph, paths);
  const validations = [];
  const skipped = [];
  const missing = [];
  const consider = async (entry, units, extra = {}) => {
    if (validations.some((value) => value.id === entry.id) || skipped.some((value) => value.id === entry.id)) return;
    const scope = scopeAffected(graph, affected, entry.scope);
    if (!scope.applies) { skipped.push({ id: entry.id, category: entry.category, scope: entry.scope, reason: scope.reason, units }); return; }
    const cwd = await resolveOperationCwd(root, graph, { id: t`validación ${entry.id}`, scope: entry.scope ?? ".", cwd: entry.cwd, command: entry.command });
    validations.push({ id: entry.id, category: entry.category, command: entry.command, cwd, units, ...extra });
  };
  for (const category of [...required.keys()].sort()) {
    const units = [...new Set(required.get(category))].sort();
    const own = registered.filter((entry) => entry.category === category);
    if (!own.length) { missing.push({ category, units }); continue; }
    for (const entry of own) await consider(entry, units);
  }
  for (const entry of always) await consider(entry, items.map((item) => item.id).sort());
  for (const entry of wished) await consider(entry, items.map((item) => item.id).sort(), { beyond_audit: true });
  const containers = [];
  for (const { id, category, scope, command, container } of registered.filter((entry) => entry.category === CONTAINER_CATEGORY && entry.container)) {
    const units = items.map((item) => item.id).sort();
    if (await containerTouched(root, container, paths)) containers.push({ id, command, container, units });
    else skipped.push({ id, category, scope, reason: t("nada de lo que cambió entra en el contenedor"), units });
  }
  return { categories: [...required.keys()].sort(), validations, containers, skipped, missing };
}

/** El seguimiento de una categoría que falta: lo encauza la sesión del orchestrator. */
export function missingValidationFollowUp({ category, units }) {
  return { kind: "missing-validation", category, units,
    detail: t(p`el riesgo de ${units.join(", ")} exige una validación ${category} y el proyecto no tiene ninguna registrada; `,
      p`la sesión del orchestrator la registra (nilo quality:validation:add --category ${category} ...) o crea la unit de seguimiento`) };
}

/** Un fallo previo conserva la evidencia determinista o el diagnóstico que lo atribuyó. */
export function preexistingFailureFollowUp(result, units, diagnosis) {
  return { kind: "preexisting-failure", category: result.category, validation: result.id, units,
    ...(result.evidence ? { evidence: result.evidence } : {}),
    detail: t`la validación ${result.id} (${result.command}) ya fallaba: ${diagnosis.cause}` + outputPlace(result) };
}
