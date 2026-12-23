import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { harnessPaths, resolveProject } from "#core/paths";
import { claimBlock, claimWorkItem, listClaims, releaseBlockClaim, releaseClaim } from "#work/claims";
import { acceptBlock, auditBlock } from "#execution/block-audit";
import { blockOf } from "#work/blocks";
import { getWorkItem } from "#work/work-items";
import { opensCycle } from "#work/code-run-step";
import { DEFAULT_MAX_ROUNDS, findCodeRun, openDebuggingTask, readCodeRun, recordDebuggerRound, recordDeveloperRound, startCodeRun } from "#execution/code-run";
import { recordRoleOutcome } from "#work/history";
import { recordDecision } from "#work/role-decision";
import { recordPlanAudit } from "#work/plan-audit";
import { addAuthorizedWorkItem, planningSession } from "./planning.mjs";
import { declareSubagentCapability } from "#agents/agents";

/**
 * Ciclo de código de una unit construido por la API pública, con los actores y
 * el runner de prueba que aportaría un agente. Lo comparten las pruebas que
 * recorren estados persistidos: la alcanzabilidad hasta DONE y las transiciones
 * que gobierna el run.
 */
export const UNIT = "UNIT-DONE";
export const ACTORS = { developer: "dev-a", auditor: "aud-a", debugger: "dbg-a", orchestrator: "orq-a", planner: "plan-a", "hack": "sec-a" };
export const BASES = new Map();

export const CODE_UNIT = Object.freeze({
  id: UNIT, title: "Anadir el helper de rutas",
  objective: { outcome: "El helper normaliza las rutas del proyecto", non_goals: ["Tocar el CLI"] },
  scope: { read_paths: ["src/**"], write_paths: ["src/**"], forbidden_paths: [], max_files_changed: 5 },
  contract: { inputs: ["Una ruta"], outputs: ["Una funcion normalizar"], invariants: ["Firma publica estable"], edge_cases: ["Ruta vacia"] },
  implementation_guidance: { required: ["Reutilizar scopedRelativePath"], forbidden: ["Anadir dependencias"], references: ["src/base.mjs"] },
  acceptance: { checks: ["La suite termina en verde"], test_command: "node --version" },
});

export const PASS_CHECK = { check: "La suite termina en verde", status: "PASS", expected: "la suite del helper termina con exit 0",
  observed: "node --version devolvió la versión y exit 0", evidence: "salida del runner de prueba: exit 0" };
export const FAIL_CHECK = { check: "La suite termina en verde", status: "FAIL", expected: "la suite del helper termina con exit 0",
  observed: "el modulo no exporta normalizar() y la suite falla", evidence: "node --test linea 12: normalizar is not a function",
  constraint: "contract.outputs exige una funcion normalizar exportada", recommendation: "exporta normalizar() desde src/base.mjs y cubre la ruta vacia" };
export const DIAGNOSIS = { cause: "El helper no exporta normalizar y la suite lo importa", minimal_reproduction: "node --test importa undefined",
  proposed_change: "exportar normalizar y repetir la auditoría" };

