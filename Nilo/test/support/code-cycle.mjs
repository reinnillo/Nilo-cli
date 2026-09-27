import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { harnessPaths, resolveProject } from "#core/paths";
import { claimWorkItem, heartbeatClaim, listClaims, releaseClaim } from "#work/claims";
import { updateWorkItem } from "#work/work-items";
import { auditRound, openDebuggingTask, readCodeRun, recordDebuggerRound, recordDeveloperRound, reopenCodeRun, startCodeRun } from "#execution/code-run";
import { approveExecutionProposal, approveQualityExecution, createExecutionProposal } from "#execution/execution";
import { buildQualityPlan } from "#quality/quality";
import { executeQualityPlan } from "#quality/quality-executor";
import { createAuditReceipt } from "#governance/audit";
import { closeProject, prepareClose } from "#governance/close";
import { recordRoleOutcome } from "#agents/role-requirements";
import { addAuthorizedWorkItem } from "./planning.mjs";

/**
 * Ciclo de código de una unit construido por la API pública, con los actores y
 * el runner de prueba que aportaría un agente. Lo comparten las pruebas que
 * recorren estados persistidos: la alcanzabilidad hasta DONE y la matriz de
 * certificación.
 */
export const UNIT = "UNIT-DONE";
export const ACTORS = { developer: "dev-a", auditor: "aud-a", debugger: "dbg-a", orchestrator: "orq-a", "security-adversary": "sec-a" };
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

export const runnerDePrueba = () => ({ enforces_network: true, isolates_credentials: true, confines_workspace: true,
  run: async () => { const now = new Date().toISOString();
    return { exit_code: 0, stdout: "ok", stderr: "", started_at: now, finished_at: now, enforcement: { network_enforced: true } }; } });

export const ejecuta = ({ exitCode = 0, stderr = "" } = {}) => async () => ({ exit_code: exitCode, stdout: exitCode ? "" : "ok", stderr,
  started_at: new Date().toISOString(), finished_at: new Date().toISOString(), enforcement: null });

/** Unit L5 que corrige una vulnerabilidad: tras el PASS del auditor espera el retest del security-adversary. */
export const RETEST_L5 = Object.freeze({ risk: "l5", security: { securityMode: "passive", securityPhase: "mitigation-retest",
  securitySurfaces: ["auth"], rollback: "Revertir el commit candidato del helper", safeTest: "node --version" } });

/**
 * Unit general L5 de descubrimiento (#62): sólo el security-adversary trabaja, sin
 * write_set, así que nunca hay candidato que certificar.
 */
