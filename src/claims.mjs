import { mkdir, readdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { assertString, readJson, writeJsonAtomic } from "./json.mjs";
import { exists, harnessPaths, resolveProject } from "./paths.mjs";
import { withLock } from "./lock.mjs";
import { getWorkItem, updateWorkItem } from "./work-items.mjs";

function hasMagic(path) {
  return /[*?[]/.test(path);
}

function staticPrefix(path) {
  const index = path.search(/[*?[]/);
  return (index === -1 ? path : path.slice(0, index)).replace(/\/+$/, "");
}

export function pathsOverlap(left, right) {
  const a = staticPrefix(left);
  const b = staticPrefix(right);
  if (!a || !b) return true;
  if (a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)) return true;
  if (!hasMagic(left) && !hasMagic(right)) return false;
  return false;
}

function writeSetsOverlap(left, right) {
  return left.some((a) => right.some((b) => pathsOverlap(a, b)));
}

async function activeClaims(paths, at = Date.now()) {
  if (!(await exists(paths.claims))) return [];
  await mkdir(paths.recovery, { recursive: true });
  const claims = [];
  for (const name of (await readdir(paths.claims)).filter((entry) => entry.endsWith(".json"))) {
    const path = join(paths.claims, name);
    const claim = await readJson(path);
    if (Date.parse(claim.expires_at) <= at) {
      await rename(path, join(paths.recovery, `${Date.now()}-${name}`));
    } else {
      claims.push(claim);
    }
  }
  return claims;
}

function allowedRole(status, role) {
  if (status === "READY") return role === "developer" || role === "planner" || role.endsWith("maintainer");
  if (status === "IN_PROGRESS") return role === "developer" || role === "planner" || role.endsWith("maintainer");
  if (status === "AWAITING_AUDIT") return role === "auditor";
  if (status === "AWAITING_ORCHESTRATOR") return role === "orchestrator";
  if (status === "BLOCKED") return role === "debugger" || role === "orchestrator";
  return false;
}

export async function claimWorkItem({ project = ".", id, owner, role, ttlSeconds = 900 }) {
  assertString(owner, "owner");
  assertString(role, "role");
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 30 || ttlSeconds > 86400) throw new Error("ttl debe estar entre 30 y 86400 segundos");
  const root = await resolveProject(project);
  const paths = harnessPaths(root);
  return withLock(paths.locks, "control", async () => {
    const { item } = await getWorkItem(root, id);
    if (item.status === "DONE") throw new Error(`${id} no puede reclamarse desde DONE`);
    if (!allowedRole(item.status, role)) throw new Error(`Rol ${role} no puede reclamar ${id} desde ${item.status}`);
    const active = await activeClaims(paths);
    const conflict = active.find((claim) => claim.work_item_id === id || writeSetsOverlap(item.write_set, claim.write_set));
    if (conflict) throw new Error(`Conflicto con claim activo de ${conflict.work_item_id} por ${conflict.owner}`);
    const acquired = new Date();
    const claim = {
      schema_version: "1.0.0",
      claim_id: randomUUID(),
      work_item_id: id,
      owner,
      role,
      write_set: item.write_set,
      acquired_at: acquired.toISOString(),
      heartbeat_at: acquired.toISOString(),
      expires_at: new Date(acquired.getTime() + ttlSeconds * 1000).toISOString(),
      generation: 1,
    };
    await mkdir(paths.claims, { recursive: true });
    await writeJsonAtomic(join(paths.claims, `${id}.json`), claim);
    if (new Set(["READY", "BLOCKED"]).has(item.status)) await updateWorkItem(root, id, { status: "IN_PROGRESS" });
    return claim;
  });
}

async function mutateOwnedClaim({ project, id, claimId, owner }, operation) {
  const root = await resolveProject(project);
  const paths = harnessPaths(root);
  return withLock(paths.locks, "control", async () => {
    const claimPath = join(paths.claims, `${id}.json`);
    if (!(await exists(claimPath))) throw new Error(`No hay claim activo para ${id}`);
    const claim = await readJson(claimPath);
    if (claim.claim_id !== claimId || claim.owner !== owner) throw new Error("El claim no pertenece al solicitante");
    if (Date.parse(claim.expires_at) <= Date.now()) throw new Error("El claim expiro y requiere recovery");
    return operation({ root, paths, claimPath, claim });
  });
}

export async function heartbeatClaim({ project = ".", id, claimId, owner, ttlSeconds = 900 }) {
  return mutateOwnedClaim({ project, id, claimId, owner }, async ({ claimPath, claim }) => {
    const at = new Date();
    const next = { ...claim, heartbeat_at: at.toISOString(), expires_at: new Date(at.getTime() + ttlSeconds * 1000).toISOString(), generation: claim.generation + 1 };
    await writeJsonAtomic(claimPath, next);
    return next;
  });
}

export async function releaseClaim({ project = ".", id, claimId, owner }) {
  return mutateOwnedClaim({ project, id, claimId, owner }, async ({ paths, claimPath, claim }) => {
    await mkdir(paths.recovery, { recursive: true });
    const releasedPath = join(paths.recovery, `${Date.now()}-${id}-released.json`);
    await rename(claimPath, releasedPath);
    const { item } = await getWorkItem(paths.root, id);
    if (item.status === "IN_PROGRESS") await updateWorkItem(paths.root, id, { status: "READY" });
    return { ...claim, released_at: new Date().toISOString(), released_path: releasedPath };
  });
}

export async function listClaims(project = ".") {
  const root = await resolveProject(project);
  return withLock(harnessPaths(root).locks, "control", () => activeClaims(harnessPaths(root)));
}
