import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { t } from "#core/texts";
import { CANONICAL_CONFIG, managedContentMatches } from "#install/install";
import { canonicalJson } from "#core/json";
import { exists, harnessPaths, resolveProject, safeRelativePath, underRoot } from "#core/paths";
import { describeExpiredClaim, expiredClaimNotice, readClaimState } from "#work/claim-liveness";
import { listWorkItems, validateWorkItem } from "#work/work-items";
import { readWorkPlan, reconcileWorkTree, verifyWorkTree } from "#work/work-plan";
import { unregisteredInitiatives } from "#work/unit-storage";
import { CROSS_INITIATIVE_REMEDY, describeCrossing, initiativeCrossings } from "#work/initiative-dependencies";
import { selectCurrent } from "#work/unit-states";
import { withoutPaused } from "#work/stream-paused";
import { verifyFindings } from "#governance/findings";
import { agentRuntimeDoctor } from "#agents/agents";
import { modelProfileProblems } from "#agents/model-profile";
import { limitsProblems } from "#agents/admission";
import { budgetProblems } from "#runtime/usage-budget";
import { externalConfigProblems } from "#agents/external-providers";
import { structureConfigProblems } from "#quality/structure";

function check(condition, id, detail, errors) {
  if (!condition) errors.push(`${id}: ${detail}`);
}

function exactKeys(value, expected, label, errors) {
  const actual = Object.keys(value ?? {}).sort();
  const wanted = [...expected].sort();
  check(JSON.stringify(actual) === JSON.stringify(wanted), label, t`campos ${actual.join(", ")} != ${wanted.join(", ")}`, errors);
}

function allowedKeys(value, required, allowed, label, errors) {
  const actual = Object.keys(value ?? {});
  for (const key of required) check(actual.includes(key), label, t`falta ${key}`, errors);
  for (const key of actual) check(allowed.includes(key), label, t`campo desconocido ${key}`, errors);
}

/**
 * Frontera normativa entre los dos alcances de `validate`.
 *
 * Un error pertenece a `integrity` si un commit del candidato puede causarlo o
 * repararlo: esquema del config, work-items malformados, handoff desincronizado,
 * doctores, firmas y evidencia de los findings. Un error que es propiedad de la
 * cola y no del diff -un DIRECT-CANDIDATE que todavia nadie ha resuelto- es
 * salud global: ningun commit lo arregla, asi que usarlo como gate del candidato
 * produce un candado circular. En `integrity` ese dato no desaparece, se degrada
 * a warning.
 */