export function gitIn(root, args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

// Este doble representa una regresión del candidato; las pruebas de fallos previos aportan su propio runner.
export const ejecuta = ({ exitCode = 0, stderr = "" } = {}) => async ({ against } = {}) => ({ exit_code: against === "base" ? 0 : exitCode, stdout: exitCode ? "" : "ok", stderr,
  started_at: new Date().toISOString(), finished_at: new Date().toISOString(), enforcement: null });

/** Unit L5 que corrige una vulnerabilidad: tras el PASS del auditor espera el retest del hack. */
export const RETEST_L5 = Object.freeze({ risk: "l5", security: { securityMode: "passive", securityPhase: "mitigation-retest",
  securitySurfaces: ["auth"], rollback: "Revertir el commit candidato del helper", safeTest: "node --version" } });

/**
 * Unit general L5 de descubrimiento (#62): sólo el hack trabaja, sin
 * write_set, así que nunca hay candidato que auditar.
 */
export const DISCOVERY_L5 = Object.freeze({ kind: "general", risk: "l5", writeSet: [], assignedRole: "hack",
  security: { securityMode: "passive", securityPhase: "discovery", securitySurfaces: ["auth"],
    rollback: "No hay mutacion; retirar evidencia temporal local", safeTest: "node --version" } });

export async function proyecto(parent, name, { kind = "code", risk = "medium", security = {}, writeSet = ["src/**"], assignedRole = null } = {}) {
  const created = join(parent, name);
  await mkdir(join(created, "src"), { recursive: true });
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Hasta DONE" }));
  await writeFile(join(created, "src", "base.mjs"), "export const base = 1;\n", "utf8");
  const configPath = join(created, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  // Riesgo l5 exige además la categoría security (`requiredQualityCategoryReasons`).
  config.quality.validations = ["unit", "integration", "build", ...(risk === "l5" ? ["security"] : [])].map((category) => ({ id: category, category, scope: "src", command: "node --version" }));
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  const root = await resolveProject(created);
  await addAuthorizedWorkItem({ project: root, id: UNIT, goal: "Unit que tiene que poder llegar a DONE", risk,
    readSet: ["src/**"], writeSet, acceptance: [PASS_CHECK.check], tests: ["node --version"], ...security,
    ...(kind === "code" ? { kind: "code", codeUnit: CODE_UNIT, assignedRole: "developer" } : assignedRole ? { assignedRole } : {}) });
  gitIn(root, ["init"]); gitIn(root, ["config", "user.email", "h@e.invalid"]); gitIn(root, ["config", "user.name", "H"]);
  gitIn(root, ["add", "."]); gitIn(root, ["commit", "-m", "baseline"]);
  BASES.set(root, gitIn(root, ["rev-parse", "HEAD"]));
  return root;
}

export async function claimVivo(root, unit = UNIT) {
  return (await listClaims(root)).find((claim) => claim.work_item_id === unit) ?? null;
}

/** Una delegación DISPATCHED de la unit o, con `block`, del bloque entero y sus units. */
export async function delegar(root, agentId, role, unit = UNIT, { block = null, units = [], plan = null } = {}) {
  const delegationId = `delegacion-${role}-${agentId}-${Date.now()}`;
  const directory = join(harnessPaths(root).runtime, "agents", "delegations");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, `${delegationId}.json`), JSON.stringify({
    delegation_id: delegationId, ...(plan ? { plan, work_item_id: null } : block ? { block, work_item_ids: units } : { work_item_id: unit }), agent_id: agentId, from_role: "orchestrator", to_role: role,
    status: "DISPATCHED", dispatched_at: new Date().toISOString() }), "utf8");
  return delegationId;
}

/**
 * El auditor del plan de una initiative (AU1, 1.5.0): su delegación con `--plan`
 * y su veredicto, PASS salvo que se diga otro. Lo que un auditor aporta: leer el
 * plan y juzgarlo.
 */
export async function auditarPlan(root, initiative = "fixture", { agentId = `auditor-plan-${initiative}`, verdict = "PASS", findings = [] } = {}) {
  const delegationId = await delegar(root, agentId, "auditor", null, { plan: initiative });
  return recordPlanAudit({ project: root, initiative, agentId, delegationId, verdict, findings });
}

/** El auditor del bloque de la unit lo toma entero, con su delegación, y lo juzga con los mismos checks en cada unit (U1, 9.0.0). */
export async function auditarBloque(root, { unit = UNIT, owner = ACTORS.auditor, checks = [PASS_CHECK], runCommand = ejecuta() } = {}) {
  const block = (await blockOf(root, unit)).ref;
  const live = (await listClaims(root)).find((claim) => claim.block === block);
  if (live && live.owner !== owner) await releaseBlockClaim({ project: root, block, claimId: live.claim_id, owner: live.owner });
  const claim = live?.owner === owner ? { claim_id: live.claim_id, work_item_ids: [unit] }
    : await claimBlock({ project: root, block, owner, role: "auditor", ttlSeconds: 900 });
  const units = claim.work_item_ids;
  return auditBlock({ project: root, block, agentId: owner, claimId: claim.claim_id,
    delegationId: await delegar(root, owner, "auditor", unit, { block, units }),
    checkResults: units.flatMap((entry) => checks.map((check) => ({ unit: entry, ...check }))), runCommand });
}

let archivos = 0;
export async function escribir(root, prefix) {
  archivos += 1;
  const path = `src/${prefix}-${archivos}.mjs`;
  await writeFile(join(root, path), `export const valor = ${archivos};\n`, "utf8");
  return path;
}

export function commitearSiHaceFalta(root) {
  if (gitIn(root, ["status", "--porcelain", "--", "src"])) { gitIn(root, ["add", "src"]); gitIn(root, ["commit", "-m", "candidato"]); }
}

export const relativo = (root, path) => path.slice(root.length + 1).replaceAll("\\", "/");

export function tokens(command) {
  return [...command.matchAll(/"([^"]*)"|(\S+)/g)].map((match) => match[1] ?? match[2]);
}

