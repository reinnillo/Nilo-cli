import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { candidate } from "./git.mjs";
import { assertString, readJson, sha256, writeJsonAtomic } from "./json.mjs";
import { exists, harnessPaths, resolveProject, safeRelativePath, underRoot } from "./paths.mjs";
import { readHistory, recordHistory } from "./history.mjs";
import { getWorkItem } from "./work-items.mjs";
import { generateCurrent } from "./handoff.mjs";

export async function createAuditReceipt({ project = ".", id, auditorAgent, verdict, runId, qualityPlan, evidence = [], head = "HEAD", reason = "" }) {
  assertString(auditorAgent, "auditor-agent");
  assertString(runId, "run-id");
  if (!new Set(["PASS", "FAIL", "BLOCKED"]).has(verdict)) throw new Error("verdict debe ser PASS, FAIL o BLOCKED");
  const root = await resolveProject(project);
  const { item } = await getWorkItem(root, id);
  if (item.status !== "AWAITING_AUDIT") throw new Error(`${id} no espera auditoria`);
  const history = await readHistory(root, id);
  const developer = [...(history?.events ?? [])].reverse().find((event) => event.role === "developer" || event.role.endsWith("maintainer"));
  if (!developer) throw new Error("No existe ejecución candidata de developer/maintainer");
  if (developer.agent_id === auditorAgent) throw new Error("El auditor debe ser independiente del ejecutor");
  const planPath = safeRelativePath(qualityPlan, "quality-plan");
  const planAbsolute = underRoot(root, planPath);
  if (!(await exists(planAbsolute))) throw new Error(`No existe quality plan: ${planPath}`);
  const plan = await readJson(planAbsolute);
  if (plan.work_item_id !== id) throw new Error("El quality plan pertenece a otro work-item");
  const evidenceEntries = [];
  for (const path of evidence) {
    const safe = safeRelativePath(path, "evidence");
    const absolute = underRoot(root, safe);
    evidenceEntries.push({ path: safe, sha256: sha256(await readFile(absolute)) });
  }
  const body = {
    schema_version: "1.0.0",
    work_item_id: id,
    run_id: runId,
    candidate: candidate(root, head),
    developer: { agent_id: developer.agent_id, run_id: developer.run_id },
    auditor: { agent_id: auditorAgent },
    verdict,
    quality_plan: { path: planPath, sha256: sha256(await readFile(planAbsolute)) },
    evidence: evidenceEntries,
    reason,
    created_at: new Date().toISOString(),
  };
  const receipt = { body, body_sha256: sha256(body) };
  const directory = join(harnessPaths(root).runtime, "audits", id);
  await mkdir(directory, { recursive: true });
  const path = join(directory, `${runId}.json`);
  if (await exists(path)) throw new Error(`Audit receipt ya existe: ${path}`);
  await writeJsonAtomic(path, receipt);
  await recordHistory({ project: root, id, role: "auditor", outcome: verdict, runId, agentId: auditorAgent, reason, evidence: [planPath, ...evidence] });
  await generateCurrent(root);
  return { path, receipt };
}

export async function verifyAuditReceipt(project = ".", receiptPath, { id, head = "HEAD" } = {}) {
  const root = await resolveProject(project);
  const safe = safeRelativePath(receiptPath, "audit-receipt");
  const receipt = await readJson(underRoot(root, safe));
  const errors = [];
  if (receipt.body_sha256 !== sha256(receipt.body)) errors.push("body_sha256 no coincide");
  if (id && receipt.body.work_item_id !== id) errors.push("work_item_id no coincide");
  const actual = candidate(root, head);
  if (receipt.body.candidate.commit_sha !== actual.commit_sha || receipt.body.candidate.tree_sha !== actual.tree_sha) errors.push("candidato Git cambió después de la auditoría");
  const plan = underRoot(root, receipt.body.quality_plan.path);
  if (!(await exists(plan)) || sha256(await readFile(plan)) !== receipt.body.quality_plan.sha256) errors.push("quality plan ausente o modificado");
  for (const evidence of receipt.body.evidence) {
    const path = underRoot(root, evidence.path);
    if (!(await exists(path)) || sha256(await readFile(path)) !== evidence.sha256) errors.push(`evidencia ausente o modificada: ${evidence.path}`);
  }
  return { ok: errors.length === 0, errors, receipt, path: safe };
}
