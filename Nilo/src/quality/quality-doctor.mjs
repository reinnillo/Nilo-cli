import { readHarnessConfig } from "#install/install";
import { resolveProject } from "#core/paths";
import { buildValidationDag } from "#quality/quality-executor";
import { buildWorkspaceGraph } from "#execution/workspace-graph";
import { listWorkItems } from "#work/work-items";

const AUDITED_RISKS = new Set(["high", "critical", "l5"]);

function setupDecision(item) {
  return {
    code: "QUALITY-V2-SETUP-REQUIRED",
    unit_id: item.id,
    decision: "Definir las pruebas reales para auditar esta unidad.",
    impact: "La unidad no podrá certificarse ni cerrarse hasta que sus validaciones estén configuradas y aprobadas.",
    recommendation: "Registrar ahora las validaciones V2 que el proyecto realmente usa; Nilo no inventará comandos de prueba.",
    options: [
      "Configurar validaciones V2: permite continuar con auditoría verificable.",
      "Corregir el riesgo si fue clasificado por encima de su impacto real: cambia los gates aplicables.",
      "Detener la unidad: conserva el bloqueo hasta contar con las pruebas correctas.",
    ],
    if_undecided: "La unidad permanece sin ruta legítima de auditoría.",
  };
}

export async function qualityDoctor(project = ".") {
  const root = await resolveProject(project);
  const config = await readHarnessConfig(root);
  const validations = config.quality?.validations ?? [];
  const scheduler = config.quality?.scheduler ?? {};
  const capacity = { max_concurrency: scheduler.max_concurrency, cpu_units: scheduler.max_cpu_units, memory_mb: scheduler.max_memory_mb };
  const errors = [];
  const warnings = [];
  const ownerDecisions = [];
  let dag = null;
  try { dag = buildValidationDag(validations, capacity); } catch (error) { errors.push(error.message); }
  const graph = await buildWorkspaceGraph(root);
  const knownScopes = new Set([".", ...graph.packages.flatMap((entry) => [entry.name, entry.path])]);
  for (const validation of validations) {
    for (const scope of (validation.scope ?? ".").split(",")) if (!knownScopes.has(scope)) warnings.push(`${validation.id}: scope no detectado ${scope}; la validación se ejecutará en la raíz del proyecto`);
  }
  if (!(config.quality?.evidence?.environment_allowlist ?? []).length) warnings.push("evidence.environment_allowlist está vacía");
  if (!validations.length) {
    const units = await listWorkItems(root);
    for (const item of units) {
      if (item.status !== "DONE" && AUDITED_RISKS.has(item.risk)) ownerDecisions.push(setupDecision(item));
    }
    if (ownerDecisions.length) warnings.push(`QUALITY-V2-SETUP-REQUIRED: ${ownerDecisions.length} unit(s) de riesgo alto no tienen validaciones V2`);
  }
  return { schema_version: "1.4.0", ok: errors.length === 0, errors, warnings, validations: validations.length,
    owner_decisions: ownerDecisions,
    workspace_packages: graph.packages.length, graph_sha256: graph.graph_sha256, scheduler: dag?.capacity ?? capacity, waves: dag?.layers.length ?? null };
}
