import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { documentationProfiles } from "#install/catalog";
import { CANONICAL_CONFIG } from "#install/install";
import { canonicalJson, sha256 } from "#core/json";
import { exists, harnessPaths, resolveProject, safeRelativePath, underRoot } from "#core/paths";
import { listClaims } from "#work/claims";
import { listWorkItems, validateWorkItem } from "#work/work-items";
import { readWorkPlan, reconcileWorkTree, verifyWorkTree } from "#work/work-plan";
import { driftRemedy, storeDrift } from "#work/store-journal";
import { REQUEST_STORE } from "#work/request-store";
import { unregisteredInitiatives } from "#work/unit-storage";
import { currentHumanGate, renderHandoff } from "#work/handoff";
import { isActiveStatus, selectCurrent } from "#work/unit-states";
import { verifyFindings } from "#governance/findings";
import { agentRuntimeDoctor } from "#agents/agents";

function check(condition, id, detail, errors) {
  if (!condition) errors.push(`${id}: ${detail}`);
}

function exactKeys(value, expected, label, errors) {
  const actual = Object.keys(value ?? {}).sort();
  const wanted = [...expected].sort();
  check(JSON.stringify(actual) === JSON.stringify(wanted), label, `campos ${actual.join(", ")} != ${wanted.join(", ")}`, errors);
}

function allowedKeys(value, required, allowed, label, errors) {
  const actual = Object.keys(value ?? {});
  for (const key of required) check(actual.includes(key), label, `falta ${key}`, errors);
  for (const key of actual) check(allowed.includes(key), label, `campo desconocido ${key}`, errors);
}

/**
 * Frontera normativa entre los dos alcances de `validate`.
 *
 * Un error pertenece a `integrity` si un commit del candidato puede causarlo o
 * repararlo: esquema del config, work-items malformados, handoff desincronizado,
 * doctores, firmas y evidencia de los findings. Un error que es propiedad de la
 * cola y no del diff -cuantas units estan activas a la vez, un DIRECT-CANDIDATE
 * que todavia nadie ha resuelto- es salud global: ningun commit lo arregla, asi
 * que usarlo como gate del candidato produce un candado circular. En `integrity`
 * ese dato no desaparece, se degrada a warning.
 */
