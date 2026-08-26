import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { changedPaths, candidate } from "./git.mjs";
import { sha256, writeJsonAtomic } from "./json.mjs";
import { harnessPaths, resolveProject } from "./paths.mjs";
import { getWorkItem } from "./work-items.mjs";
import { readHarnessConfig } from "./install.mjs";

const LEVEL = Object.freeze({ docs: 0, low: 1, medium: 2, high: 3, critical: 4, l5: 5 });

function pathRisk(change) {
  const path = change.path.toLowerCase();
  if (change.status === "D" && /(test|spec)/.test(path)) return { level: "critical", reason: "test eliminado" };
  if (/^(migrations?|database|infra|deploy|\.github\/workflows|harness|\.harness)\//.test(path)) return { level: "critical", reason: "datos, infraestructura o gobierno" };
  if (/(auth|permission|security|secret|payment|billing|tenant)/.test(path)) return { level: "high", reason: "seguridad, autorización o dinero" };
  if (/\.(md|mdx|txt)$/.test(path) || /^docs\//.test(path)) return { level: "docs", reason: "documentación" };
  if (/(api|schema|contract|integration)/.test(path)) return { level: "high", reason: "contrato o integración" };
  if (/(test|spec)/.test(path)) return { level: "medium", reason: "prueba" };
  return { level: "medium", reason: "código o ruta sin regla más específica" };
}

function maxRisk(values) {
  return values.reduce((best, value) => LEVEL[value] > LEVEL[best] ? value : best, "docs");
}

export async function buildQualityPlan({ project = ".", id, base, head = "HEAD", behavior = id, environment = "unspecified" }) {
  const root = await resolveProject(project);
  const { item } = await getWorkItem(root, id);
  if (!base) throw new Error("quality:plan requiere --base");
  const changes = changedPaths(root, base, head);
  if (!changes.length) throw new Error(`No hay diff entre ${base} y ${head}`);
  const classified = changes.map((change) => ({ ...change, ...pathRisk(change) }));
  const derivedRisk = maxRisk(classified.map((change) => change.level));
  const effectiveRisk = maxRisk([derivedRisk, item.risk]);
  const config = await readHarnessConfig(root);
  const commands = config.quality?.commands?.[effectiveRisk] ?? [];
  const body = {
    schema_version: "1.1.0",
    work_item_id: id,
    behavior,
    environment,
    validation_scope: "candidate-diff-and-direct-acceptance-only",
    acceptance: item.acceptance,
    global_health: { command: "project-harness validate", candidate_effect: "none" },
    base_sha: candidate(root, base).commit_sha,
    head: candidate(root, head),
    changes: classified,
    declared_risk: item.risk,
    derived_risk: derivedRisk,
    effective_risk: effectiveRisk,
    commands,
    status: commands.length || effectiveRisk === "docs" ? "READY" : "CONFIGURATION_REQUIRED",
    generated_at: new Date().toISOString(),
  };
  const plan = { ...body, plan_sha256: sha256(body) };
  const path = join(harnessPaths(root).runtime, "quality", "plans", `${id}.json`);
  await mkdir(join(harnessPaths(root).runtime, "quality", "plans"), { recursive: true });
  await writeJsonAtomic(path, plan);
  return { path, plan };
}
