import { mkdir, readdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { assertString, readJson, writeJsonAtomic } from "./json.mjs";
import { exists, harnessPaths, resolveProject } from "./paths.mjs";
import { withLock } from "./lock.mjs";
import { getWorkItem, updateWorkItem } from "./work-items.mjs";
import { verifySecurityAuthorization, verifySecurityRetestPrerequisite } from "./security.mjs";
import { ROLE_IDS } from "./roles.mjs";

const KNOWN_ROLES = new Set(ROLE_IDS);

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
    const expiresAt = Date.parse(claim.expires_at);
    if (!Number.isFinite(expiresAt) || expiresAt <= at) {
      await rename(path, join(paths.recovery, `${Date.now()}-${name}`));
      const { item } = await getWorkItem(paths.root, claim.work_item_id);
      if (item.status === "IN_PROGRESS") {
        await updateWorkItem(paths.root, claim.work_item_id, { status: claim.previous_status ?? "READY" });
      }
    } else {
      claims.push(claim);
    }
  }
  return claims;
}

export function roleAllowedForPhase(item, role) {
  const status = item.status;
  if (status === "READY" || status === "IN_PROGRESS") {
    if (item.assigned_role) return role === item.assigned_role;
    if (role === "security-adversary") return item.risk === "l5" && item.security?.phase === "discovery";
    return role === "developer" || role === "product-designer" || role === "architect" || role === "planner" || role === "skill-curator";
  }
  if (status === "AWAITING_AUDIT") return role === "auditor";
  if (status === "AWAITING_SECURITY_RETEST") return role === "security-adversary";
  if (status === "AWAITING_ORCHESTRATOR") return role === "orchestrator";
  if (status === "BLOCKED") return role === "debugger" || role === "orchestrator";
  return false;
}

export function debuggerEscalationEnabled(history) {
  const events = history?.events ?? [];
  const last = events.at(-1);
  const thirdFailure = events.at(-2);
  return (history?.counters?.cycles ?? 0) === 3
    && (history?.counters?.escalations ?? 0) === 0
    && thirdFailure?.role === "auditor"
    && thirdFailure?.outcome === "FAIL"
    && thirdFailure?.cycle === 3
    && thirdFailure?.to === "AWAITING_ORCHESTRATOR"
    && last?.role === "orchestrator"
    && last?.outcome === "BLOCKED"
    && last?.from === "AWAITING_ORCHESTRATOR"
    && last?.to === "BLOCKED";
}

async function historyFor(root, id) {
  const path = join(harnessPaths(root).history, `${id}.json`);
  return (await exists(path)) ? readJson(path) : null;
}

export async function claimWorkItem({ project = ".", id, owner, role, ttlSeconds = 900, securityAuthorization = null }) {
  assertString(owner, "owner");
  assertString(role, "role");
  if (!KNOWN_ROLES.has(role)) throw new Error(`Rol desconocido: ${role}`);
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 30 || ttlSeconds > 86400) throw new Error("ttl debe estar entre 30 y 86400 segundos");
  const root = await resolveProject(project);
  const paths = harnessPaths(root);
  return withLock(paths.locks, "control", async () => {
    const active = await activeClaims(paths);
    const { item } = await getWorkItem(root, id);
    if (item.status === "DONE") throw new Error(`${id} no puede reclamarse desde DONE`);
    if (new Set(["READY", "IN_PROGRESS"]).has(item.status) && item.assigned_role && item.assigned_role !== role) {
      throw new Error(`${id} requiere rol ${item.assigned_role}; recibió ${role}`);
    }
    for (const dependency of item.depends_on ?? []) {
      const prerequisite = (await getWorkItem(root, dependency)).item;
      if (prerequisite.status !== "DONE") throw new Error(`${id} depende de ${dependency} en estado ${prerequisite.status}`);
    }
    if (!roleAllowedForPhase(item, role)) throw new Error(`Rol ${role} no puede reclamar ${id} desde ${item.status}`);
    if (role === "debugger" && !debuggerEscalationEnabled(await historyFor(root, id))) {
      throw new Error(`${id} no habilita debugger: requiere 3 FAIL de auditor y decisión BLOCKED del orchestrator`);
    }
    let security = null;
    if (role === "security-adversary") {
      if (item.security.phase === "discovery" && item.write_set.length) {
        throw new Error("security-adversary discovery no admite write_set de producto; opera read-only");
      }
      if (item.status === "AWAITING_SECURITY_RETEST") {
        const prerequisite = await verifySecurityRetestPrerequisite(root, id);
        if (!prerequisite.ok) throw new Error(prerequisite.errors.join("; "));
      }
      if (item.security.mode === "active") {
        if (!securityAuthorization) throw new Error("Prueba activa L5 requiere --security-authorization");
        const authorization = await verifySecurityAuthorization(root, securityAuthorization, { id });
        if (!authorization.ok) throw new Error(`Autorizacion L5 invalida: ${authorization.errors.join("; ")}`);
        security = { mode: "active", safe_test: item.security.safe_test, authorization: { path: authorization.path, sha256: authorization.sha256 } };
      } else {
        security = { mode: "passive", safe_test: item.security.safe_test, authorization: null };
      }
    }
    const effectiveWriteSet = role === "security-adversary" || role === "skill-curator" ? [] : item.write_set;
    const conflict = active.find((claim) => claim.work_item_id === id || writeSetsOverlap(effectiveWriteSet, claim.write_set));
    if (conflict) throw new Error(`Conflicto con claim activo de ${conflict.work_item_id} por ${conflict.owner}`);
    const acquired = new Date();
    const claim = {
      schema_version: "1.2.0",
      claim_id: randomUUID(),
      work_item_id: id,
      owner,
      role,
      security,
      previous_status: item.status,
      write_set: effectiveWriteSet,
      acquired_at: acquired.toISOString(),
      heartbeat_at: acquired.toISOString(),
      expires_at: new Date(acquired.getTime() + ttlSeconds * 1000).toISOString(),
      generation: 1,
    };
    await mkdir(paths.claims, { recursive: true });
    await writeJsonAtomic(join(paths.claims, `${id}.json`), claim);
    if (new Set(["READY", "BLOCKED", "AWAITING_SECURITY_RETEST"]).has(item.status)) await updateWorkItem(root, id, { status: "IN_PROGRESS" });
    return claim;
  });
}

