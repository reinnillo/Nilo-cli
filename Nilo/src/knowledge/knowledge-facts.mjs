import { mkdir, readFile, realpath, rmdir, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { discoverKnowledge } from "#knowledge/knowledge";
import { canonicalJson, readJson, sha256 } from "#core/json";
import { exists, writeManagedJson } from "#core/paths";

const KEY = /^[a-z][a-z0-9._-]{1,127}$/;
const STATES = new Set(["ACTIVE", "STALE", "SUPERSEDED"]);

async function location(project, scope) {
  if (!["PROJECT", "ECOSYSTEM"].includes(scope)) throw new Error("scope inválido");
  const discovery = await discoverKnowledge(project);
  if (scope === "ECOSYSTEM" && discovery.config.mode !== "ecosystem") throw new Error("ECOSYSTEM requiere ecosystem");
  const root = scope === "PROJECT" ? discovery.project : discovery.authority;
  return { root, path: join(root, ".Nilo", "knowledge", "facts.json") };
}

async function load(path) {
  const value = await exists(path) ? await readJson(path) : { schema_version: "2.1.0", generation: 0, facts: [] };
  if (value.schema_version !== "2.1.0" || !Array.isArray(value.facts) || !Number.isInteger(value.generation)) throw new Error("facts registry inválido");
  const current = new Set(); const ids = new Set();
  for (const fact of value.facts) {
    if (!KEY.test(fact.key) || !STATES.has(fact.status) || ids.has(fact.id) || !Array.isArray(fact.evidence) || !Array.isArray(fact.depends_on)) throw new Error("fact inválido");
    ids.add(fact.id);
    if (fact.status === "ACTIVE") {
      if (current.has(fact.key)) throw new Error(`hechos ACTIVE contradictorios: ${fact.key}`);
      current.add(fact.key);
    }
  }
  return value;
}

async function evidenceDigest(root, evidence) {
  if (!evidence || typeof evidence.path !== "string" || isAbsolute(evidence.path) || evidence.path.includes("\\")) throw new Error("evidence.path debe ser relativa POSIX");
  const lexical = resolve(root, evidence.path);
  const child = relative(root, lexical);
  if (!child || child.startsWith("..") || isAbsolute(child)) throw new Error("evidence fuera del proyecto");
  const actualRoot = await realpath(root); const actual = await realpath(lexical);
  const resolvedChild = relative(actualRoot, actual);
  if (resolvedChild.startsWith("..") || isAbsolute(resolvedChild)) throw new Error("evidence enlace fuera del proyecto");
  const info = await stat(actual);
  if (!info.isFile() || info.size > 4 * 1024 * 1024) throw new Error("evidence archivo demasiado grande o inválido");
  return sha256(await readFile(actual));
}

async function invalidate(root, registry) {
  const changed = [];
  for (const fact of registry.facts.filter((entry) => entry.status === "ACTIVE")) {
    for (const source of fact.evidence) {
      const digest = await evidenceDigest(root, source).catch(() => null);
      if (digest !== source.sha256) {
        fact.status = "STALE"; fact.stale_reason = "evidence-changed-or-missing"; changed.push(fact.id); break;
      }
    }
  }
  let again = true;
  while (again) {
    again = false;
    for (const fact of registry.facts.filter((entry) => entry.status === "ACTIVE")) {
      if (fact.depends_on.some((id) => !registry.facts.some((entry) => entry.id === id && entry.status === "ACTIVE"))) {
        fact.status = "STALE"; fact.stale_reason = "dependency-invalidated"; changed.push(fact.id); again = true;
      }
    }
  }
  return changed;
}

async function transaction(project, scope, callback) {
  const target = await location(project, scope);
  await mkdir(dirname(target.path), { recursive: true });
  const lock = `${target.path}.lock`;
  try { await mkdir(lock); } catch (error) {
    if (error.code === "EEXIST") throw new Error("facts registry ocupado; revisar lock antes de reintentar");
    throw error;
  }
  try {
    const registry = await load(target.path);
    const before = canonicalJson(registry);
    const result = await callback(registry, target.root);
    if (canonicalJson(registry) !== before) {
      registry.generation += 1; registry.updated_at = new Date().toISOString();
      // One atomic file contains both the new fact, supersession and all dependent invalidations.
      await writeManagedJson(target.path, registry);
    }
    return { ...result, generation: registry.generation, path: target.path };
  } finally { await rmdir(lock); }
}

export async function publishKnowledgeFact({ project = ".", key, value, scope = "PROJECT", evidence = [], dependsOn = [], supersedes = null,
  verifiedBy, apply = false } = {}) {
  if (!apply) throw new Error("fact publish requiere --apply bajo política aprobada");
  if (!KEY.test(key ?? "")) throw new Error("fact key inválida");
  if (typeof verifiedBy !== "string" || !verifiedBy.trim()) throw new Error("verifiedBy requerido (atribución, no autenticación)");
  const serialized = JSON.stringify(value);
  if (serialized === undefined || Buffer.byteLength(serialized) > 8192) throw new Error("fact value inválido o demasiado grande");
  if (!Array.isArray(evidence) || !evidence.length || evidence.length > 32) throw new Error("fact requiere evidencia verificable acotada");
  if (!Array.isArray(dependsOn) || dependsOn.some((id) => typeof id !== "string") || dependsOn.length > 32) throw new Error("dependsOn inválido");
  return transaction(project, scope, async (registry, root) => {
    const checked = [];
    for (const source of evidence) {
      const digest = await evidenceDigest(root, source);
      if (source.sha256 !== digest) throw new Error("evidence hash no coincide");
      checked.push({ path: source.path, sha256: digest });
    }
    await invalidate(root, registry);
    const previous = registry.facts.filter((fact) => fact.key === key && fact.status !== "SUPERSEDED").at(-1);
    if (previous && supersedes !== previous.id) throw new Error("reemplazo requiere supersedes exacto");
    if (!previous && supersedes) throw new Error("supersedes inexistente");
    if (dependsOn.some((id) => !registry.facts.some((fact) => fact.id === id && fact.status === "ACTIVE") || id === previous?.id)) throw new Error("dependencia no ACTIVE o cíclica");
    const now = new Date().toISOString();
    const fact = { id: randomUUID(), key, value: JSON.parse(serialized), scope, revision: (previous?.revision ?? 0) + 1,
      status: "ACTIVE", supersedes: previous?.id ?? null, evidence: checked, depends_on: [...new Set(dependsOn)],
      verified_by: verifiedBy, verified_at: now };
    if (previous) { previous.status = "SUPERSEDED"; previous.superseded_by = fact.id; previous.superseded_at = now; }
    registry.facts.push(fact);
    const invalidated = await invalidate(root, registry);
    return { fact, invalidated };
  });
}

export async function reconcileKnowledgeFacts({ project = ".", scope = "PROJECT" } = {}) {
  return transaction(project, scope, async (registry, root) => ({ invalidated: await invalidate(root, registry) }));
}

export async function listKnowledgeFacts({ project = ".", scope = "PROJECT", status } = {}) {
  if (status && !STATES.has(status)) throw new Error("fact status inválido");
  const target = await location(project, scope);
  const registry = await load(target.path);
  // Recheck in memory for read-only consumers; stale facts never return as ACTIVE even before reconciliation.
  await invalidate(target.root, registry);
  return { scope, generation: registry.generation, facts: registry.facts.filter((fact) => !status || fact.status === status) };
}