export function parsear(command) {
  const [nilo, name, ...rest] = tokens(command);
  assert.equal(nilo, "nilo", `no es un comando de nilo: ${command}`);
  const flags = {};
  for (let index = 0; index < rest.length; index += 1) {
    const key = rest[index].replace(/^--/, "");
    flags[key] = rest[index + 1] !== undefined && !rest[index + 1].startsWith("--") ? rest[++index] : true;
  }
  return { name, flags };
}

/** Lo que haría el agente con cada comando que `next` le da. */
export async function ejecutar(root, command) {
  const { name, flags } = parsear(command);
  if (name === "session:capability") {
    const session = JSON.parse(await readFile(join(harnessPaths(root).runtime, "agents", "sessions", `${flags["session-id"]}.json`), "utf8"));
    return declareSubagentCapability({ project: root, sessionId: session.session_id, state: "reported_available",
      runtime: session.provider === "claude" ? "claude-code" : "collaboration", evidence: ["Host simulado del conductor de pruebas"] });
  }
  // La unit es la del comando: el conductor sirve a cualquier unit, no sólo a UNIT.
  const unit = typeof flags.id === "string" ? flags.id : typeof flags["work-item-id"] === "string" ? flags["work-item-id"] : UNIT;
  const claim = await claimVivo(root, unit);
  const owner = (value, role) => (value === "OWNER" || value === "ID" ? ACTORS[role] ?? claim?.owner : value);
  if (name === "claim" && typeof flags.block === "string") {
    return claimBlock({ project: root, block: flags.block, owner: owner(flags.owner, flags.role), role: flags.role, ttlSeconds: 900 });
  }
  if (name === "claim") {
    const role = flags.role === "ROLE" ? "developer" : flags.role;
    return claimWorkItem({ project: root, id: flags.id, owner: owner(flags.owner, role), role, ttlSeconds: 900 });
  }
  // El auditor del plan lo lee y deja su veredicto (AU1, 1.5.0): el conductor pone el PASS.
  if (name === "delegation:add" && typeof flags.plan === "string") return auditarPlan(root, flags.plan, { agentId: owner(flags["agent-id"], "auditor") });
  // El claim de un rol delegado lo toma su subagente (#61): next delega primero.
  if (name === "delegation:add" && typeof flags.block === "string") {
    const units = (await listClaims(root)).filter((entry) => entry.block === flags.block).map((entry) => entry.work_item_id);
    return delegar(root, owner(flags["agent-id"], flags.role), flags.role, unit, { block: flags.block, units: units.length ? units : [unit] });
  }
  if (name === "delegation:add") {
    // Delegar la unit a su rol abre su ciclo si falta, como `createDelegation` (VF3, 1.7.0).
    const { item } = await getWorkItem(root, unit);
    if (item.kind === "code" && flags.role === item.assigned_role && opensCycle(item, await findCodeRun(root, unit))) await startCodeRun({ project: root, workItemId: unit });
    return delegar(root, owner(flags["agent-id"], flags.role), flags.role, unit);
  }
  if (name === "release") {
    assert.equal(claim?.owner, flags.owner, "next manda soltar un claim que no es el vivo");
    return releaseClaim({ project: root, id: flags.id, claimId: claim.claim_id, owner: claim.owner });
  }
  if (name === "code:run:start") return startCodeRun({ project: root, workItemId: flags.id });
  if (name === "code:run:develop") {
    const path = await escribir(root, "entrega");
    return recordDeveloperRound({ project: root, id: flags.id, agentId: claim.owner, claimId: claim.claim_id,
      delegationId: await delegar(root, claim.owner, "developer", unit),
      response: { summary: `Implementado el helper en ${path}`, files_changed: [path], assumptions: [],
        direct_tests: [{ command: "node --version", exit_code: 0, stdout: "v", stderr: "" }] } });
  }
  if (name === "code:block:audit") {
    // Sin Docker en la prueba: el runner aislado lo pone el conductor, como en el resto de la suite.
    const blockClaim = (await listClaims(root)).find((entry) => entry.block === flags.block);
    return auditarBloque(root, { unit: blockClaim.work_item_id, owner: blockClaim.owner });
  }
  // La sesión cierra un bloque sin riesgo alto con su aceptación (A1, 20.0.0); sin Docker, el runner lo pone el conductor.
  if (name === "code:block:accept") {
    const sessionId = flags["session-id"] === "SESSION" ? await planningSession(root) : flags["session-id"];
    return acceptBlock({ project: root, block: flags.block, sessionId, runCommand: ejecuta() });
  }
  if (name === "code:run:debug:open") return openDebuggingTask({ project: root, id: flags.id });
  if (name === "code:run:debug") {
    await escribir(root, "arreglo");
    return recordDebuggerRound({ project: root, id: flags.id, agentId: claim.owner, claimId: claim.claim_id,
      delegationId: await delegar(root, claim.owner, "debugger", unit), diagnosis: DIAGNOSIS, outcome: flags.outcome.split("|")[0] });
  }
  // La sesión decide (P1, 20.0.0); mantener el contrato es la decisión que deja seguir el ciclo.
  if (name === "decision:record") {
    const sessionId = flags["session-id"] === "SESSION" ? await planningSession(root) : flags["session-id"];
    return recordDecision({ project: root, id: flags.id, sessionId, decision: "Se mantiene el contrato: el diagnóstico apunta a la implementación, no a la unit" });
  }
  if (name === "history:record") {
    // El auditor juzga y el hack prueba sin write_set: ninguno entrega contenido.
    if (!["auditor", "hack"].includes(flags.role)) { await escribir(root, "entrega"); commitearSiHaceFalta(root); }
    // Lo mismo que hace la CLI: la regla del ciclo de código va antes del registro (C3).
    return recordRoleOutcome({ project: root, id: flags.id, role: flags.role, outcome: flags.outcome.split("|")[0],
      agentId: flags["agent-id"], runId: `entrega-${Date.now()}`, evidence: ["entrega registrada por el conductor"] });
  }
  throw new Error(`el conductor no sabe ejecutar ${name}`);
}


