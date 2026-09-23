import { mkdir, readdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { assertString, readJson, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { withLock } from "#core/lock";
import { getWorkItem, updateWorkItem } from "#work/work-items";
import { auditorCertificationWindow, infrastructureDebugCompleted, pendingCertification, readHistory } from "#work/history";
import { verifySecurityAuthorization, verifySecurityRetestPrerequisite } from "#governance/security";
import { unitStatusForRunState } from "#execution/code-run-status";
import { ROLE_IDS } from "#agents/roles";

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
    if (Date.parse(claim.expires_at) <= at) {
      await rename(path, join(paths.recovery, `${Date.now()}-${name}`));
      if (claim.work_item_id) {
        const { item } = await getWorkItem(paths.root, claim.work_item_id);
        if (item.status === "IN_PROGRESS") {
          await updateWorkItem(paths.root, claim.work_item_id, { status: claim.previous_status ?? "READY" });
        }
      }
    } else {
      claims.push(claim);
    }
  }
  return claims;
}

/**
 * Compatibilidad para runs creados antes de que code-run sincronizara el
 * work-item. Un run persistido en AUDITING es evidencia de que developer ya
 * entregó; no es una autorización genérica basada en required_roles.
 */
async function legacyAuditingRun(paths, item) {
  const run = await readJson(join(paths.codeRuns, `${item.id}.json`)).catch(() => null);
  if (run?.unit_id !== item.id || run?.state !== "AUDITING") return null;
  const developer = run.rounds?.at(-1)?.developer;
  if (typeof developer?.agent_id !== "string" || !developer.agent_id) return null;
  return { run, developer };
}

/**
 * El run manda sobre el estado de la unit mientras el ciclo esté abierto.
 *
 * Un run ESCALATED con la unit en READY no es una unit lista: es un ciclo que
 * agotó su presupuesto y sólo el debugger puede continuar, y reclamarla como
 * developer volvería a gastar rondas sobre el mismo fallo. La reconciliación se
 * hace aquí, y no sólo al escribir el run, porque un proyecto instalado con una
 * versión anterior ya tiene units paradas en esa contradicción y ningún rol
 * podría desbloquearlas sin editar el estado a mano.
 */
async function reconcileCodeRunStatus(root, paths, item) {
  const run = await readJson(join(paths.codeRuns, `${item.id}.json`)).catch(() => null);
  if (run?.unit_id !== item.id) return item;
  const status = unitStatusForRunState(run.state, item.status);
  if (!status || status === item.status) return item;
  await updateWorkItem(root, item.id, { status });
  return (await getWorkItem(root, item.id)).item;
}

async function reconcileLegacyAuditingRun(root, paths, item, role) {
  if (role !== "auditor" || !new Set(["READY", "IN_PROGRESS"]).has(item.status)) return item;
  if (!(await legacyAuditingRun(paths, item))) return item;
  await updateWorkItem(root, item.id, { status: "AWAITING_AUDIT" });
  return (await getWorkItem(root, item.id)).item;
}

async function allowedRole(root, item, role, owner) {
  const status = item.status;
  if (status === "READY" || status === "IN_PROGRESS") {
    if (role === "security-adversary") return item.risk === "l5" && item.security?.phase === "discovery";
    if (item.assigned_role) return role === item.assigned_role;
    return role === "developer" || role === "product-designer" || role === "architect" || role === "planner" || role === "skill-curator";
  }
  if (status === "AWAITING_AUDIT") {
    if (role !== "auditor") return false;
    const history = await readHistory(root, item.id);
    const producer = [...(history?.events ?? [])].reverse().find((event) =>
      event.role === "developer" || event.role === "product-designer");
    if (producer) return producer.agent_id !== owner;
    // El run es el respaldo verificable para instalaciones previas al evento
    // de historial que ahora registra recordDeveloperRound.
    const legacy = await legacyAuditingRun(harnessPaths(root), item);
    return Boolean(legacy && legacy.developer.agent_id !== owner);
  }
  if (status === "AWAITING_SECURITY_RETEST") return role === "security-adversary";
  if (status === "AWAITING_ORCHESTRATOR") {
    if (role === "orchestrator") return true;
    if (role !== "auditor") return false;
    if (await infrastructureDebugCompleted(root, item.id)) return true;
    // El auditor que dio el PASS vuelve a por su firma si su claim venció (#40).
    const pending = await pendingCertification(root, item.id);
    return pending.ok && pending.agent_id === owner;
  }
  if (status === "BLOCKED") return role === "debugger" || role === "orchestrator";
  return false;
}