export const DISCOVERY_L5 = Object.freeze({ kind: "general", risk: "l5", writeSet: [], assignedRole: "security-adversary",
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
  // Runner aislado declarado: el conductor pone el ejecutor, pero next tiene que
  // ver el aislamiento para mandar a auditar sin aprobación (C1, 5.12.0).
  config.execution.runners.docker.enabled = true;
  config.execution.runners.docker.image = `nilo-test@sha256:${"f".repeat(64)}`;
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

export async function delegar(root, agentId, role, unit = UNIT) {
  const delegationId = `delegacion-${role}-${agentId}-${Date.now()}`;
  const directory = join(harnessPaths(root).runtime, "agents", "delegations");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, `${delegationId}.json`), JSON.stringify({
    delegation_id: delegationId, work_item_id: unit, agent_id: agentId, to_role: role, status: "DISPATCHED",
    dispatched_at: new Date().toISOString() }), "utf8");
  return delegationId;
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
  // La unit es la del comando: el conductor sirve a cualquier unit, no sólo a UNIT.
  const unit = typeof flags.id === "string" ? flags.id : typeof flags["work-item-id"] === "string" ? flags["work-item-id"] : UNIT;
  const claim = await claimVivo(root, unit);
  const owner = (value, role) => (value === "OWNER" || value === "ID" ? ACTORS[role] ?? claim?.owner : value);
  if (name === "claim") {
    const role = flags.role === "ROLE" ? "developer" : flags.role;
    return claimWorkItem({ project: root, id: flags.id, owner: owner(flags.owner, role), role, ttlSeconds: 900 });
  }
  // El claim de un rol delegado lo toma su subagente (#61): next delega primero.
  if (name === "delegation:add") return delegar(root, owner(flags["agent-id"], flags.role), flags.role, unit);
  if (name === "release") {
    assert.equal(claim?.owner, flags.owner, "next manda soltar un claim que no es el vivo");
    return releaseClaim({ project: root, id: flags.id, claimId: claim.claim_id, owner: claim.owner });
  }
  if (name === "heartbeat") return heartbeatClaim({ project: root, id: flags.id, claimId: claim.claim_id, owner: claim.owner, ttlSeconds: 900 });
  if (name === "code:run:start") return startCodeRun({ project: root, workItemId: flags.id });
  if (name === "code:run:develop") {
    const path = await escribir(root, "entrega");
    return recordDeveloperRound({ project: root, id: flags.id, agentId: claim.owner, claimId: claim.claim_id,
      delegationId: await delegar(root, claim.owner, "developer", unit),
      response: { summary: `Implementado el helper en ${path}`, files_changed: [path], assumptions: [],
        direct_tests: [{ command: "node --version", exit_code: 0, stdout: "v", stderr: "" }] } });
  }
  if (name === "execution:plan") {
    const proposal = await createExecutionProposal({ project: root, workItemId: flags["work-item-id"], command: flags.command,
      claimId: claim.claim_id, owner: claim.owner, expiresInSeconds: 3600 });
    return approveExecutionProposal({ project: root, proposal: proposal.path, approvedBy: "propietario", apply: true });
  }
  if (name === "code:run:audit") {
    // Sin Docker en la prueba: el runner aislado lo pone el conductor, como en el resto de la suite.
    return auditRound({ project: root, id: flags.id, agentId: claim.owner, claimId: claim.claim_id,
      delegationId: await delegar(root, claim.owner, "auditor", unit), checkResults: [PASS_CHECK], runCommand: ejecuta() });
  }
  if (name === "code:run:debug:open") return openDebuggingTask({ project: root, id: flags.id });
  if (name === "code:run:debug") {
    await escribir(root, "arreglo");
    return recordDebuggerRound({ project: root, id: flags.id, agentId: claim.owner, claimId: claim.claim_id,
      delegationId: await delegar(root, claim.owner, "debugger", unit), diagnosis: DIAGNOSIS, outcome: flags.outcome.split("|")[0] });
  }
  if (name === "code:run:reopen") {
    return reopenCodeRun({ project: root, id: flags.id, agentId: flags["agent-id"], claimId: claim.claim_id, reason: "reapertura que indica next" });
  }
  if (name === "history:record") {
    // El auditor juzga y el security-adversary prueba sin write_set: ninguno entrega contenido.
    if (!["auditor", "security-adversary"].includes(flags.role)) { await escribir(root, "entrega"); commitearSiHaceFalta(root); }
    // Lo mismo que hace la CLI: la regla de certificación va antes del registro (C3).
    return recordRoleOutcome({ project: root, id: flags.id, role: flags.role, outcome: flags.outcome.split("|")[0],
      agentId: flags["agent-id"], runId: `entrega-${Date.now()}`, evidence: ["entrega registrada por el conductor"] });
  }
  if (name === "audit:create") {
    commitearSiHaceFalta(root);
    const plan = await buildQualityPlan({ project: root, id: flags.id, base: BASES.get(root) });
    const planPath = relativo(root, plan.path);
    const approval = await approveQualityExecution({ project: root, qualityPlan: planPath, approvedBy: "propietario",
      allowUnrestrictedNetwork: true, apply: true, claimId: claim.claim_id, owner: claim.owner });
    const runId = `certificado-${Date.now()}`;
    await executeQualityPlan({ project: root, qualityPlan: planPath, role: "auditor", runId, executionApproval: approval.path,
      executionRunner: runnerDePrueba(), claimId: claim.claim_id, owner: claim.owner });
    return createAuditReceipt({ project: root, id: flags.id, auditorAgent: flags["auditor-agent"], verdict: "PASS", runId, qualityPlan: planPath });
  }
  if (name === "close:prepare") {
    const prepared = await prepareClose({ project: root, id: flags.id, claimId: claim.claim_id, owner: flags.owner,
      auditReceipt: typeof flags["audit-receipt"] === "string" ? flags["audit-receipt"] : null });
    const closed = await closeProject({ project: root, proposal: relativo(root, prepared.path), apply: true });
    assert.equal(closed.applied, true, closed.errors.join("; "));
    return closed;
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
  if (claim) await releaseClaim({ project: root, id: UNIT, claimId: claim.claim_id, owner: claim.owner });
}

/** Claim vivo escrito como lo dejaba una versión anterior, cuando `next` ya no lo pediría. */
export async function claimHeredado(root, role) {
  const at = new Date();
  await writeFile(join(harnessPaths(root).claims, `${UNIT}.json`), JSON.stringify({ schema_version: "1.2.0", claim_id: `heredado-${role}`,
    work_item_id: UNIT, owner: ACTORS[role], role, write_set: ["src/**"], previous_status: "READY", acquired_at: at.toISOString(),
    heartbeat_at: at.toISOString(), expires_at: new Date(at.getTime() + 900_000).toISOString(), generation: 1 }), "utf8");
}

export async function reclamar(root, role, owner = ACTORS[role]) {
  await soltar(root);
  return claimWorkItem({ project: root, id: UNIT, owner, role, ttlSeconds: 900 });
}

export async function entregar(root) {
  if (!(await readCodeRun(root, UNIT).catch(() => null))) await startCodeRun({ project: root, workItemId: UNIT });
  if ((await claimVivo(root))?.role !== "developer") await reclamar(root, "developer");
  await ejecutar(root, `nilo code:run:develop --id ${UNIT}`);
}

export async function auditar(root, { result = "PASS", stderr = "" } = {}) {
  if ((await claimVivo(root))?.role !== "auditor") await reclamar(root, "auditor");
  const claim = await claimVivo(root);
  return auditRound({ project: root, id: UNIT, agentId: claim.owner, claimId: claim.claim_id, delegationId: await delegar(root, claim.owner, "auditor"),
    checkResults: [result === "PASS" ? PASS_CHECK : FAIL_CHECK], runCommand: ejecuta({ exitCode: result === "PASS" && !stderr ? 0 : 1, stderr }) });
}

export async function escalarRepetido(root) {
  await entregar(root); await auditar(root, { result: "FAIL" });
  await entregar(root); return auditar(root, { result: "FAIL" });
}

export async function certificar(root) {
  await ejecutar(root, `nilo audit:create --id ${UNIT} --auditor-agent ${(await claimVivo(root)).owner}`);
}

/** Como lo dejaba code:run:debug --outcome COMPLETED antes de 5.11.0 (#41). */
export async function completadoPorDebugger(root) {
  await escalarRepetido(root);
  await reclamar(root, "debugger");
  await openDebuggingTask({ project: root, id: UNIT });
  const path = join(harnessPaths(root).codeRuns, `${UNIT}.json`);
  const run = JSON.parse(await readFile(path, "utf8"));
  const at = new Date().toISOString();
  run.debug_rounds.push({ index: 1, agent_id: ACTORS.debugger, outcome: "COMPLETED", diagnosis: DIAGNOSIS, diff: null, audit: null, recorded_at: at });
  run.transitions.push({ from: "DEBUGGING", to: "COMPLETED", event: "debug-complete", actor: ACTORS.debugger, reason: DIAGNOSIS.cause, at });
  run.state = "COMPLETED"; run.updated_at = at;
  await writeFile(path, JSON.stringify(run), "utf8");
  await soltar(root);
  await updateWorkItem(root, UNIT, { status: "AWAITING_ORCHESTRATOR" });
}

export async function completadoPorInfraestructura(root) {
  await entregar(root);
  await auditar(root, { result: "PASS", stderr: "ECONNREFUSED: runner no disponible" });
  await reclamar(root, "debugger");
  await openDebuggingTask({ project: root, id: UNIT });
  const claim = await claimVivo(root);
  await recordDebuggerRound({ project: root, id: UNIT, agentId: claim.owner, claimId: claim.claim_id,
    delegationId: await delegar(root, claim.owner, "debugger"), diagnosis: DIAGNOSIS, outcome: "COMPLETED" });
  await soltar(root);
}

