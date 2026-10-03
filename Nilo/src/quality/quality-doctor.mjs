import { readHarnessConfig } from "#install/install";
import { resolveProject } from "#core/paths";
import { buildValidationDag } from "#quality/quality-executor";
import { buildWorkspaceGraph } from "#execution/workspace-graph";
import { configuredQualityRunner } from "#execution/execution";
import { listWorkItems } from "#work/work-items";
import { requiresCertification } from "#agents/role-requirements";
import { runnerVisibilityDiagnostics } from "#execution/mount-scope";

/**
 * El bloqueo que anuncia el doctor debe ser el que va a aparecer al cerrar.
 *
 * Antes sólo miraba las validaciones V2, así que una unit con validaciones
 * configuradas salía `ok` y moría después en `code:run:audit` con
 * un gate distinto del que anunciaba: dos gates, un solo diagnóstico.
 */
function runnerDecision(units) {
  return {
    code: "RUNNER-PROVISION-REQUIRED",
    actor: "orchestrator",
    // El bloqueo es del proyecto, no de una unit: alcanza a todas las auditadas.
    unit_id: null,
    unit_ids: units.map((item) => item.id),
    decision: "Aprovisionar el runner aislado antes de que estas unidades lleguen a la auditoría.",
    impact: "Sin él, `nilo code:run:audit` no puede ejecutar la aceptación y devuelve RUNNER-PROVISION-REQUIRED al certificar.",
    recommendation: "Ejecutar `nilo tools:ensure runner --apply` (en segundo plano): instala Docker si falta y construye y registra la imagen desde la toolchain del proyecto.",
    options: [
      "Aprovisionar el runner ahora: la auditoría ya lo encuentra listo.",
      "Corregir el riesgo si fue clasificado por encima de su impacto real: cambia los gates aplicables.",
    ],
    if_undecided: "Las unidades avanzan hasta la auditoría y se aprovisiona ahí, después del trabajo.",
  };
}

function setupDecision(item) {
  return {
    code: "QUALITY-V2-SETUP-REQUIRED",
    unit_id: item.id,
    // Lo decide el flujo, no el propietario (F1, 8.0.0): el architect propone
    // sobre el stack real y el orchestrator registra.
    actor: "architect",
    decision: "Definir las pruebas reales para auditar esta unidad.",
    impact: "La unidad no podrá certificarse ni cerrarse hasta que sus validaciones estén configuradas.",
    recommendation: "Delegar al architect la propuesta de las validaciones V2 que el proyecto realmente usa y registrarlas con quality:validation:add; Nilo no inventará comandos de prueba.",
    options: [
      "Configurar validaciones V2: permite continuar con auditoría verificable.",
      "Corregir el riesgo si fue clasificado por encima de su impacto real: cambia los gates aplicables.",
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
  const decisions = [];
  let dag = null;
  try { dag = buildValidationDag(validations, capacity); } catch (error) { errors.push(error.message); }
  const graph = await buildWorkspaceGraph(root);
  const knownScopes = new Set([".", ...graph.packages.flatMap((entry) => [entry.name, entry.path])]);
  for (const validation of validations) {
    for (const scope of (validation.scope ?? ".").split(",")) if (!knownScopes.has(scope)) warnings.push(`${validation.id}: scope no detectado ${scope}; la validación se ejecutará en la raíz del proyecto`);
  }
  if (!(config.quality?.evidence?.environment_allowlist ?? []).length) warnings.push("evidence.environment_allowlist está vacía");
  const units = await listWorkItems(root);
  const audited = units.filter((item) => item.status !== "DONE" && requiresCertification(item));
  const mountDeficits = await runnerVisibilityDiagnostics(root, audited);
  for (const deficit of mountDeficits) {
    const write = deficit.mode === "write";
    const relativeLink = deficit.code === "EXTERNAL-LINK-RELATIVE";
    decisions.push({ ...deficit, actor: "orchestrator", decision: relativeLink ? "Declarar la dependencia con su ruta absoluta y montar ese directorio de sólo lectura."
      : write ? "Declarar este mount como escribible o reducir el write_set." : "Declarar este mount de sólo lectura.",
      impact: deficit.detail ?? `La unit no puede certificarse: ${deficit.path} queda fuera del proyecto y del aislamiento declarado.`,
      recommendation: "Usar quality:runner:configure con extra_mounts; Nilo no descubre ni modifica repositorios hermanos.",
      if_undecided: "La ejecución se bloqueará antes de invocar Docker." });
  }
  if (mountDeficits.length) warnings.push(`EXTERNAL-MOUNT-REQUIRED: ${mountDeficits.length} ruta(s) externa(s) requieren declarar su mount en el runner`
    + (mountDeficits.some((entry) => entry.source === "dependency-link") ? "; alguna es una dependencia enlazada en node_modules" : ""));
  if (!validations.length) {
    for (const item of audited) decisions.push(setupDecision(item));
    if (decisions.length) warnings.push(`QUALITY-V2-SETUP-REQUIRED: ${decisions.length} unit(s) que exigen certificación no tienen validaciones V2`);
  }
  const runner = await configuredQualityRunner(root).catch(() => null);
  const isolationVerified = Boolean(runner?.enforces_network && runner?.isolates_credentials && runner?.confines_workspace);
  if (!isolationVerified && audited.length) {
    decisions.push(runnerDecision(audited));
    warnings.push(`RUNNER-PROVISION-REQUIRED: ${audited.length} unit(s) que exigen certificación necesitan el runner aislado; `
      + (runner ? `el runner ${runner.name} no acredita aislamiento completo` : "no hay runner de aislamiento configurado"));
  }
  return { schema_version: "1.6.0", ok: errors.length === 0, errors, warnings, validations: validations.length,
    decisions, isolation_verified: isolationVerified, runner: runner?.name ?? null,
    workspace_packages: graph.packages.length, graph_sha256: graph.graph_sha256, scheduler: dag?.capacity ?? capacity, waves: dag?.layers.length ?? null };
}