export async function vencer(root) {
  const path = join(harnessPaths(root).claims, `${UNIT}.json`);
  const claim = JSON.parse(await readFile(path, "utf8"));
  await writeFile(path, JSON.stringify({ ...claim, expires_at: new Date(Date.now() - 1000).toISOString() }), "utf8");
}

export async function soltar(root) {
  const claim = await claimVivo(root);
  if (claim?.block) await releaseBlockClaim({ project: root, block: claim.block, claimId: claim.claim_id, owner: claim.owner });
  else if (claim) await releaseClaim({ project: root, id: UNIT, claimId: claim.claim_id, owner: claim.owner });
}

/** Claim vivo escrito como lo dejaba una versión anterior, cuando `next` ya no lo pediría. */
export async function claimHeredado(root, role) {
  const at = new Date();
  await writeFile(join(harnessPaths(root).claims, `${UNIT}.json`), JSON.stringify({ schema_version: "1.2.0", claim_id: `heredado-${role}`,
    work_item_id: UNIT, owner: ACTORS[role], role, write_set: ["src/**"], previous_status: "READY", acquired_at: at.toISOString(),
    expires_at: new Date(at.getTime() + 900_000).toISOString() }), "utf8");
}

/** Reclama la unit con el rol; el auditor de una unit de código toma su bloque (U1, 9.0.0). */
export async function reclamar(root, role, owner = ACTORS[role]) {
  await soltar(root);
  const block = role === "auditor" && (await getWorkItem(root, UNIT)).item.kind === "code" ? await blockOf(root, UNIT) : null;
  return block ? claimBlock({ project: root, block: block.ref, owner, role, ttlSeconds: 900 })
    : claimWorkItem({ project: root, id: UNIT, owner, role, ttlSeconds: 900 });
}

export async function entregar(root) {
  if (!(await readCodeRun(root, UNIT).catch(() => null))) await startCodeRun({ project: root, workItemId: UNIT });
  if ((await claimVivo(root))?.role !== "developer") await reclamar(root, "developer");
  await ejecutar(root, `nilo code:run:develop --id ${UNIT}`);
}

export async function auditar(root, { result = "PASS", stderr = "" } = {}) {
  // Un claim de otro rol sobre la unit se suelta; el del bloque lo resuelve `auditarBloque`.
  if (!(await claimVivo(root))?.block) await soltar(root);
  await auditarBloque(root, { checks: [result === "PASS" ? PASS_CHECK : FAIL_CHECK], runCommand: ejecuta({ exitCode: result === "PASS" && !stderr ? 0 : 1, stderr }) });
  return readCodeRun(root, UNIT);
}

/** Gasta el presupuesto entero con FAIL de auditoría: el run escala al debugger (N1, 9.0.0). */
export async function agotarRondas(root) {
  let run;
  for (let round = 0; round < DEFAULT_MAX_ROUNDS; round += 1) { await entregar(root); run = await auditar(root, { result: "FAIL" }); }
  return run;
}