export async function validateProject(project = ".", { scope = "global-health" } = {}) {
  if (scope !== "global-health" && scope !== "integrity") throw new Error(t("validate --scope acepta global-health o integrity"));
  const integrity = scope === "integrity";
  const root = await resolveProject(project);
  const paths = harnessPaths(root);
  const errors = [];
  const warnings = [];
  for (const [id, path] of Object.entries({ config: paths.config, current: paths.current, manifest: paths.manifest })) {
    check(await exists(path), id, t`falta ${path}`, errors);
  }
  if (errors.length) return { root, scope: integrity ? "CANDIDATE_INTEGRITY" : "GLOBAL_HEALTH", candidate_effect: integrity ? "blocking" : "none", ok: false, errors, warnings, counts: {} };

  let config;
  let current;
  let manifest;
  try { config = JSON.parse(await readFile(paths.config, "utf8")); } catch (error) { errors.push(`config-json: ${error.message}`); }
  try { current = JSON.parse(await readFile(paths.current, "utf8")); } catch (error) { errors.push(`current-json: ${error.message}`); }
  try { manifest = JSON.parse(await readFile(paths.manifest, "utf8")); } catch (error) { errors.push(`manifest-json: ${error.message}`); }
  if (!config || !current || !manifest) return { root, scope: integrity ? "CANDIDATE_INTEGRITY" : "GLOBAL_HEALTH", candidate_effect: integrity ? "blocking" : "none", ok: false, errors, warnings, counts: {} };

  // El config de 13.0.0 (M1): sólo sus secciones, y la política fija tal como la da el paquete. Uno anterior lo
  // sube upgrade: validarlo con sus secciones retiradas sería aceptar dos formas del mismo fichero.
  const configFields = ["$schema", "schema_version", "project", "adoption", "paths", "scm", "agent_runtime",
    "execution", "quality", "validation", "security_adversary"];
  if (config.schema_version !== CANONICAL_CONFIG.version) {
    errors.push(t`config-version: ${config.schema_version} no es ${CANONICAL_CONFIG.version}; súbelo con nilo upgrade --apply`);
  } else {
    // Lo que el proyecto declara después de instalar, si lo declara: el despliegue, las rutas de interfaz y si su
    // exploración es obligatoria (18.0.0, que además los llena desde lo que prueba).
    allowedKeys(config, configFields, [...configFields, "deploy", "test_persona", "live_verification", "ui", "exploration", "external"], "config-fields", errors);
    // Los agentes externos (K3/K4, 21.3.0): la pausa por defecto de un proveedor agotado y el tope de intentos por unit.
    for (const problem of externalConfigProblems(config.external)) errors.push(`config-external: ${problem}`);
    allowedKeys(config.paths, CANONICAL_CONFIG.paths, CANONICAL_CONFIG.paths, "config-paths", errors);
    check(config.paths?.roles === ".Nilo/roles", "roles-path", config.paths?.roles, errors);
    for (const [section, expected] of [["execution", CANONICAL_CONFIG.execution], ["validation", CANONICAL_CONFIG.validation],
      ["security_adversary", CANONICAL_CONFIG.securityAdversary]]) {
      check(canonicalJson(config[section]) === canonicalJson(expected), `${section}-policy`, t("no es la política del paquete; nilo upgrade --apply la repone"), errors);
    }
    const agentRuntimeFields = Object.keys(CANONICAL_CONFIG.agentRuntime);
    allowedKeys(config.agent_runtime, agentRuntimeFields, [...agentRuntimeFields, ...CANONICAL_CONFIG.projectAgentRuntime], "config-agent-runtime", errors);
    // El perfil de modelos y los ajustes por rol (P1, 22.5.0), contra los valores que admite cada proveedor.
    for (const problem of modelProfileProblems(config.agent_runtime ?? {})) errors.push(`config-agent-profile: ${problem}`);
    for (const problem of limitsProblems(config.agent_runtime?.limits)) errors.push(`config-agent-limits: ${problem}`);
  for (const problem of budgetProblems(config.agent_runtime?.budget)) errors.push(`config-agent-budget: ${problem}`);
    check(config.agent_runtime?.default_role === "orchestrator", "agent-default-role", config.agent_runtime?.default_role, errors);
    for (const validation of config.quality?.validations ?? []) {
      allowedKeys(validation, ["id", "category", "scope", "command"], ["id", "category", "scope", "command", "cwd", "proven_by", "interface", "container"], `quality-validation ${validation?.id}`, errors);
    }
    // Los umbrales de estructura (22.8.0), si el proyecto los declara.
    for (const problem of structureConfigProblems(config.quality?.structure)) errors.push(`config-structure: ${problem}`);
  }
  check(["observe", "advisory", "enforce", "governed"].includes(config.adoption?.mode), "adoption-mode", config.adoption?.mode, errors);
  let docsRoot;
  try { docsRoot = safeRelativePath(config.paths?.docs, "paths.docs"); } catch (error) { errors.push(`docs-root: ${error.message}`); }
  if (docsRoot) {
    if (docsRoot !== "docs" && await exists(join(root, "docs")) && (await readdir(join(root, "docs"))).length) {
      warnings.push(t`docs humano preservado; catálogo del harness en ${docsRoot}`);
    }
  }

  const items = [];
  try { items.push(...await listWorkItems(root)); } catch (error) { errors.push(`queue: ${error.message}`); }
  try { await readWorkPlan(root); } catch (error) { errors.push(`work-plan: ${error.message}`); }
  try {
    const reconciliation = await reconcileWorkTree({ project: root });
    if (!reconciliation.ok) errors.push(...reconciliation.diagnostics.map((entry) => `work-tree: ${entry}`));
    else if (reconciliation.actions.length) warnings.push(t`work-tree: reparación pendiente (${reconciliation.actions.map((entry) => entry.action).join(", ")}): nilo work:reconcile --apply`);
    else await verifyWorkTree({ project: root });
  } catch (error) { errors.push(`work-tree: ${error.message}`); }
  try {
    const initiatives = await unregisteredInitiatives(root);
    errors.push(...initiatives.errors.map((error) => `initiative: ${error}`));
    errors.push(...initiatives.unregistered.map((id) => t`initiative no registrada: ${id}`));
  } catch (error) { errors.push(`initiative: ${error.message}`); }
  // Las dependencias cruzadas que ya había antes de 19.0.0 se avisan: no paran el trabajo en curso (N3).
  try {
    warnings.push(...(await initiativeCrossings(root)).filter((crossing) => !crossing.satisfied)
      .map((crossing) => `WORK-DEPENDENCY-CROSS-INITIATIVE: ${describeCrossing(crossing)}; ${CROSS_INITIATIVE_REMEDY}`));
  } catch (error) { errors.push(`initiative: ${error.message}`); }
  for (const item of items) {
    try { validateWorkItem(item); } catch (error) { errors.push(`${item.id ?? "work-item"}: ${error.message}`); }
    try {
      const findings = await verifyFindings(root, item.id, { allowOpenDirect: integrity });
      errors.push(...findings.errors.map((error) => `${item.id}: ${error}`));
      warnings.push(...findings.warnings.map((warning) => `${item.id}: finding warning: ${warning}`));
    } catch (error) { errors.push(`${item.id}: findings: ${error.message}`); }
  }
  // Varias units activas a la vez son lo normal desde los lotes: lo que se comprueba es cuál es la actual (VD1, 1.7.4).
  const selected = selectCurrent(await withoutPaused(root, items));
  check(current.work_item_id === (selected?.id ?? null), "current-work-item", `${current.work_item_id} != ${selected?.id ?? null}`, errors);
  if (selected) {
    check(current.status === selected.status, "current-status", `${current.status} != ${selected.status}`, errors);
    check(current.goal === selected.goal, "current-goal", t("no coincide con work-item"), errors);
  }
  // HANDOFF.md es bajo demanda desde 15.0.0 (C3): una foto que alguien pidió, no estado que validar.

  try {
    // Validar mira y avisa; soltar lo vencido es de quien reclama o de `next` (AL3, 1.8.0).
    const { active, expired } = await readClaimState(root);
    for (const claim of [...active, ...expired]) {
      // Un claim de planificación no apunta a una unit: su ancla es el contexto.
      const planning = claim.work_item_id === null && typeof claim.planning_context === "string";
      if (!planning) check(items.some((item) => item.id === claim.work_item_id), "claim-work-item", claim.work_item_id, errors);
    }
    warnings.push(...expired.map((claim) => `claim-expired: ${describeExpiredClaim(expiredClaimNotice(claim))}`));
  } catch (error) { errors.push(`claims: ${error.message}`); }

  try {
    const agents = await agentRuntimeDoctor(root);
    errors.push(...agents.errors.map((error) => `agent-runtime: ${error}`));
  } catch (error) { errors.push(`agent-runtime: ${error.message}`); }

  for (const entry of manifest.managed ?? []) {
    const path = underRoot(root, entry.path);
    if (!(await exists(path))) {
      warnings.push(t`managed missing: ${entry.path}; lo repone nilo upgrade --apply`);
      continue;
    }
    if (entry.kind === "documentation" || entry.kind === "runtime-state"
      || entry.path === ".Nilo/CURRENT.json" || entry.path === ".Nilo/HANDOFF.md") continue;
    if (!managedContentMatches(entry, await readFile(path))) warnings.push(`managed modified: ${entry.path}`);
  }
  return {
    root,
    scope: integrity ? "CANDIDATE_INTEGRITY" : "GLOBAL_HEALTH",
    candidate_effect: integrity ? "blocking" : "none",
    ok: errors.length === 0,
    errors,
    warnings,
    counts: { work_items: items.length },
  };
}
