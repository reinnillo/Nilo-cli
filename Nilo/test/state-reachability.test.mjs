import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { harnessPaths, resolveProject } from "#core/paths";
import { claimWorkItem, heartbeatClaim, listClaims, releaseClaim } from "#work/claims";
import { getWorkItem, updateWorkItem, workItemConstants } from "#work/work-items";
import { recordHistory } from "#work/history";
import { checkedNextAction as nextAction } from "./support/next-contract.mjs";
import { CODE_RUN_STATES, auditRound, openDebuggingTask, readCodeRun, recordDebuggerRound, recordDeveloperRound, reopenCodeRun, startCodeRun } from "#execution/code-run";
import { unitStatusForRunState } from "#execution/code-run-status";
import { approveExecutionProposal, approveQualityExecution, createExecutionProposal } from "#execution/execution";
import { buildQualityPlan } from "#quality/quality";
import { executeQualityPlan } from "#quality/quality-executor";
import { createAuditReceipt } from "#governance/audit";
import { closeProject, prepareClose } from "#governance/close";
import { sendFeedback } from "#runtime/harness-feedback";
import { ROLE_IDS } from "#agents/roles";
import { recordRoleOutcome } from "#agents/role-requirements";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

/**
 * Alcanzabilidad: ningún estado puede quedarse sin quién lo continúe.
 *
 * El defecto que motiva esta prueba pasó entera la suite: el run escalaba a un
 * estado cuya unit ningún rol podía reclamar, y el ciclo se paraba sin rol que
 * lo siguiera. Cada caso individual estaba probado; lo que faltaba era la
 * pregunta general. Se comprueba por la API pública, no leyendo la tabla de
 * permisos, porque la tabla no es lo que se rompe: lo que se rompe es la
 * combinación de la tabla con el estado que otro módulo escribe.
 */

