import { mkdir, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { assertString, readJson, sha256, writeJsonAtomic } from "./json.mjs";
import { candidate } from "./git.mjs";
import { exists, harnessPaths, resolveProject, safeRelativePath, underRoot } from "./paths.mjs";
import { getWorkItem, updateWorkItem } from "./work-items.mjs";
import { withLock } from "./lock.mjs";

const FINDING_ID = /^[A-Z0-9][A-Z0-9._-]{2,79}$/;
const CLASSIFICATIONS = new Set(["DIRECT-CANDIDATE", "RELATED-FOLLOW-UP", "UNRELATED-EVIDENCE"]);

function unique(values) {
  return [...new Set(values)].sort();
}

function relationKey(relation) {
  return `${relation.type}:${relation.direction}:${relation.work_item_id}:${relation.finding_id}`;
}

function addRelation(item, relation) {
  const relations = item.relations ?? [];
  if (relations.some((entry) => relationKey(entry) === relationKey(relation))) return relations;
  return [...relations, relation].sort((left, right) => relationKey(left).localeCompare(relationKey(right)));
}

function validateClassification({ classification, targetId, causality, paths, evidence }) {
  if (!CLASSIFICATIONS.has(classification)) throw new Error(`Clasificacion desconocida: ${classification}`);
  if (!evidence.length) throw new Error(`${classification} requiere evidencia minima`);
  if (classification === "RELATED-FOLLOW-UP") {
    assertString(targetId, "target-id", { pattern: FINDING_ID });
    assertString(causality, "causality", { min: 12 });
    if (!paths.length) throw new Error("RELATED-FOLLOW-UP requiere rutas afectadas");
  } else if (targetId) {
    throw new Error(`${classification} no admite target-id`);
  }
  if (classification === "DIRECT-CANDIDATE") {
    assertString(causality, "causality", { min: 12 });
    if (!paths.length) throw new Error("DIRECT-CANDIDATE requiere rutas afectadas");
  }
}

export async function createFinding({
  project = ".",
  id,
  findingId,
  classification,
  summary,
  causality = "",
  paths = [],
  evidence = [],
  targetId = null,
}) {
  assertString(id, "id", { pattern: FINDING_ID });
  assertString(findingId, "finding-id", { pattern: FINDING_ID });
  assertString(summary, "summary", { min: 12 });
  const normalizedPaths = unique(paths.map((path) => safeRelativePath(path, "path")));
  const normalizedEvidence = unique(evidence.map((path) => safeRelativePath(path, "evidence")));
  validateClassification({ classification, targetId, causality, paths: normalizedPaths, evidence: normalizedEvidence });

  const root = await resolveProject(project);
  const harness = harnessPaths(root);
  return withLock(harness.locks, "control", async () => {
    const { item: source } = await getWorkItem(root, id);
    const claimPath = join(harness.claims, `${id}.json`);
    const claim = (await exists(claimPath)) ? await readJson(claimPath) : null;
    const actorRole = claim?.role ?? null;
    if (actorRole === "security-adversary" && classification === "DIRECT-CANDIDATE") {
      throw new Error("security-adversary no certifica ni bloquea el candidato; use RELATED-FOLLOW-UP o UNRELATED-EVIDENCE");
    }
    let target = null;
    if (classification === "RELATED-FOLLOW-UP") {
      if (targetId === id) throw new Error("RELATED-FOLLOW-UP requiere una unit destino diferente");
      target = (await getWorkItem(root, targetId)).item;
      if (target.status === "DONE") throw new Error(`La unit destino ${target.id} ya esta DONE y no puede asumir deuda nueva`);
      if (actorRole === "security-adversary" && target.risk !== "l5") {
        throw new Error("security-adversary sólo puede crear o enlazar follow-ups L5");
      }
    }

    const directory = join(harness.findings, id);
    const findingPath = join(directory, `${findingId}.json`);
    if (await exists(findingPath)) throw new Error(`Finding ya existe: ${findingId}`);
    const evidenceEntries = [];
    for (const path of normalizedEvidence) {
      const absolute = underRoot(root, path);
      if (!(await exists(absolute))) throw new Error(`No existe evidencia: ${path}`);
      evidenceEntries.push({ path, sha256: sha256(await readFile(absolute)) });
    }
    const body = {
      schema_version: "1.2.0",
      finding_id: findingId,
      source_work_item_id: id,
      classification,
      summary,
      causality,
      paths: normalizedPaths,
      evidence: evidenceEntries,
      target_work_item_id: targetId,
      candidate: candidate(root),
      candidate_effect: classification === "DIRECT-CANDIDATE" ? "local" : "none",
      actor_role: actorRole,
      created_at: new Date().toISOString(),
    };
    const finding = { body, body_sha256: sha256(body) };
    await mkdir(directory, { recursive: true });
    await writeJsonAtomic(findingPath, finding);

    if (target) {
      await updateWorkItem(root, id, {
        relations: addRelation(source, {
          type: "RELATED-FOLLOW-UP", direction: "outbound", work_item_id: target.id, finding_id: findingId,
        }),
      });
      await updateWorkItem(root, target.id, {
        relations: addRelation(target, {
          type: "RELATED-FOLLOW-UP", direction: "inbound", work_item_id: source.id, finding_id: findingId,
        }),
      });
    }
    return { path: safeRelativePath(findingPath.slice(root.length + 1)), finding };
  });
}

export async function listFindings(project = ".", id) {
  const root = await resolveProject(project);
  const directory = join(harnessPaths(root).findings, id);
  if (!(await exists(directory))) return [];
  const names = (await readdir(directory)).filter((name) => name.endsWith(".json")).sort();
  const findings = [];
  for (const name of names) {
    const path = join(directory, name);
    findings.push({ path: safeRelativePath(path.slice(root.length + 1)), finding: await readJson(path) });
  }
  return findings;
}

export async function verifyFindings(project = ".", id) {
  const root = await resolveProject(project);
  const entries = await listFindings(root, id);
  const errors = [];
  const { item: source } = await getWorkItem(root, id);
  for (const entry of entries) {
    const { body, body_sha256: bodyHash } = entry.finding;
    if (bodyHash !== sha256(body)) errors.push(`${body.finding_id}: body_sha256 no coincide`);
    if (body.source_work_item_id !== id) errors.push(`${body.finding_id}: source_work_item_id no coincide`);
    if (!CLASSIFICATIONS.has(body.classification)) errors.push(`${body.finding_id}: clasificacion desconocida`);
    for (const evidence of body.evidence ?? []) {
      const absolute = underRoot(root, evidence.path);
      if (!(await exists(absolute)) || sha256(await readFile(absolute)) !== evidence.sha256) {
        errors.push(`${body.finding_id}: evidencia ausente o modificada ${evidence.path}`);
      }
    }
    if (body.classification === "RELATED-FOLLOW-UP") {
      if (!body.target_work_item_id) {
        errors.push(`${body.finding_id}: deuda relacionada sin unit responsable`);
        continue;
      }
      let target;
      try { target = (await getWorkItem(root, body.target_work_item_id)).item; }
      catch { errors.push(`${body.finding_id}: unit destino inexistente ${body.target_work_item_id}`); continue; }
      const outbound = (source.relations ?? []).some((relation) => relation.type === "RELATED-FOLLOW-UP"
        && relation.direction === "outbound" && relation.work_item_id === target.id && relation.finding_id === body.finding_id);
      const inbound = (target.relations ?? []).some((relation) => relation.type === "RELATED-FOLLOW-UP"
        && relation.direction === "inbound" && relation.work_item_id === source.id && relation.finding_id === body.finding_id);
      if (!outbound || !inbound) errors.push(`${body.finding_id}: relacion bidireccional incompleta con ${target.id}`);
    }
  }
  return { ok: errors.length === 0, errors, findings: entries };
}

export const findingConstants = Object.freeze({ classifications: [...CLASSIFICATIONS] });