function assertClaimGeneration(claim, generation) {
  if (generation === undefined || generation === null) throw new Error("CLAIM-GENERATION-REQUIRED");
  if (!Number.isInteger(generation) || generation < 1) throw new Error("CLAIM-GENERATION-INVALID");
  if (claim.generation !== generation) throw new Error("CLAIM-GENERATION-STALE");
}

async function mutateOwnedClaim({ project, id, claimId, owner, role, generation }, operation) {
  const root = await resolveProject(project);
  const paths = harnessPaths(root);
  return withLock(paths.locks, "control", async () => {
    const claimPath = join(paths.claims, `${id}.json`);
    if (!(await exists(claimPath))) throw new Error(`No hay claim activo para ${id}`);
    const claim = await readJson(claimPath);
    if (claim.claim_id !== claimId || claim.owner !== owner) throw new Error("El claim no pertenece al solicitante");
    if (role !== undefined && claim.role !== role) throw new Error("CLAIM-ROLE-MISMATCH");
    const expiresAt = Date.parse(claim.expires_at);
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) throw new Error("El claim expiro y requiere recovery");
    assertClaimGeneration(claim, generation);
    return operation({ root, paths, claimPath, claim });
  });
}

export async function heartbeatClaim({ project = ".", id, claimId, owner, role, generation, ttlSeconds = 900 }) {
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 30 || ttlSeconds > 86400) throw new Error("ttl debe estar entre 30 y 86400 segundos");
  return mutateOwnedClaim({ project, id, claimId, owner, role, generation }, async ({ root, claimPath, claim }) => {
    const { item } = await getWorkItem(root, id);
    const phaseItem = { ...item, status: claim.previous_status };
    if (!roleAllowedForPhase(phaseItem, claim.role)) throw new Error("CLAIM-ROLE-INVALID");
    if (claim.role === "debugger" && !debuggerEscalationEnabled(await historyFor(root, id))) {
      throw new Error("CLAIM-DEBUGGER-NOT-ENABLED");
    }
    const at = new Date();
    const next = { ...claim, heartbeat_at: at.toISOString(), expires_at: new Date(at.getTime() + ttlSeconds * 1000).toISOString(), generation: claim.generation + 1 };
    await writeJsonAtomic(claimPath, next);
    return next;
  });
}

export async function releaseClaim({ project = ".", id, claimId, owner, role, generation }) {
  return mutateOwnedClaim({ project, id, claimId, owner, role, generation }, async ({ paths, claimPath, claim }) => {
    await mkdir(paths.recovery, { recursive: true });
    const releasedPath = join(paths.recovery, `${Date.now()}-${id}-released.json`);
    await rename(claimPath, releasedPath);
    const { item } = await getWorkItem(paths.root, id);
    if (item.status === "IN_PROGRESS") await updateWorkItem(paths.root, id, { status: claim.previous_status ?? "READY" });
    return { ...claim, released_at: new Date().toISOString(), released_path: releasedPath };
  });
}

export async function listClaims(project = ".") {
  const root = await resolveProject(project);
  return withLock(harnessPaths(root).locks, "control", () => activeClaims(harnessPaths(root)));
}

export async function requireExecutionClaim(project, id, { claimId, owner, role, generation } = {}) {
  const root = await resolveProject(project);
  const { item } = await getWorkItem(root, id);
  const claim = await readJson(join(harnessPaths(root).claims, `${item.id}.json`)).catch(() => null);
  if (!claim || !Number.isFinite(Date.parse(claim.expires_at)) || Date.parse(claim.expires_at) <= Date.now()) throw new Error("EXECUTION-CLAIM-REQUIRED");
  if (!claimId || !owner || claim.claim_id !== claimId || claim.owner !== owner || (role && claim.role !== role)) throw new Error("EXECUTION-CLAIM-IDENTITY-MISMATCH");
  try { assertClaimGeneration(claim, generation); } catch (error) { throw new Error(`EXECUTION-${error.message}`); }
  const phaseItem = item.status === "IN_PROGRESS" ? { ...item, status: claim.previous_status } : item;
  if (claim.work_item_id !== item.id || !roleAllowedForPhase(phaseItem, claim.role)) throw new Error("EXECUTION-CLAIM-ROLE-INVALID");
  if (claim.role === "debugger" && !debuggerEscalationEnabled(await historyFor(root, id))) throw new Error("EXECUTION-CLAIM-DEBUGGER-NOT-ENABLED");
  if (JSON.stringify(claim.write_set) !== JSON.stringify(item.write_set) && claim.write_set.length) throw new Error("EXECUTION-WRITE-SET-DRIFT");
  return { item, claim };
}
