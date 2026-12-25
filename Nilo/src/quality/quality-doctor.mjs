import { t } from "#core/texts";
import { readHarnessConfig } from "#install/install";
import { resolveProject } from "#core/paths";
import { buildWorkspaceGraph } from "#execution/workspace-graph";
import { listWorkItems } from "#work/work-items";
import { isOpenStatus, requiresAudit } from "#work/unit-states";

function setupDecision(item) {
  return {
    code: "QUALITY-V2-SETUP-REQUIRED",
    unit_id: item.id,
    // Las validaciones del proyecto las registra quien planifica (E3, 9.0.0): desde 20.0.0, el orchestrator.
    actor: "orchestrator",
    decision: t("Registrar las pruebas que el proyecto ya usa para las categorías que exige esta unidad."),
    impact: t("La unidad avanza igual, pero su auditoría abre un seguimiento del bloque por cada categoría que pide su riesgo y no tiene validación."),
    recommendation: t("Registrar con quality:validation:add las validaciones que el proyecto realmente usa; Nilo no inventará comandos de prueba."),
    options: [
      t("Registrar las validaciones: la auditoría las ejecuta."),
      t("Corregir el riesgo si fue clasificado por encima de su impacto real: cambia las categorías exigidas."),
    ],
    if_undecided: t("La unidad avanza y su auditoría nombra las categorías sin validación como seguimientos del bloque."),
  };
}

/** `nilo quality:doctor`: las validaciones registradas, su scope y las units que se auditarían sin ninguna. */
export async function qualityDoctor(project = ".") {
  const root = await resolveProject(project);
  const config = await readHarnessConfig(root);
  const validations = config.quality?.validations ?? [];
  const warnings = [];
  const decisions = [];
  const graph = await buildWorkspaceGraph(root);
  const knownScopes = new Set([".", ...graph.packages.flatMap((entry) => [entry.name, entry.path])]);
  for (const validation of validations.filter((entry) => !entry.container)) {
    for (const scope of (validation.scope ?? ".").split(",")) if (!knownScopes.has(scope)) warnings.push(t`${validation.id}: scope no detectado ${scope}; la validación se ejecutará en la raíz del proyecto`);
  }
  if (!validations.length) {
    const audited = (await listWorkItems(root)).filter((item) => isOpenStatus(item.status) && requiresAudit(item));
    for (const item of audited) decisions.push(setupDecision(item));
    if (decisions.length) warnings.push(t`QUALITY-V2-SETUP-REQUIRED: ${decisions.length} unit(s) que exigen auditoría no tienen validaciones registradas`);
  }
  return { schema_version: "2.0.0", ok: true, errors: [], warnings, validations: validations.length, decisions,
    workspace_packages: graph.packages.length, graph_sha256: graph.graph_sha256 };
}