/** Por qué un auditor no puede volver a firmar: el código dice qué condición falló. */
async function certificationRefusal(root, id, owner) {
  const pending = await pendingCertification(root, id);
  if (pending.ok) {
    return { code: "CERTIFICATION-OTHER-AUDITOR",
      detail: `la certificación pendiente es del auditor que dio el PASS (${pending.agent_id}); otro auditor no la hereda` };
  }
  return pending;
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
    const { item: current } = await getWorkItem(root, id);
    const reconciled = await reconcileCodeRunStatus(root, paths, current);
    const item = await reconcileLegacyAuditingRun(root, paths, reconciled, role);
    if (item.status === "DONE") throw new Error(`${id} no puede reclamarse desde DONE`);
    if (new Set(["READY", "IN_PROGRESS"]).has(item.status) && item.assigned_role && item.assigned_role !== role) {
      throw new Error(`${id} requiere rol ${item.assigned_role}; recibió ${role}`);
    }
    for (const dependency of item.depends_on ?? []) {
      const prerequisite = (await getWorkItem(root, dependency)).item;
      if (prerequisite.status !== "DONE") throw new Error(`${id} depende de ${dependency} en estado ${prerequisite.status}`);
    }
    if (!(await allowedRole(root, item, role, owner))) {
      const refusal = role === "auditor" && item.status === "AWAITING_ORCHESTRATOR" ? await certificationRefusal(root, id, owner) : null;
      throw new Error(`${refusal ? `${refusal.code}: ` : ""}Rol ${role} no puede reclamar ${id} desde ${item.status}${refusal ? `; ${refusal.detail}` : ""}`);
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
    // Sin el claim_id: es la credencial del titular y este mensaje lo lee quien choca con él.
    if (conflict) {
      throw new Error(`Conflicto con claim activo de ${conflict.work_item_id} por ${conflict.owner} (${conflict.role}); `
        + `su titular debe soltarlo antes: nilo release --id ${conflict.work_item_id ?? conflict.planning_context} --claim-id UUID --owner ${conflict.owner}`);
    }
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

/** Claim explícito para planificar un contexto aún sin units. Sólo es útil con
 * una delegación planner comprobada posteriormente por planning-authority. */
export async function claimPlanningContext({ project = ".", planningContext, owner, ttlSeconds = 900 }) {
  assertString(planningContext, "planning-context"); assertString(owner, "owner");
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 30 || ttlSeconds > 86400) throw new Error("ttl debe estar entre 30 y 86400 segundos");
  const root = await resolveProject(project); const paths = harnessPaths(root);
  return withLock(paths.locks, "control", async () => {
    const claim = { schema_version: "1.2.0", claim_id: randomUUID(), work_item_id: null, planning_context: planningContext,
      owner, role: "planner", write_set: [], acquired_at: new Date().toISOString(), heartbeat_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + ttlSeconds * 1000).toISOString(), generation: 1 };
    await mkdir(paths.claims, { recursive: true });
    await writeJsonAtomic(join(paths.claims, `planning-${claim.claim_id}.json`), claim);
    return claim;
  });
}