export async function validateProject(project = ".", { scope = "global-health" } = {}) {
  if (scope !== "global-health" && scope !== "integrity") throw new Error("validate --scope acepta global-health o integrity");
  const integrity = scope === "integrity";
  const root = await resolveProject(project);
  const paths = harnessPaths(root);
  const errors = [];
  const warnings = [];
  for (const [id, path] of Object.entries({ config: paths.config, current: paths.current, handoff: paths.handoff, manifest: paths.manifest })) {
    check(await exists(path), id, `falta ${path}`, errors);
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
  const configFields = ["$schema", "schema_version", "project", "adoption", "paths", "documentation", "scm", "knowledge", "agent_runtime",
    "execution", "quality", "validation", "security_adversary"];
  if (config.schema_version !== CANONICAL_CONFIG.version) {
    errors.push(`config-version: ${config.schema_version} no es ${CANONICAL_CONFIG.version}; súbelo con nilo upgrade --apply`);
  } else {
    allowedKeys(config, configFields, configFields, "config-fields", errors);
    allowedKeys(config.paths, CANONICAL_CONFIG.paths, CANONICAL_CONFIG.paths, "config-paths", errors);
    check(config.paths?.roles === ".Nilo/roles", "roles-path", config.paths?.roles, errors);
    for (const [section, expected] of [["execution", CANONICAL_CONFIG.execution], ["validation", CANONICAL_CONFIG.validation],
      ["security_adversary", CANONICAL_CONFIG.securityAdversary]]) {
      check(canonicalJson(config[section]) === canonicalJson(expected), `${section}-policy`, "no es la política del paquete; nilo upgrade --apply la repone", errors);
    }
    const agentRuntimeFields = Object.keys(CANONICAL_CONFIG.agentRuntime);
    allowedKeys(config.agent_runtime, agentRuntimeFields, [...agentRuntimeFields, "autonomy"], "config-agent-runtime", errors);
    check(config.agent_runtime?.default_role === "orchestrator", "agent-default-role", config.agent_runtime?.default_role, errors);
    check(config.agent_runtime?.preflight_acknowledgement === "HARNESS-READY", "agent-preflight", config.agent_runtime?.preflight_acknowledgement, errors);
    for (const validation of config.quality?.validations ?? []) {
      allowedKeys(validation, ["id", "category", "scope", "command"], ["id", "category", "scope", "command", "cwd"], `quality-validation ${validation?.id}`, errors);
    }
  }
  check(["observe", "advisory", "enforce", "governed"].includes(config.adoption?.mode), "adoption-mode", config.adoption?.mode, errors);
  check(["minimal", "standard", "exploration"].includes(config.documentation?.profile), "docs-profile", config.documentation?.profile, errors);
  let docsRoot;
  try { docsRoot = safeRelativePath(config.paths?.docs, "paths.docs"); } catch (error) { errors.push(`docs-root: ${error.message}`); }
  if (docsRoot) {
    const expectedDocs = documentationProfiles[config.documentation.profile].map((path) => `${docsRoot}/${path}`);
    check(JSON.stringify(config.documentation.required) === JSON.stringify(expectedDocs), "docs-required", "no coincide con el perfil y docs root", errors);
    for (const path of expectedDocs) check(await exists(underRoot(root, path)), "documentation", `falta ${path}`, errors);
    if (docsRoot !== "docs" && await exists(join(root, "docs")) && (await readdir(join(root, "docs"))).length) {
      warnings.push(`docs humano preservado; catálogo del harness en ${docsRoot}`);
    }
  }

  const items = [];
  try { items.push(...await listWorkItems(root)); } catch (error) { errors.push(`queue: ${error.message}`); }
  try { await readWorkPlan(root); } catch (error) { errors.push(`work-plan: ${error.message}`); }
  try {
    const reconciliation = await reconcileWorkTree({ project: root });
    if (!reconciliation.ok) errors.push(...reconciliation.diagnostics.map((entry) => `work-tree: ${entry}`));
    else if (reconciliation.actions.length) warnings.push(`work-tree: reparación pendiente (${reconciliation.actions.map((entry) => entry.action).join(", ")})`);
    else await verifyWorkTree({ project: root });
  } catch (error) { errors.push(`work-tree: ${error.message}`); }
  try {
    errors.push(...(await storeDrift(root, { store: REQUEST_STORE }))
      .map((entry) => `requests: ${REQUEST_STORE.errorCode}: ${driftRemedy(entry, { store: REQUEST_STORE })}`));
  } catch (error) { errors.push(`requests: ${error.message}`); }
  try {
    const initiatives = await unregisteredInitiatives(root);
    errors.push(...initiatives.errors.map((error) => `initiative: ${error}`));
    errors.push(...initiatives.unregistered.map((id) => `initiative no registrada: ${id}`));
  } catch (error) { errors.push(`initiative: ${error.message}`); }
  for (const item of items) {
    try { validateWorkItem(item); } catch (error) { errors.push(`${item.id ?? "work-item"}: ${error.message}`); }
    try {
      const findings = await verifyFindings(root, item.id, { allowOpenDirect: integrity });
      errors.push(...findings.errors.map((error) => `${item.id}: ${error}`));
      warnings.push(...findings.warnings.map((warning) => `${item.id}: finding warning: ${warning}`));
    } catch (error) { errors.push(`${item.id}: findings: ${error.message}`); }
  }
  const active = items.filter((item) => isActiveStatus(item.status));
  if (!integrity) check(active.length <= 1, "current-cardinality", `hay ${active.length} work-items activos`, errors);
  else check(active.length <= 1, "current-cardinality", `hay ${active.length} work-items activos`, warnings);
  const selected = selectCurrent(items);
  check(current.work_item_id === (selected?.id ?? null), "current-work-item", `${current.work_item_id} != ${selected?.id ?? null}`, errors);
  if (selected) {
    check(current.status === selected.status, "current-status", `${current.status} != ${selected.status}`, errors);
    check(current.goal === selected.goal, "current-goal", "no coincide con work-item", errors);
  }
  const expectedHandoff = renderHandoff(config.project.name, config.paths.docs, selected, await currentHumanGate(root, selected));
  check(await readFile(paths.handoff, "utf8") === expectedHandoff, "handoff", "no coincide con estado/queue; ejecuta generate", errors);

  try {
    const claims = await listClaims(root);
    for (const claim of claims) {
      // Un claim de planificación no apunta a una unit: su ancla es el contexto.
      const planning = claim.work_item_id === null && typeof claim.planning_context === "string";
      if (!planning) check(items.some((item) => item.id === claim.work_item_id), "claim-work-item", claim.work_item_id, errors);
      check(Date.parse(claim.expires_at) > Date.now(), "claim-expiry", planning ? `planning:${claim.planning_context}` : claim.work_item_id, errors);
    }
  } catch (error) { errors.push(`claims: ${error.message}`); }

  try {
    const agents = await agentRuntimeDoctor(root);
    errors.push(...agents.errors.map((error) => `agent-runtime: ${error}`));
  } catch (error) { errors.push(`agent-runtime: ${error.message}`); }

  for (const entry of manifest.managed ?? []) {
    const path = underRoot(root, entry.path);
    if (!(await exists(path))) {
      warnings.push(`managed missing: ${entry.path}`);
      continue;
    }
    if (entry.kind === "documentation" || entry.kind === "runtime-state"
      || entry.path === ".Nilo/CURRENT.json" || entry.path === ".Nilo/HANDOFF.md") continue;
    const actual = sha256(await readFile(path));
    if (actual !== entry.sha256) warnings.push(`managed modified: ${entry.path}`);
  }
  return {
    root,
    scope: integrity ? "CANDIDATE_INTEGRITY" : "GLOBAL_HEALTH",
    candidate_effect: integrity ? "blocking" : "none",
    ok: errors.length === 0,
    errors,
    warnings,
    counts: { documents: config.documentation.required.length, work_items: items.length },
  };
}
