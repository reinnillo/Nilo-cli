import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { changedPaths, candidate, git } from "./git.mjs";
import { readJson, sha256, writeJsonAtomic } from "./json.mjs";
import { exists, harnessPaths, resolveProject } from "./paths.mjs";
import { getWorkItem } from "./work-items.mjs";
import { readHarnessConfig } from "./install.mjs";
import { readTelemetry } from "./telemetry.mjs";

const LEVEL = Object.freeze({ docs: 0, low: 1, medium: 2, high: 3, critical: 4, l5: 5 });
const COST = Object.freeze({ lint: "low", typecheck: "low", unit: "low", harness: "low", build: "medium",
  integration: "medium", coverage: "medium", security: "medium", e2e: "high", visual: "high", a11y: "medium", other: "medium" });
const DEFAULT_BUDGET_MS = Object.freeze({ docs: 60_000, low: 120_000, medium: 300_000, high: 900_000, critical: null, l5: null });

function pathRisk(change) {
  const path = change.path.toLowerCase();
  if (change.status === "D" && /(test|spec)/.test(path)) return { level: "critical", reason: "test eliminado" };
  if (/^(migrations?|database|infra|deploy|\.github\/workflows|harness|\.harness)\//.test(path)) return { level: "critical", reason: "datos, infraestructura o gobierno" };
  if (/(auth|permission|security|secret|payment|billing|tenant)/.test(path)) return { level: "high", reason: "seguridad, autorización o dinero" };
  if (/\.(css|scss|sass|less)$/.test(path)) return { level: "low", reason: "presentación localizada" };
  if (/\.(md|mdx|txt)$/.test(path) || /^docs\//.test(path)) return { level: "docs", reason: "documentación" };
  if (/(api|schema|contract|integration|webhook)/.test(path)) return { level: "high", reason: "contrato o integración" };
  if (/(test|spec)/.test(path)) return { level: "medium", reason: "prueba" };
  return { level: "medium", reason: "código o ruta sin regla más específica" };
}

function surfacesFor(path) {
  const value = path.toLowerCase();
  const result = new Set();
  if (/\.(css|scss|sass|less)$/.test(value)) result.add("ui-style");
  if (/(auth|session|permission|tenant|idor)/.test(value)) { result.add("authentication-authorization"); result.add("security"); }
  if (/(api|schema|contract|webhook)/.test(value)) result.add("contract-api");
  if (/(database|migration|prisma|sql)/.test(value)) result.add("data");
  if (/(infra|deploy|cloudflare|\.github\/workflows)/.test(value)) result.add("infrastructure");
  if (/(shared|common|core)/.test(value)) result.add("shared-behavior");
  if (/(test|spec)/.test(value)) result.add("test-code");
  if (!result.size) result.add("local-code");
  return [...result];
}

function affectedPackage(path) {
  const parts = path.split("/");
  if (["apps", "packages", "services"].includes(parts[0]) && parts[1]) return `${parts[0]}/${parts[1]}`;
  return ".";
}

function categoryFor(command, explicit) {
  if (explicit) return explicit;
  const value = command.toLowerCase();
  if (/typecheck|tsc/.test(value)) return "typecheck";
  if (/lint|eslint|biome/.test(value)) return "lint";
  if (/visual|screenshot/.test(value)) return "visual";
  if (/a11y|accessib|axe/.test(value)) return "a11y";
  if (/e2e|playwright|cypress/.test(value)) return "e2e";
  if (/integration/.test(value)) return "integration";
  if (/coverage|cov:/.test(value)) return "coverage";
  if (/security|audit|sast/.test(value)) return "security";
  if (/build|next build/.test(value)) return "build";
  if (/harness/.test(value)) return "harness";
  if (/test|vitest|jest|node --test/.test(value)) return "unit";
  return "other";
}

function maxRisk(values) {
  return values.reduce((best, value) => LEVEL[value] > LEVEL[best] ? value : best, "docs");
}

function validationDefinitions(config, risk) {
  const rich = config.quality?.validations ?? [];
  if (rich.length) return rich.map((entry) => ({ ...entry, category: categoryFor(entry.command, entry.category) }));
  return (config.quality?.commands?.[risk] ?? []).map((command, index) => {
    const category = categoryFor(command);
    return { id: `${category}-${index + 1}-${sha256(command).slice(0, 8)}`, category, command };
  });
}

function selection(validation, surfaces, risk, acceptance) {
  const category = validation.category;
  const auth = surfaces.includes("authentication-authorization") || surfaces.includes("security");
  const contract = surfaces.includes("contract-api") || surfaces.includes("shared-behavior");
  const styleOnly = surfaces.every((surface) => surface === "ui-style");
  const acceptanceText = acceptance.join(" ").toLowerCase();
  const required = new Set(["lint", "typecheck", "unit", "harness"]);
  if (["high", "critical", "l5"].includes(risk) || contract) required.add("integration");
  if (auth || risk === "l5") required.add("security");
  if ((auth || contract || /e2e|end.to.end/.test(acceptanceText)) && !styleOnly) required.add("e2e");
  if (/visual/.test(acceptanceText)) required.add("visual");
  if (/accessib|a11y/.test(acceptanceText)) required.add("a11y");
  if (["high", "critical", "l5"].includes(risk)) required.add("build");
  if (required.has(category)) return { bucket: "required", reason: `categoría ${category} requerida por riesgo/superficie`, trigger: auth ? "auth-security" : contract ? "contract-shared" : `risk:${risk}` };
  if (styleOnly && category === "e2e") return { bucket: "prohibited_unless_justified", reason: "cambio de estilo localizado no justifica regresión E2E general", trigger: "ui-style-only" };
  if (["e2e", "visual", "a11y", "coverage", "build", "integration", "security"].includes(category)) {
    return { bucket: "recommended", reason: `validación disponible pero no obligatoria para ${surfaces.join(",")}`, trigger: "available-nonrequired" };
  }
  return { bucket: "prohibited_unless_justified", reason: "sin relación determinista con el diff o aceptación", trigger: "no-impact-link" };
}

function dependenciesFor(validation, selected) {
  if (Array.isArray(validation.depends_on)) return [...new Set(validation.depends_on)].sort();
  if (["e2e", "visual", "a11y"].includes(validation.category)) {
    const build = selected.find((entry) => entry.category === "build" && entry.scope === validation.scope);
    return build ? [build.id] : [];
  }
  return [];
}

export function validationEvidenceIdentity(context, validation) {
  const body = {
    logical_candidate: context.work_item_id,
    candidate_surface_sha256: validation.surface_fingerprint,
    command: validation.command,
    scope: validation.scope,
    configuration_sha256: validation.config_fingerprint,
    environment: context.environment,
    fixture: validation.fixture ?? context.fixture,
  };
  return { body, sha256: sha256(body) };
}

async function validationBudget(root, risk) {
  const samples = (await readTelemetry(root)).filter((event) => event.operation_type === "validation" && event.risk === risk && Number.isFinite(event.duration_ms));
  const totals = new Map();
  for (const event of samples) totals.set(`${event.work_item_id}:${event.run_id}`, (totals.get(`${event.work_item_id}:${event.run_id}`) ?? 0) + event.duration_ms);
  const values = [...totals.values()].sort((a, b) => a - b);
  if (values.length >= 5) {
    return { expected_ms: Math.ceil(values[Math.floor(values.length / 2)] * 1.5), source: "historical-p50-x1.5", sample_size: values.length, hard_timeout: false };
  }
  return { expected_ms: DEFAULT_BUDGET_MS[risk], source: "conservative-default-insufficient-history", sample_size: values.length, hard_timeout: false };
}

export async function buildQualityPlan({ project = ".", id, base, head = "HEAD", behavior = id, environment = "unspecified", fixture = "default" }) {
  const root = await resolveProject(project);
  const { item } = await getWorkItem(root, id);
  if (!base) throw new Error("quality:plan requiere --base");
  const changes = changedPaths(root, base, head);
  if (!changes.length) throw new Error(`No hay diff entre ${base} y ${head}`);
  const classified = changes.map((change) => ({ ...change, ...pathRisk(change), surfaces: surfacesFor(change.path), package: affectedPackage(change.path) }));
  const derivedRisk = maxRisk(classified.map((change) => change.level));
  const effectiveRisk = maxRisk([derivedRisk, item.risk]);
  const config = await readHarnessConfig(root);
  const validationSurface = [...new Set(classified.flatMap((change) => change.surfaces))].sort();
  const affectedPackages = [...new Set(classified.map((change) => change.package))].sort();
  const definitions = validationDefinitions(config, effectiveRisk);
  const candidateHead = candidate(root, head);
  const selected = definitions.map((definition) => {
    const scope = definition.scope ?? affectedPackages.join(",");
    const choice = selection(definition, validationSurface, effectiveRisk, item.acceptance);
    const relevant = classified.filter((change) => scope === "." || scope.split(",").some((prefix) => prefix === "." || change.path.startsWith(`${prefix}/`)));
    const files = relevant.length ? relevant : classified;
    const fingerprint = files.map((change) => ({ path: change.path, status: change.status,
      blob: change.status.startsWith("D") ? "deleted" : git(root, ["rev-parse", `${candidateHead.commit_sha}:${change.path}`], { optional: true }) ?? "missing" }));
    return {
      id: definition.id,
      category: definition.category,
      scope,
      command: definition.command,
      reason: choice.reason,
      trigger: choice.trigger,
      estimated_cost_class: definition.estimated_cost_class ?? COST[definition.category] ?? "medium",
      resources: [...new Set(definition.resources ?? [])].sort(),
      service: definition.service ?? null,
      fixture: definition.fixture ?? fixture,
      selection_bucket: choice.bucket,
      surface_fingerprint: sha256(fingerprint),
      config_fingerprint: sha256(definition),
    };
  });
  for (const validation of selected) validation.depends_on = dependenciesFor(validation, selected);
  const identityContext = { work_item_id: id, environment, fixture };
  for (const validation of selected) {
    const identity = validationEvidenceIdentity(identityContext, validation);
    validation.evidence_identity = identity.sha256;
    const evidencePath = join(harnessPaths(root).validationEvidence, `${identity.sha256}.json`);
    const evidence = (await exists(evidencePath)) ? await readJson(evidencePath) : null;
    validation.reuse_candidate = evidence?.identity_sha256 === identity.sha256 && evidence?.exit_code === 0;
  }
  const buckets = { required: [], recommended: [], prohibited_unless_justified: [] };
  for (const validation of selected) buckets[validation.selection_bucket].push(validation);
  for (const value of Object.values(buckets)) value.sort((a, b) => a.id.localeCompare(b.id));
  const generatedAt = git(root, ["show", "-s", "--format=%cI", candidateHead.commit_sha]);
  const body = {
    schema_version: "2.0.0", work_item_id: id, behavior, environment, fixture,
    validation_scope: "candidate-diff-and-direct-acceptance-only", acceptance: item.acceptance,
    global_health: { command: "project-harness validate", candidate_effect: "none" },
    base_sha: candidate(root, base).commit_sha, head: candidateHead, risk: effectiveRisk,
    declared_risk: item.risk, derived_risk: derivedRisk, effective_risk: effectiveRisk,
    changed_files: classified.map(({ status, path }) => ({ status, path })),
    affected_packages: affectedPackages, validation_surface: validationSurface, impact_map: classified,
    ...buckets,
    revalidation: {
      previously_failed: [...new Set((await readTelemetry(root, id)).filter((event) => event.operation_type === "validation" && event.exit_code !== 0).map((event) => event.validation_id))].sort(),
      reusable_evidence: selected.filter((entry) => entry.reuse_candidate).map((entry) => entry.id).sort(),
      must_execute: buckets.required.filter((entry) => !entry.reuse_candidate).map((entry) => entry.id).sort(),
    },
    validation_budget: await validationBudget(root, effectiveRisk),
    commands: buckets.required.map((entry) => entry.command),
    status: buckets.required.length || effectiveRisk === "docs" ? "READY" : "CONFIGURATION_REQUIRED",
    generated_at: generatedAt,
  };
  const plan = { ...body, plan_sha256: sha256(body) };
  const path = join(harnessPaths(root).runtime, "quality", "plans", `${id}.json`);
  await mkdir(join(harnessPaths(root).runtime, "quality", "plans"), { recursive: true });
  await writeJsonAtomic(path, plan);
  return { path, plan };
}