async function fixture(name) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-reachability-"));
  const created = join(parent, name);
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Reachability" }));
  const root = await resolveProject(created);
  await addAuthorizedWorkItem({ project: root, id: "UNIT-ALCANCE", goal: "Unit de prueba de alcanzabilidad",
    risk: "medium", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["ok"], tests: ["node --version"] });
  // Una unit no aparece en AWAITING_AUDIT por generación espontánea: llega ahí
  // porque alguien entregó algo que auditar, y el auditor se admite contra ese
  // evento, no contra el estado. Reproducir esa entrega es parte de la premisa;
  // forzar el estado sin ella probaría una situación que el flujo no produce.
  const entrega = await claimWorkItem({ project: root, id: "UNIT-ALCANCE", owner: "dev-inicial", role: "developer", ttlSeconds: 60 });
  await recordHistory({ project: root, id: "UNIT-ALCANCE", role: "developer", outcome: "COMPLETED",
    runId: "entrega-inicial", agentId: "dev-inicial", evidence: ["entrega que da algo que auditar"] });
  await releaseClaim({ project: root, id: "UNIT-ALCANCE", claimId: entrega.claim_id, owner: "dev-inicial" });
  return { root, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

/**
 * ¿Le está permitido a este rol reclamar desde este estado?
 *
 * Un rechazo por permiso ("no puede reclamar ... desde ...") es lo que esta
 * prueba busca. Cualquier otro rechazo —una precondición de seguridad, una
 * dependencia sin cerrar— significa que el rol sí estaba admitido y se paró por
 * otra razón, que es una respuesta distinta y no un callejón sin salida.
 */
async function roleIsAdmitted(root, id, role) {
  try {
    const claim = await claimWorkItem({ project: root, id, owner: `owner-${role}`, role, ttlSeconds: 60 });
    await releaseClaim({ project: root, id, claimId: claim.claim_id, owner: `owner-${role}` });
    return true;
  } catch (error) {
    return !/no puede reclamar/.test(error.message);
  }
}

test("todo estado de una unit abierta admite al menos un rol que lo continúe", async (t) => {
  const data = await fixture("estados-unit"); t.after(data.cleanup);
  const abiertos = workItemConstants.statuses.filter((status) => status !== "DONE");
  assert.ok(abiertos.length >= 5, "la lista de estados salió vacía o incompleta");

  for (const status of abiertos) {
    const admitidos = [];
    for (const role of ROLE_IDS) {
      await updateWorkItem(data.root, "UNIT-ALCANCE", { status });
      if (await roleIsAdmitted(data.root, "UNIT-ALCANCE", role)) admitidos.push(role);
    }
    assert.ok(admitidos.length, `ningún rol puede reclamar una unit en ${status}: el trabajo se queda ahí para siempre`);
  }
});

test("todo estado no terminal del ciclo de código deja la unit en un estado que alguien puede reclamar", async (t) => {
  const data = await fixture("estados-run"); t.after(data.cleanup);
  const terminales = new Set(["COMPLETED", "FAILED"]);

  for (const state of CODE_RUN_STATES) {
    // PENDING es el instante entre crear el run y abrir la primera ronda: no
    // gobierna todavía el estado de la unit.
    if (state === "PENDING") continue;
    const status = unitStatusForRunState(state, "READY");
    assert.ok(status, `el run en ${state} no dice en qué estado deja la unit`);
    if (terminales.has(state)) continue;

    const admitidos = [];
    for (const role of ROLE_IDS) {
      await updateWorkItem(data.root, "UNIT-ALCANCE", { status });
      if (await roleIsAdmitted(data.root, "UNIT-ALCANCE", role)) admitidos.push(role);
    }
    assert.ok(admitidos.length, `un run en ${state} deja la unit en ${status}, y desde ahí no puede reclamarla nadie`);
  }
});

test("el estado en que escala el ciclo lo continúa el debugger, no quien acaba de agotar sus rondas", async (t) => {
  const data = await fixture("escalado"); t.after(data.cleanup);
  for (const state of ["ESCALATED", "DEBUGGING"]) {
    const status = unitStatusForRunState(state, "READY");
    await updateWorkItem(data.root, "UNIT-ALCANCE", { status });
    assert.equal(await roleIsAdmitted(data.root, "UNIT-ALCANCE", "debugger"), true,
      `el debugger tiene que poder reclamar una unit con el run en ${state}`);
    await updateWorkItem(data.root, "UNIT-ALCANCE", { status });
    assert.equal(await roleIsAdmitted(data.root, "UNIT-ALCANCE", "developer"), false,
      `un run en ${state} agotó su presupuesto: reclamarlo como developer gastaría rondas sobre el mismo fallo`);
  }
});

/**
 * Alcanzabilidad hasta DONE: que alguien pueda reclamar no basta.
 *
 * #35, #36, #38, #40 y #41 dejaron units que algún rol podía reclamar y que, sin
 * embargo, no tenían ningún camino a DONE: el callejón aparecía al fallar
 * `close:prepare`. Aquí cada combinación se recorre ejecutando sólo lo que dice
 * `next`, como haría un agente sin memoria. El conductor pone lo que un agente
 * aporta —contenido, delegaciones, un runner aislado de prueba— y nada más: si
 * `next` manda un comando que falla, o no sabe qué hacer, la combinación falla
 * con su nombre.
 */
const UNIT = "UNIT-DONE";
const ACTORS = { developer: "dev-a", auditor: "aud-a", debugger: "dbg-a", orchestrator: "orq-a", "security-adversary": "sec-a" };
const BASES = new Map();

const CODE_UNIT = Object.freeze({
  id: UNIT, title: "Anadir el helper de rutas",
  objective: { outcome: "El helper normaliza las rutas del proyecto", non_goals: ["Tocar el CLI"] },
  scope: { read_paths: ["src/**"], write_paths: ["src/**"], forbidden_paths: [], max_files_changed: 5 },
  contract: { inputs: ["Una ruta"], outputs: ["Una funcion normalizar"], invariants: ["Firma publica estable"], edge_cases: ["Ruta vacia"] },
  implementation_guidance: { required: ["Reutilizar scopedRelativePath"], forbidden: ["Anadir dependencias"], references: ["src/base.mjs"] },
  acceptance: { checks: ["La suite termina en verde"], test_command: "node --version" },
});

const PASS_CHECK = { check: "La suite termina en verde", status: "PASS", expected: "la suite del helper termina con exit 0",
  observed: "node --version devolvió la versión y exit 0", evidence: "salida del runner de prueba: exit 0" };
const FAIL_CHECK = { check: "La suite termina en verde", status: "FAIL", expected: "la suite del helper termina con exit 0",
  observed: "el modulo no exporta normalizar() y la suite falla", evidence: "node --test linea 12: normalizar is not a function",
  constraint: "contract.outputs exige una funcion normalizar exportada", recommendation: "exporta normalizar() desde src/base.mjs y cubre la ruta vacia" };
const DIAGNOSIS = { cause: "El helper no exporta normalizar y la suite lo importa", minimal_reproduction: "node --test importa undefined",
  proposed_change: "exportar normalizar y repetir la auditoría" };

function gitIn(root, args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

const runnerDePrueba = () => ({ enforces_network: true, isolates_credentials: true, confines_workspace: true,
  run: async () => { const now = new Date().toISOString();
    return { exit_code: 0, stdout: "ok", stderr: "", started_at: now, finished_at: now, enforcement: { network_enforced: true } }; } });

const ejecuta = ({ exitCode = 0, stderr = "" } = {}) => async () => ({ exit_code: exitCode, stdout: exitCode ? "" : "ok", stderr,
  started_at: new Date().toISOString(), finished_at: new Date().toISOString(), enforcement: null });

async function proyecto(parent, name, { kind = "code", risk = "medium" } = {}) {
  const created = join(parent, name);
  await mkdir(join(created, "src"), { recursive: true });
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Hasta DONE" }));
  await writeFile(join(created, "src", "base.mjs"), "export const base = 1;\n", "utf8");
  const configPath = join(created, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.quality.validations = ["unit", "integration", "build"].map((category) => ({ id: category, category, scope: "src", command: "node --version" }));
  // Runner aislado declarado: el conductor pone el ejecutor, pero next tiene que
  // ver el aislamiento para mandar a auditar sin aprobación (C1, 5.12.0).
  config.execution.runners.docker.enabled = true;
  config.execution.runners.docker.image = `nilo-test@sha256:${"f".repeat(64)}`;
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  const root = await resolveProject(created);
  await addAuthorizedWorkItem({ project: root, id: UNIT, goal: "Unit que tiene que poder llegar a DONE", risk,
    readSet: ["src/**"], writeSet: ["src/**"], acceptance: [PASS_CHECK.check], tests: ["node --version"],
    ...(kind === "code" ? { kind: "code", codeUnit: CODE_UNIT, assignedRole: "developer" } : {}) });
  gitIn(root, ["init"]); gitIn(root, ["config", "user.email", "h@e.invalid"]); gitIn(root, ["config", "user.name", "H"]);
  gitIn(root, ["add", "."]); gitIn(root, ["commit", "-m", "baseline"]);
  BASES.set(root, gitIn(root, ["rev-parse", "HEAD"]));
  return root;
}

async function claimVivo(root) {
  return (await listClaims(root)).find((claim) => claim.work_item_id === UNIT) ?? null;
}

async function delegar(root, agentId, role) {
  const delegationId = `delegacion-${role}-${agentId}-${Date.now()}`;
  const directory = join(harnessPaths(root).runtime, "agents", "delegations");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, `${delegationId}.json`), JSON.stringify({
    delegation_id: delegationId, work_item_id: UNIT, agent_id: agentId, to_role: role, status: "DISPATCHED" }), "utf8");
  return delegationId;
}

let archivos = 0;
async function escribir(root, prefix) {
  archivos += 1;
  const path = `src/${prefix}-${archivos}.mjs`;
  await writeFile(join(root, path), `export const valor = ${archivos};\n`, "utf8");
  return path;
}

function commitearSiHaceFalta(root) {
  if (gitIn(root, ["status", "--porcelain", "--", "src"])) { gitIn(root, ["add", "src"]); gitIn(root, ["commit", "-m", "candidato"]); }
}

const relativo = (root, path) => path.slice(root.length + 1).replaceAll("\\", "/");

function tokens(command) {
  return [...command.matchAll(/"([^"]*)"|(\S+)/g)].map((match) => match[1] ?? match[2]);
}

function parsear(command) {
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
async function ejecutar(root, command) {
  const { name, flags } = parsear(command);
  const claim = await claimVivo(root);
  const owner = (value, role) => (value === "OWNER" || value === "ID" ? ACTORS[role] ?? claim?.owner : value);
  if (name === "claim") {
    const role = flags.role === "ROLE" ? "developer" : flags.role;
    return claimWorkItem({ project: root, id: flags.id, owner: owner(flags.owner, role), role, ttlSeconds: 900 });
  }
  if (name === "release") {
    assert.equal(claim?.owner, flags.owner, "next manda soltar un claim que no es el vivo");
    return releaseClaim({ project: root, id: flags.id, claimId: claim.claim_id, owner: claim.owner });
  }
  if (name === "heartbeat") return heartbeatClaim({ project: root, id: flags.id, claimId: claim.claim_id, owner: claim.owner, ttlSeconds: 900 });
  if (name === "code:run:start") return startCodeRun({ project: root, workItemId: flags.id });
  if (name === "code:run:develop") {
    const path = await escribir(root, "entrega");
    return recordDeveloperRound({ project: root, id: flags.id, agentId: claim.owner, claimId: claim.claim_id,
      delegationId: await delegar(root, claim.owner, "developer"),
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
      delegationId: await delegar(root, claim.owner, "auditor"), checkResults: [PASS_CHECK], runCommand: ejecuta() });
  }
  if (name === "code:run:debug:open") return openDebuggingTask({ project: root, id: flags.id });
  if (name === "code:run:debug") {
    await escribir(root, "arreglo");
    return recordDebuggerRound({ project: root, id: flags.id, agentId: claim.owner, claimId: claim.claim_id,
      delegationId: await delegar(root, claim.owner, "debugger"), diagnosis: DIAGNOSIS, outcome: flags.outcome.split("|")[0] });
  }
  if (name === "code:run:reopen") {
    return reopenCodeRun({ project: root, id: flags.id, agentId: flags["agent-id"], claimId: claim.claim_id, reason: "reapertura que indica next" });
  }
  if (name === "history:record") {
    if (flags.role !== "auditor") { await escribir(root, "entrega"); commitearSiHaceFalta(root); }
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

/**
 * Estado tal como lo ven las reglas de `next` —unit, riesgo, run con su evento
 * terminal y su clase, claim— y el paso que propone, sin identificadores de
 * fichero. Dos combinaciones con la misma firma siguen el mismo camino desde ahí.
 */
async function firma(root, item, payload) {
  const run = await readCodeRun(root, UNIT).catch(() => null);
  return JSON.stringify([item.kind ?? null, item.risk, item.status, run?.state ?? null, run?.transitions?.at(-1)?.event ?? null,
    run?.escalation?.recovery?.class ?? null, payload.active?.claim?.role ?? null, payload.next.do,
    payload.next.command.replace(/\.Nilo\/\S+/g, "PATH")]);
}

/** Destino ya demostrado desde cada estado: ahorra repetir la certificación en cada combinación. */
const DEMOSTRADO = new Map();

/** Sigue `next` hasta DONE, una decisión del propietario o un callejón declarado. */
async function seguirNext(root, label, maxSteps = 40) {
  const trail = [];
  const firmas = [];
  const concluir = (outcome, extra = {}) => {
    if (outcome !== "NO-PATH-TO-DONE") for (const entry of firmas) DEMOSTRADO.set(entry, outcome);
    return { outcome, trail, ...extra };
  };
  for (let step = 0; step < maxSteps; step += 1) {
    const { item } = await getWorkItem(root, UNIT);
    if (item.status === "DONE") return concluir("DONE");
    const payload = await nextAction({ project: root });
    if (payload.blockers.some((entry) => entry.code === "NO-PATH-TO-DONE")) return concluir("NO-PATH-TO-DONE", { next: payload.next });
    if (payload.next.owner_decision) return concluir("OWNER-DECISION", { next: payload.next });
    const current = await firma(root, item, payload);
    if (DEMOSTRADO.has(current)) return concluir(DEMOSTRADO.get(current), { via: current });
    firmas.push(current);
    trail.push(payload.next.command);
    try {
      await ejecutar(root, payload.next.command);
    } catch (error) {
      throw new Error(`${label}: \`${payload.next.command}\` falló tras [${trail.slice(0, -1).join(" → ")}]: ${error.message}`);
    }
  }
  throw new Error(`${label}: ${maxSteps} pasos sin llegar a DONE: ${trail.join(" → ")}`);
}

async function vencer(root) {
  const path = join(harnessPaths(root).claims, `${UNIT}.json`);
  const claim = JSON.parse(await readFile(path, "utf8"));
  await writeFile(path, JSON.stringify({ ...claim, expires_at: new Date(Date.now() - 1000).toISOString() }), "utf8");
}

async function soltar(root) {
  const claim = await claimVivo(root);
  if (claim) await releaseClaim({ project: root, id: UNIT, claimId: claim.claim_id, owner: claim.owner });
}

/** Claim vivo escrito como lo dejaba una versión anterior, cuando `next` ya no lo pediría. */
async function claimHeredado(root, role) {
  const at = new Date();
  await writeFile(join(harnessPaths(root).claims, `${UNIT}.json`), JSON.stringify({ schema_version: "1.2.0", claim_id: `heredado-${role}`,
    work_item_id: UNIT, owner: ACTORS[role], role, write_set: ["src/**"], previous_status: "READY", acquired_at: at.toISOString(),
    heartbeat_at: at.toISOString(), expires_at: new Date(at.getTime() + 900_000).toISOString(), generation: 1 }), "utf8");
}

async function reclamar(root, role, owner = ACTORS[role]) {
  await soltar(root);
  return claimWorkItem({ project: root, id: UNIT, owner, role, ttlSeconds: 900 });
}

async function entregar(root) {
  if (!(await readCodeRun(root, UNIT).catch(() => null))) await startCodeRun({ project: root, workItemId: UNIT });
  if ((await claimVivo(root))?.role !== "developer") await reclamar(root, "developer");
  await ejecutar(root, `nilo code:run:develop --id ${UNIT}`);
}

async function auditar(root, { result = "PASS", stderr = "" } = {}) {
  if ((await claimVivo(root))?.role !== "auditor") await reclamar(root, "auditor");
  const claim = await claimVivo(root);
  return auditRound({ project: root, id: UNIT, agentId: claim.owner, claimId: claim.claim_id, delegationId: await delegar(root, claim.owner, "auditor"),
    checkResults: [result === "PASS" ? PASS_CHECK : FAIL_CHECK], runCommand: ejecuta({ exitCode: result === "PASS" && !stderr ? 0 : 1, stderr }) });
}

async function escalarRepetido(root) {
  await entregar(root); await auditar(root, { result: "FAIL" });
  await entregar(root); return auditar(root, { result: "FAIL" });
}

async function certificar(root) {
  await ejecutar(root, `nilo audit:create --id ${UNIT} --auditor-agent ${(await claimVivo(root)).owner}`);
}

/** Como lo dejaba code:run:debug --outcome COMPLETED antes de 5.11.0 (#41). */
async function completadoPorDebugger(root) {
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

async function completadoPorInfraestructura(root) {
  await entregar(root);
  await auditar(root, { result: "PASS", stderr: "ECONNREFUSED: runner no disponible" });
  await reclamar(root, "debugger");
  await openDebuggingTask({ project: root, id: UNIT });
  const claim = await claimVivo(root);
  await recordDebuggerRound({ project: root, id: UNIT, agentId: claim.owner, claimId: claim.claim_id,
    delegationId: await delegar(root, claim.owner, "debugger"), diagnosis: DIAGNOSIS, outcome: "COMPLETED" });
  await soltar(root);
}

/**
 * Estado del run y evento terminal × clase de recuperación × claim (vivo,
 * vencido, ausente, de otro rol) × recibo × riesgo que exige recibo o no.
 * Cada combinación declara a dónde tiene que llegar siguiendo sólo a `next`.
 */
const COMBINACIONES = [
  ["code DEVELOPING sin claim", "DONE", async (root) => startCodeRun({ project: root, workItemId: UNIT })],
  ["code DEVELOPING con claim de developer vivo", "DONE", async (root) => { await startCodeRun({ project: root, workItemId: UNIT }); await reclamar(root, "developer"); }],
  ["code AUDITING con claim de developer vivo (anterior a H1)", "DONE", async (root) => { await entregar(root); await claimHeredado(root, "developer"); }],
  ["code AUDITING sin claim", "DONE", async (root) => { await entregar(root); await soltar(root); }],
  ["code AUDITING con claim de auditor vencido", "DONE", async (root) => { await entregar(root); await reclamar(root, "auditor"); await vencer(root); }],
  ["code DEVELOPING tras un FAIL con claim de auditor vivo", "DONE", async (root) => { await entregar(root); await auditar(root, { result: "FAIL" }); }],
  ["code COMPLETED/audit-pass con claim de auditor vivo y sin recibo", "DONE", async (root) => { await entregar(root); await auditar(root); }],
  ["code COMPLETED/audit-pass con claim de auditor vencido y sin recibo (#40)", "DONE", async (root) => { await entregar(root); await auditar(root); await vencer(root); }],
  ["code COMPLETED/audit-pass sin claim y sin recibo (#40)", "DONE", async (root) => { await entregar(root); await auditar(root); await soltar(root); }],
  ["code COMPLETED/audit-pass con claim de orchestrator y sin recibo (#40)", "DONE", async (root) => { await entregar(root); await auditar(root); await reclamar(root, "orchestrator"); }],
  ["code COMPLETED/audit-pass con recibo y claim de auditor vivo", "DONE", async (root) => { await entregar(root); await auditar(root); await certificar(root); }],
  ["code COMPLETED/audit-pass con recibo y sin claim", "DONE", async (root) => { await entregar(root); await auditar(root); await certificar(root); await soltar(root); }],
  ["code COMPLETED/audit-pass con el candidato cambiado después del PASS", "DONE", async (root) => {
    await entregar(root); await auditar(root); await soltar(root);
    const delivered = (await readCodeRun(root, UNIT)).rounds.at(-1).developer.diff.changed_paths[0];
    await writeFile(join(root, delivered), "export const valor = 'otro candidato';\n", "utf8");
  }],
  ["code ESCALATED/REPEATED_FAILURE con claim de auditor vivo", "DONE", escalarRepetido],
  ["code ESCALATED/REPEATED_FAILURE sin claim", "DONE", async (root) => { await escalarRepetido(root); await soltar(root); }],
  ["code DEBUGGING/REPEATED_FAILURE con claim de debugger vivo", "DONE", async (root) => {
    await escalarRepetido(root); await reclamar(root, "debugger"); await openDebuggingTask({ project: root, id: UNIT }); }],
  ["code COMPLETED/debug-complete REPEATED_FAILURE sin claim y sin recibo (#41)", "DONE", completadoPorDebugger],
  ["code COMPLETED/debug-complete REPEATED_FAILURE con claim de orchestrator vencido (#41)", "DONE", async (root) => {
    await completadoPorDebugger(root); await reclamar(root, "orchestrator"); await vencer(root); }],
  ["code COMPLETED/debug-complete INFRASTRUCTURE sin claim y sin recibo", "DONE", completadoPorInfraestructura],
  ["code ESCALATED/INFRASTRUCTURE sin claim", "OWNER-DECISION", async (root) => {
    await entregar(root); await auditar(root, { result: "PASS", stderr: "ECONNREFUSED: runner no disponible" }); await soltar(root); }],
  ["code FAILED por el debugger", "OWNER-DECISION", async (root) => {
    await escalarRepetido(root); await reclamar(root, "debugger"); await openDebuggingTask({ project: root, id: UNIT });
    const claim = await claimVivo(root);
    await recordDebuggerRound({ project: root, id: UNIT, agentId: claim.owner, claimId: claim.claim_id,
      delegationId: await delegar(root, claim.owner, "debugger"), diagnosis: DIAGNOSIS, outcome: "FAILED" });
  }],
  ["general medium sin claim: no exige recibo", "DONE", async () => {}, { kind: "general", risk: "medium" }],
  ["general high sin claim: exige recibo", "DONE", async () => {}, { kind: "general", risk: "high" }],
  ["general high en AWAITING_AUDIT con claim de developer vivo", "DONE", async (root) => {
    await reclamar(root, "developer");
    await ejecutar(root, `nilo history:record --id ${UNIT} --role developer --outcome COMPLETED --agent-id ${ACTORS.developer}`);
  }, { kind: "general", risk: "high" }],
  // C3: el PASS del auditor por history:record dejaba la unit sin recibo posible
  // (NO-PATH-TO-DONE). Ahora se rechaza sin escribir y el ciclo sigue por audit:create.
  ["general high en AWAITING_AUDIT tras rechazar el PASS del auditor por history:record", "DONE", async (root) => {
    await reclamar(root, "developer");
    await ejecutar(root, `nilo history:record --id ${UNIT} --role developer --outcome COMPLETED --agent-id ${ACTORS.developer}`);
    await reclamar(root, "auditor");
    await assert.rejects(ejecutar(root, `nilo history:record --id ${UNIT} --role auditor --outcome PASS --agent-id ${ACTORS.auditor}`),
      /^Error: HISTORY-AUDITOR-PASS-REQUIRES-RECEIPT: .*nilo audit:create/);
    assert.equal((await getWorkItem(root, UNIT)).item.status, "AWAITING_AUDIT", "el rechazo no escribe nada");
  }, { kind: "general", risk: "high" }],
  ["code AWAITING_AUDIT: el PASS del auditor por history:record también se rechaza", "DONE", async (root) => {
    await entregar(root); await reclamar(root, "auditor");
    await assert.rejects(ejecutar(root, `nilo history:record --id ${UNIT} --role auditor --outcome PASS --agent-id ${ACTORS.auditor}`),
      /HISTORY-AUDITOR-PASS-REQUIRES-RECEIPT: .*code:run:audit/);
  }],
];

// En orden: la primera combinación recorre el ciclo entero y deja demostrados
// los estados por los que pasa; las siguientes heredan su destino al alcanzar
// uno de ellos.
test("siguiendo sólo a next, toda combinación llega a DONE o a una decisión del propietario", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-hasta-done-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  let index = 0;
  for (const [label, expected, build, options] of COMBINACIONES) {
    await t.test(label, async () => {
      const root = await proyecto(parent, `combinacion-${index += 1}`, options);
      await build(root);
      const result = await seguirNext(root, label);
      assert.equal(result.outcome, expected,
        `${label}: terminó en ${result.outcome}${result.next ? ` (${result.next.command})` : ""} tras [${result.trail.join(" → ")}]`);
    });
  }
});

test("un estado que ninguna regla reconoce publica NO-PATH-TO-DONE con el feedback listo, nunca un comando que falla", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-sin-camino-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, "sin-camino");
  await startCodeRun({ project: root, workItemId: UNIT });
  // PENDING es el instante entre crear el run y abrir su primera ronda: nunca se persiste.
  const path = join(harnessPaths(root).codeRuns, `${UNIT}.json`);
  const run = JSON.parse(await readFile(path, "utf8"));
  await writeFile(path, JSON.stringify({ ...run, state: "PENDING" }), "utf8");

  const payload = await nextAction({ project: root });
  const blocker = payload.blockers.find((entry) => entry.code === "NO-PATH-TO-DONE");
  assert.ok(blocker, JSON.stringify(payload.next));
  assert.equal(blocker.unit_id, UNIT);
  assert.equal(blocker.state.run_state, "PENDING");
  assert.equal(payload.next.command, blocker.command);
  const { name, flags } = parsear(payload.next.command);
  assert.equal(name, "harness:feedback");
  // El paso abre el issue tal cual lo emite next; gh y git simulados responden como el tracker.
  const tracker = async (executable, args) => executable === "git" ? { ok: true, stdout: "https://github.com/acme/consumer.git" }
    : args[1] === "create" ? { ok: true, stdout: "https://github.com/reinnillo-labs/HARNESS/issues/9" } : { ok: true, stdout: "" };
  const sent = await sendFeedback({ project: root, title: flags.title, detail: flags.detail, kind: flags.kind, unit: flags.unit, runner: tracker });
  assert.match(sent.id, /^FB-/);
  assert.equal(sent.status, "PUBLISHED");
  assert.match(flags.detail, /run_state=PENDING/);
});
