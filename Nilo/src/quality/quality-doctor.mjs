import { readHarnessConfig } from "#install/install";
import { resolveProject } from "#core/paths";
import { buildValidationDag } from "#quality/quality-executor";
import { buildWorkspaceGraph } from "#execution/workspace-graph";
import { configuredQualityRunner } from "#execution/execution";
import { projectIsolation } from "#execution/isolation";
import { listWorkItems } from "#work/work-items";
import { isOpenStatus, requiresAudit } from "#work/unit-states";
import { runnerVisibilityDiagnostics } from "#execution/mount-scope";

/**
 * Con `isolation: docker` y un runner que no acredita aislamiento, la auditoría
 * fallará al ejecutar (H1, 9.0.0). En el host no hay runner que pedir.
 */
function runnerDecision(units) {
  return {
    code: "ISOLATION-RUNNER-UNAVAILABLE",
    actor: "orchestrator",
    // El fallo es del proyecto, no de una unit: alcanza a todas las auditadas.
    unit_id: null,
    unit_ids: units.map((item) => item.id),
    decision: "Reconstruir el runner Docker o volver a probar en el host.",
    impact: "Con execution.isolation: docker, `nilo code:block:audit` no puede ejecutar la aceptación y devuelve ISOLATION-RUNNER-UNAVAILABLE.",
    recommendation: "Ejecutar `nilo tools:ensure runner --apply` (en segundo plano): instala Docker si falta y reconstruye la imagen desde la toolchain del proyecto.",
    options: [
      "Reconstruir el runner: la auditoría lo encuentra listo.",
      "Volver al host (decisión del propietario): nilo isolation host --apply.",
    ],
    if_undecided: "Las unidades avanzan hasta la auditoría y fallan ahí.",
  };
}

function setupDecision(item) {
  return {
    code: "QUALITY-V2-SETUP-REQUIRED",
    unit_id: item.id,
    // Las validaciones del proyecto las registra el planner al planificar (E3, 9.0.0).
    actor: "planner",
    decision: "Registrar las pruebas que el proyecto ya usa para las categorías que exige esta unidad.",
    impact: "La unidad avanza igual, pero sus categorías obligatorias quedan sin evidencia en el Quality Plan (missing_required_categories).",
    recommendation: "Registrar con quality:validation:add las validaciones V2 que el proyecto realmente usa; Nilo no inventará comandos de prueba.",
    options: [
      "Registrar las validaciones V2: la auditoría las ejecuta.",
      "Corregir el riesgo si fue clasificado por encima de su impacto real: cambia las categorías exigidas.",
    ],
    if_undecided: "La unidad avanza y sus categorías sin validación quedan nombradas en el Quality Plan.",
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
  const audited = units.filter((item) => isOpenStatus(item.status) && requiresAudit(item));
  const mountDeficits = await runnerVisibilityDiagnostics(root, audited);
  for (const deficit of mountDeficits) {
    const write = deficit.mode === "write";
    const relativeLink = deficit.code === "EXTERNAL-LINK-RELATIVE";
    decisions.push({ ...deficit, actor: "orchestrator", decision: relativeLink ? "Declarar la dependencia con su ruta absoluta y montar ese directorio de sólo lectura."
      : write ? "Declarar este mount como escribible o reducir el write_set." : "Declarar este mount de sólo lectura.",
      impact: deficit.detail ?? `La unit no puede auditarse: ${deficit.path} queda fuera del proyecto y del aislamiento declarado.`,
      recommendation: "Usar quality:runner:configure con extra_mounts; Nilo no descubre ni modifica repositorios hermanos.",
      if_undecided: "La ejecución se bloqueará antes de invocar Docker." });
  }
  if (mountDeficits.length) warnings.push(`EXTERNAL-MOUNT-REQUIRED: ${mountDeficits.length} ruta(s) externa(s) requieren declarar su mount en el runner`
    + (mountDeficits.some((entry) => entry.source === "dependency-link") ? "; alguna es una dependencia enlazada en node_modules" : ""));
  if (!validations.length) {
    for (const item of audited) decisions.push(setupDecision(item));
    if (decisions.length) warnings.push(`QUALITY-V2-SETUP-REQUIRED: ${decisions.length} unit(s) que exigen auditoría no tienen validaciones V2`);
  }
  const isolation = projectIsolation(config);
  const runner = await configuredQualityRunner(root).catch(() => null);
  const isolationVerified = Boolean(runner?.enforces_network && runner?.isolates_credentials && runner?.confines_workspace);
  if (isolation === "docker" && !isolationVerified && audited.length) {
    decisions.push(runnerDecision(audited));
    warnings.push(`ISOLATION-RUNNER-UNAVAILABLE: ${audited.length} unit(s) que exigen auditoría corren en el runner Docker; `
      + (runner ? `el runner ${runner.name} no acredita aislamiento completo` : "no hay runner Docker que ejecute"));
  }
  return { schema_version: "1.7.0", ok: errors.length === 0, errors, warnings, validations: validations.length,
    decisions, isolation, isolation_verified: isolationVerified, runner: runner?.name ?? null,
    workspace_packages: graph.packages.length, graph_sha256: graph.graph_sha256, scheduler: dag?.capacity ?? capacity, waves: dag?.layers.length ?? null };
}