async function mutateOwnedClaim({ project, id, claimId, owner }, operation) {
  const root = await resolveProject(project);
  const paths = harnessPaths(root);
  return withLock(paths.locks, "control", async () => {
    let claimPath = join(paths.claims, `${id}.json`);
    let claim = (await exists(claimPath)) ? await readJson(claimPath) : null;
    // Los claims de planificación no tienen work-item id. Aceptar su contexto
    // evita obligar al operador a conocer el nombre interno planning-<uuid>.
    if (!claim && await exists(paths.claims)) {
      for (const name of (await readdir(paths.claims)).filter((entry) => entry.endsWith(".json"))) {
        const candidatePath = join(paths.claims, name);
        const candidateClaim = await readJson(candidatePath);
        if (candidateClaim.work_item_id === null && candidateClaim.planning_context === id && candidateClaim.claim_id === claimId) {
          claimPath = candidatePath; claim = candidateClaim; break;
        }
      }
    }
    if (!claim) throw new Error(`No hay claim activo para ${id}`);
    if (claim.claim_id !== claimId || claim.owner !== owner) throw new Error("El claim no pertenece al solicitante");
    if (Date.parse(claim.expires_at) <= Date.now()) throw new Error("El claim expiro y requiere recovery");
    const claimKey = claim.work_item_id ?? `planning-${claim.claim_id}`;
    return operation({ root, paths, claimPath, claim, claimKey });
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

/** Vías que sueltan un claim por su titular al terminar su fase (H1). */
const HANDOFF_RELEASES = new Set(["code:run:develop"]);

/**
 * Un claim que el arnés ya soltó al registrar la fase de su titular. Los
 * prompts instalados antes de 5.11.1 siguen pidiendo `release` después, y ese
 * `release` tiene que salir en verde: el titular hizo lo que se le pedía.
 */
async function handedOffClaim(project, id, claimId, owner) {
  const paths = harnessPaths(await resolveProject(project));
  if (!(await exists(paths.recovery))) return null;
  for (const name of (await readdir(paths.recovery)).filter((entry) => entry.endsWith(`-${id}-released.json`))) {
    const claim = await readJson(join(paths.recovery, name)).catch(() => null);
    if (claim?.claim_id === claimId && claim.owner === owner && HANDOFF_RELEASES.has(claim.released_via)) return claim;
  }
  return null;
}

export async function releaseClaim({ project = ".", id, claimId, owner, via = null }) {
  try {
    return await mutateOwnedClaim({ project, id, claimId, owner }, async ({ paths, claimPath, claim, claimKey }) => {
      // Un claim de planificación no representa un work-item y por eso su id
      // (`planning-<uuid>`) no satisface el patrón de unidades. Para los demás,
      // resolvemos y validamos la unidad antes de mover el claim: un error no
      // puede revocar una autoridad por accidente.
      const item = claim.work_item_id === null ? null : (await getWorkItem(paths.root, claim.work_item_id)).item;
      await mkdir(paths.recovery, { recursive: true });
      const releasedPath = join(paths.recovery, `${Date.now()}-${claimKey}-released.json`);
      const released = { ...claim, released_at: new Date().toISOString(), ...(via ? { released_via: via } : {}) };
      await rename(claimPath, releasedPath);
      if (via) await writeJsonAtomic(releasedPath, released);
      if (item?.status === "IN_PROGRESS") await updateWorkItem(paths.root, id, { status: claim.previous_status ?? "READY" });
      return { ...released, released: true, released_path: releasedPath };
    });
  } catch (error) {
    const handedOff = await handedOffClaim(project, id, claimId, owner);
    if (handedOff) return { ...handedOff, released: true, already: true };
    throw error;
  }
}

export async function listClaims(project = ".") {
  const root = await resolveProject(project);
  return withLock(harnessPaths(root).locks, "control", async () => (await activeClaims(harnessPaths(root))).map((claim) => ({ ...claim,
    release_id: claim.work_item_id ?? claim.planning_context })));
}

export async function requireExecutionClaim(project, id, { claimId, owner, role } = {}) {
  const root = await resolveProject(project);
  const { item } = await getWorkItem(root, id);
  const claim = await readJson(join(harnessPaths(root).claims, `${item.id}.json`)).catch(() => null);
  if (!claim || !Number.isFinite(Date.parse(claim.expires_at)) || Date.parse(claim.expires_at) <= Date.now()) throw new Error("EXECUTION-CLAIM-REQUIRED");
  if (!claimId || !owner || claim.claim_id !== claimId || claim.owner !== owner || (role && claim.role !== role)) throw new Error("EXECUTION-CLAIM-IDENTITY-MISMATCH");
  const certifying = claim.role === "auditor" && (await auditorCertificationWindow(root, item.id, claim.owner)).ok;
  if (claim.work_item_id !== item.id || !(certifying || await allowedRole(root, item, claim.role, claim.owner))) throw new Error("EXECUTION-CLAIM-ROLE-INVALID");
  if (JSON.stringify(claim.write_set) !== JSON.stringify(item.write_set) && claim.write_set.length) throw new Error("EXECUTION-WRITE-SET-DRIFT");
  return { item, claim };
}
