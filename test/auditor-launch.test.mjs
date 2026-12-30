import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { harnessPaths } from "#core/paths";
import { writeJsonAtomic } from "#core/json";
import { declareSubagentCapability, startAgentSession } from "#agents/agents";
import { listDelegations } from "#agents/delegation-store";
import { providerStatePath } from "#agents/external-providers";
import { startRoleRun, superviseExternalRun } from "#agents/external-agents";
import { readExternalRun, writeExternalRun } from "#agents/external-runs";
import { syncAgentIntegration } from "#agents/hooks";
import { detachedExecutor } from "#agents/role-executor";
import { launchAuditor, launchWaitingAuditors } from "#execution/auditor-launch";
import { createDelegation } from "#agents/agents";
import { absenceReport } from "#agents/relay";
import { auditBlock } from "#execution/block-audit";
import { launchDeliveredBlock, superviseBlockRun } from "#execution/block-run";
import { newBlockRunId, writeBlockRun } from "#work/block-runs";
import { blockOf } from "#work/blocks";
import { claimBlock, listClaims } from "#work/claims";
import { developerBrief, readCodeRun } from "#execution/code-run";
import { roleBrief } from "#agents/briefs";
import { recordUsage } from "#runtime/usage-ledger";
import { nextAction } from "#work/next";
import { getWorkItem } from "#work/work-items";
import { ACTORS, PASS_CHECK, UNIT, delegar, ejecuta, entregar, gitIn, proyecto } from "./support/code-cycle.mjs";
import { fakeClis } from "./support/fake-cli.mjs";

/**
 * El auditor de lo de riesgo alto lo lanza Nilo (VF5, 1.7.0): a un subagente sólo
 * lo arranca su sesión, y con ella ocupada o cerrada la entrega esperaba horas.
 * Corre como run de una CLI, firmado por la sesión que delegó la unit.
 */

const CERRADA = "sesion-cerrada";

/** Una entrega de riesgo alto cuya sesión ya no está: nunca declaró que pueda crear subagentes. */
async function entregada(t, { config = null } = {}) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-auditor-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, "riesgo", { risk: "high" });
  if (config) await configurar(root, config);
  await syncAgentIntegration({ project: root, apply: true });
  await writeJsonAtomic(providerStatePath(root, "claude"), { provider: "claude", account: "default", pause: null, installed: true, version: "9.9.9",
    logged_in: true, confinement: { read: "enforced", write: "instructed" }, observed_at: new Date().toISOString() });
  await startAgentSession({ project: root, provider: "claude", sessionId: CERRADA });
  await entregar(root);
  const delegationId = await delegar(root, ACTORS.developer, "developer");
  const path = join(harnessPaths(root).agents, "delegations", `${delegationId}.json`);
  await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, "utf8")), session_id: CERRADA }));
  const { env } = await fakeClis(parent, ["claude"]);
  const startRun = (where, delegation, options) => startRoleRun(where, delegation, { ...options, supervise: async () => {} });
  const auditor = (options) => launchAuditor({ ...options, startRun });
  const detach = async () => {};
  /** Lo que lanza la entrega: primero su prueba (JU2, 1.8.4) y, al cerrarse ella, el auditor. */
  const lanzar = async ({ runCommand = ejecuta(), real = false } = {}) => {
    const first = await launchDeliveredBlock({ project: root, unit: UNIT, delegationId, env, detach, auditor });
    if (!first.check) return first;
    const checked = await superviseBlockRun({ project: root, runId: first.check.run_id, env, detach, auditor, ...(real ? {} : { runCommand }) });
    return { ...first, checked, ...checked.following };
  };
  return { root, env, auditor, detach, delegationId, lanzar, block: (await blockOf(root, UNIT)).ref };
}

async function configurar(root, change) {
  const path = join(root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(path, "utf8"));
  await writeFile(path, `${JSON.stringify({ ...config, ...change, agent_runtime: { ...config.agent_runtime, ...change.agent_runtime } }, null, 2)}\n`, "utf8");
}

/** Lo que `next` propone a una sesión abierta que sí puede delegar. */
async function siguiente(root) {
  await startAgentSession({ project: root, provider: "claude", sessionId: "sesion-abierta" });
  await declareSubagentCapability({ project: root, sessionId: "sesion-abierta", state: "reported_available", runtime: "claude-code", evidence: ["Superficie simulada en la prueba"] });
  return (await nextAction({ project: root, sessionId: "sesion-abierta" })).next;
}

const auditores = async (root) => (await listDelegations(root)).filter((entry) => entry.to_role === "auditor");

test("VF5: con la sesión cerrada, una entrega de riesgo alto llega a su veredicto", async (t) => {
  const { root, block, lanzar } = await entregada(t);
  const { launched, auditor } = await lanzar();
  assert.equal(launched, false, "la aceptación no cierra lo de riesgo alto");
  assert.equal(auditor.launched, true, auditor.reason);
  const [delegation] = await auditores(root);
  assert.deepEqual([delegation.session_id, delegation.status, delegation.executor.surface, delegation.work_item_ids], [CERRADA, "DISPATCHED", "external-cli", [UNIT]]);
  const run = await readExternalRun(root, auditor.run_id);
  assert.deepEqual([run.provider, run.role_run.role, run.task], ["claude", "auditor", delegation.launch_prompt]);
  // Mientras vive, nadie propone otro.
  const { next } = await nextAction({ project: root });
  assert.equal(next.command, `nilo external:status --run ${run.run_id} --wait`);
  assert.doesNotMatch(JSON.stringify(next), /delegation:add/);
  // Lo que hace el auditor en su proceso.
  const claim = await claimBlock({ project: root, block, owner: delegation.agent_id, role: "auditor", ttlSeconds: 900 });
  const verdict = await auditBlock({ project: root, block, agentId: delegation.agent_id, claimId: claim.claim_id, delegationId: delegation.delegation_id,
    checkResults: [{ unit: UNIT, ...PASS_CHECK }], runCommand: ejecuta() });
  assert.equal(verdict.verdict, "PASS");
  assert.equal((await getWorkItem(root, UNIT)).item.status, "DONE");
  assert.match(gitIn(root, ["log", "--format=%B", "-1"]), new RegExp(UNIT));
  assert.equal((await auditores(root))[0].status, "COMPLETED");
});

const AUDITA = async (root, block, delegation, { check = PASS_CHECK, runCommand }) => {
  const claim = await claimBlock({ project: root, block, owner: delegation.agent_id, role: "auditor", ttlSeconds: 900 });
  return auditBlock({ project: root, block, agentId: delegation.agent_id, claimId: claim.claim_id, delegationId: delegation.delegation_id,
    checkResults: [{ unit: UNIT, ...check }], runCommand });
};
/** Corre la aceptación apuntando cada vez; las validaciones del proyecto no cuentan. */
const contada = (veces, resultado = { exit_code: 0, stdout: "12 pruebas en verde", stderr: "" }) => async ({ label }) => {
  if (label.startsWith("validation:")) return { exit_code: 0, stdout: "", stderr: "" };
  veces.push(label);
  return typeof resultado === "function" ? resultado(label) : resultado;
};

test("JU2: la prueba corre antes de llamar al auditor, él recibe el resultado y su juicio no la repite", async (t) => {
  const { root, block, lanzar } = await entregada(t);
  const veces = [];
  const { launched, check, checked, auditor } = await lanzar({ runCommand: contada(veces) });
  assert.deepEqual([launched, check.launched, check.units], [false, true, [UNIT]]);
  assert.deepEqual([checked.status, checked.verdict, veces], ["COMPLETED", null, ["acceptance"]]);
  assert.equal((await getWorkItem(root, UNIT)).item.status, "AWAITING_AUDIT", "un verde no aprueba nada: sólo da paso al auditor");
  assert.equal(auditor.launched, true, auditor.reason);
  const brief = await roleBrief({ project: root, role: "auditor", id: UNIT });
  assert.equal(brief.acceptance_run.exit_code, 0);
  assert.match(brief.acceptance_run.output_tail, /12 pruebas en verde/);
  assert.match(await readFile(join(root, brief.acceptance_run.output_file), "utf8"), /12 pruebas en verde/, "y dónde leerla entera, también en verde");
  const [delegation] = await auditores(root);
  const verdict = await AUDITA(root, block, delegation, { runCommand: contada(veces) });
  assert.equal(verdict.verdict, "PASS");
  assert.deepEqual(veces, ["acceptance"], "una vez por entrega");
  assert.equal((await readCodeRun(root, UNIT)).rounds[0].audit.commands[0].exit_code, 0);
});

test("JU2: con la ejecución de verdad, la prueba corre con el permiso justo y el auditor recibe su salida", async (t) => {
  const { root, lanzar } = await entregada(t);
  const { checked, auditor } = await lanzar({ real: true });
  assert.deepEqual([checked.status, checked.error], ["COMPLETED", undefined]);
  assert.equal(auditor.launched, true, auditor.reason);
  const { acceptance_run: vista } = await roleBrief({ project: root, role: "auditor", id: UNIT });
  assert.equal(vista.exit_code, 0);
  assert.match(vista.output_tail, /^v\d+/, "lo que imprimió node --version");
});

test("JU2: si algo cambió desde que se probó, el juicio la vuelve a correr", async (t) => {
  const { root, block, lanzar } = await entregada(t);
  const veces = [];
  await lanzar({ runCommand: contada(veces) });
  await writeFile(join(root, "otro.txt"), "de otra tarea\n");
  gitIn(root, ["add", "otro.txt"]); gitIn(root, ["commit", "-qm", "otra tarea"]);
  const [delegation] = await auditores(root);
  assert.equal((await AUDITA(root, block, delegation, { runCommand: contada(veces) })).verdict, "PASS");
  assert.deepEqual(veces, ["acceptance", "acceptance"]);
});

test("JU2: un rojo de la tarea la devuelve a quien la hizo sin gastar un auditor; uno que ya estaba le llega a él", async (t) => {
  const suyo = await entregada(t);
  const culpa = await suyo.lanzar({ runCommand: contada([], (label) => ({ exit_code: label === "acceptance:base" ? 0 : 1, stdout: "", stderr: "TypeError: normalizar" })) });
  assert.equal(culpa.checked.verdict, "FAIL");
  assert.equal(culpa.auditor, undefined);
  assert.deepEqual(await auditores(suyo.root), []);
  const run = await readCodeRun(suyo.root, UNIT);
  assert.deepEqual([run.state, run.round, run.rounds[0].audit.judged_by], ["DEVELOPING", 2, "acceptance"]);
  assert.match((await developerBrief({ project: suyo.root, id: UNIT })).prompt, /TypeError: normalizar/);
  assert.deepEqual(await listClaims(suyo.root), []);

  const antiguo = await entregada(t);
  const { auditor } = await antiguo.lanzar({ runCommand: contada([], { exit_code: 1, stdout: "", stderr: "rota de antes" }) });
  assert.equal(auditor.launched, true, auditor.reason);
  assert.equal((await roleBrief({ project: antiguo.root, role: "auditor", id: UNIT })).acceptance_run.comparison, "PREEXISTENTE");
});

test("JU2: si a la copia le falta algo sin guardar, el bloque espera sin gastar un auditor", async (t) => {
  const falta = await entregada(t);
  await writeFile(join(falta.root, "falta.json"), "{}\n");
  const { checked, auditor } = await falta.lanzar({ runCommand: async ({ tree }) => ({ exit_code: existsSync(join(tree, "falta.json")) ? 0 : 254, stdout: "", stderr: "" }) });
  assert.deepEqual([checked.verdict, checked.result.blocked_by, auditor], ["BLOCKED", "unsaved", undefined]);
  assert.deepEqual(await listClaims(falta.root), []);
});

test("JU2: si la prueba no se pudo correr, el auditor sale igual y la corre su juicio; el de una sesión no nota nada", async (t) => {
  const { root, block, lanzar } = await entregada(t);
  const { checked, auditor } = await lanzar({ runCommand: async () => { throw new Error("no hay espacio"); } });
  assert.equal(checked.status, "FAILED");
  assert.equal(auditor.launched, true, auditor.reason);
  const veces = [];
  const [delegation] = await auditores(root);
  assert.equal((await AUDITA(root, block, delegation, { runCommand: contada(veces) })).verdict, "PASS");
  assert.deepEqual(veces, ["acceptance"]);
});

test("VF5: dos entregas a la vez no lanzan dos auditores para la misma unit, ni otra después", async (t) => {
  const { root, lanzar } = await entregada(t);
  const results = await Promise.all([lanzar(), lanzar()]);
  assert.equal(results.filter((entry) => entry.auditor?.launched).length, 1);
  assert.equal((await lanzar()).auditor, undefined);
  assert.equal((await auditores(root)).length, 1);
});

test("VF5: con el tope lleno, sin presupuesto o con la cuenta en pausa no se lanza, y next lo propone con el motivo", async (t) => {
  const vivo = { schema_version: "1.0.0", run_id: "ext-vivo-abcdef", provider: "claude", account: "default", initiative_id: "otra", access: "read", status: "RUNNING" };
  const casos = [
    [{ agent_runtime: { limits: { claude: { external_runs: 1 } } } }, /runs de claude vivos y el límite es 1/, async (root) => {
      const now = new Date().toISOString();
      await writeExternalRun(root, { ...vivo, started_at: now, heartbeat_at: now });
    }],
    // El presupuesto cuenta aunque la sesión sea atendida: a este auditor nadie lo pidió.
    [{ agent_runtime: { budget: { claude: { tokens_per_window: 1000 } } } }, /presupuesto|tokens/, async (root) => recordUsage(root, { source: "external-run", provider: "claude", account: "default",
      run_id: "ext-gasto-abcdef", tokens: { input: 5000 }, ending: "COMPLETED", started_at: new Date().toISOString() })],
    [null, /en pausa/, async (root) => writeJsonAtomic(providerStatePath(root, "claude"), { provider: "claude", account: "default", installed: true, version: "9.9.9", logged_in: true,
      confinement: { read: "enforced", write: "instructed" }, observed_at: new Date().toISOString(),
      pause: { reason: "EXHAUSTED", since: new Date().toISOString(), until: new Date(Date.now() + 3_600_000).toISOString() } })],
  ];
  for (const [config, motivo, preparar] of casos) {
    const { root, lanzar } = await entregada(t, { config });
    await preparar(root);
    const { auditor } = await lanzar();
    assert.equal(auditor.launched, false);
    assert.match(auditor.reason, motivo);
    assert.deepEqual(await auditores(root), [], "un rechazo no deja una delegación");
    // La sesión que sí puede delegar lo hace como siempre, y sabe por qué Nilo no.
    const next = await siguiente(root);
    assert.match(next.command, /delegation:add .*--role auditor/);
    assert.match(next.why, /Nilo no lo lanza solo/);
    assert.match(next.why, motivo);
  }
});

test("VF5: un auditor cuyo run termina sin veredicto no se espera: next lo vuelve a encargar", async (t) => {
  const { root, env, lanzar } = await entregada(t);
  const { auditor } = await lanzar();
  const run = await superviseExternalRun({ project: root, runId: auditor.run_id, env });
  assert.equal(run.status, "COMPLETED");
  assert.equal((await lanzar()).auditor, undefined, "una entrega no reintenta sola un auditor caído");
  const next = await siguiente(root);
  assert.match(next.command, new RegExp(`delegation:add .*--role auditor --agent-id ${auditor.agent_id}`));
  assert.match(next.why, new RegExp(`${auditor.run_id}.* terminó COMPLETED sin veredicto`));
});

test("VF5: al cerrarse un run del bloque se lanza el auditor de lo que quedó listo mientras juzgaba", async (t) => {
  const { root, block, auditor } = await entregada(t);
  const runId = newBlockRunId();
  const at = new Date().toISOString();
  await writeBlockRun(root, { schema_version: "1.0.0", run_id: runId, kind: "accept", block, units: ["UNIT-HERMANA"], status: "RUNNING", started_at: at, heartbeat_at: at,
    requested_by: { session_id: CERRADA }, claim_id: null });
  const closed = await superviseBlockRun({ project: root, runId, runCommand: ejecuta(), env: {}, detach: async () => {}, auditor });
  // Lo que llegó mientras juzgaba tampoco se ha probado: primero su prueba, y con ella su auditor (JU2, 1.8.4).
  assert.equal(closed.following?.check?.launched, true, JSON.stringify(closed));
  const checked = await superviseBlockRun({ project: root, runId: closed.following.check.run_id, runCommand: ejecuta(), env: {}, detach: async () => {}, auditor });
  assert.equal(checked.following?.auditor?.launched, true, JSON.stringify(checked));
  assert.equal((await auditores(root)).length, 1);
});

test("VF5: corre en la CLI que eligió el propietario, sin caer a otra, y no en un sandbox que no deja commitear", async (t) => {
  const { root } = await entregada(t);
  const quien = (principal) => detachedExecutor(root, { role: "auditor", principal });
  assert.equal((await quien("claude")).provider, "claude", "la principal, como proceso");
  const codex = await quien("codex");
  assert.equal(codex.provider, null, "no cae a Claude: el propietario no lo eligió para auditar");
  assert.match(codex.why, /Codex/);
  await configurar(root, { external: { confinement: "restricted" } });
  assert.match((await quien("codex")).why, /no puede commitear/);
  assert.equal((await quien("claude")).provider, "claude", "Claude no corre en un sandbox");
});

/** Marca la sesión que firmó la unit como desatendida, como la deja `wake`. */
async function sinPropietario(root, sessionId) {
  const path = join(harnessPaths(root).agents, "sessions", `${sessionId}.json`);
  await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, "utf8")), unattended: "una-prueba-abcdef",
    subagent_capability: { state: "reported_available", runtime: "claude-code" } }));
}

test("RA1: sin el propietario, lo delicado sin sitio para su auditor espera, y al volver el sitio se lanza solo", async (t) => {
  const { root, block, env, auditor } = await entregada(t, { config: { agent_runtime: { limits: { claude: { external_runs: 1 } } } } });
  await sinPropietario(root, CERRADA);
  const at = new Date().toISOString();
  const ocupado = { schema_version: "1.0.0", run_id: "ext-vivo-abcdef", provider: "claude", account: "default", initiative_id: "otra", access: "read", status: "RUNNING", started_at: at, heartbeat_at: at };
  await writeExternalRun(root, ocupado);
  const encargar = () => createDelegation({ project: root, sessionId: CERRADA, block, role: "auditor", agentId: "auditor-dentro", objective: "Juzgar lo entregado del bloque",
    env, startRun: (where, delegation, options) => startRoleRun(where, delegation, { ...options, supervise: async () => {} }) });

  const { next } = await nextAction({ project: root, sessionId: CERRADA, unattended: true });
  assert.equal(next.cause.code, "auditor-unavailable");
  assert.match(next.why, /runs de claude vivos y el límite es 1/);
  assert.doesNotMatch(JSON.stringify(next), /delegation:add/);
  await assert.rejects(encargar(), /runs de claude vivos|DELEGATION-A/, "tampoco lo delega dentro de ella a mano");
  assert.deepEqual(await auditores(root), []);
  const [initiative] = block.split("/");
  const reintentar = (scope) => launchWaitingAuditors(root, { scope, env, launch: auditor });
  assert.equal((await reintentar([initiative]))[0].launched, false);
  // Con él delante nada cambia: la sesión atendida puede delegarlo.
  assert.match((await siguiente(root)).command, /delegation:add .*--role auditor/);

  await writeExternalRun(root, { ...ocupado, status: "COMPLETED", finished_at: new Date().toISOString() });
  assert.deepEqual(await reintentar(["otra-lista"]), [], "sólo lo que el propietario autorizó");
  const [lanzado] = await reintentar([initiative]);
  assert.equal(lanzado.launched, true, lanzado.reason);
  assert.deepEqual(await reintentar([initiative]), [], "una vez lanzado no se lanza otro");
  const [delegation] = await auditores(root);
  assert.deepEqual([delegation.session_id, delegation.executor.surface], [CERRADA, "external-cli"]);

  const claim = await claimBlock({ project: root, block, owner: delegation.agent_id, role: "auditor", ttlSeconds: 900 });
  await auditBlock({ project: root, block, agentId: delegation.agent_id, claimId: claim.claim_id, delegationId: delegation.delegation_id,
    checkResults: [{ unit: UNIT, ...PASS_CHECK }], runCommand: ejecuta() });
  const [aprobada, ...resto] = (await absenceReport({ project: root })).risky_approved;
  assert.deepEqual(resto, []);
  assert.deepEqual([aprobada.unit, aprobada.risk, aprobada.auditor, aprobada.own_process, aprobada.provider], [UNIT, "high", delegation.agent_id, true, "claude"]);
  assert.match(aprobada.commit, /^[0-9a-f]{40}$/);
});

test("RA1: con sitio, el auditor que encarga una sesión desatendida corre en su propio proceso", async (t) => {
  const { root, block, env } = await entregada(t);
  await sinPropietario(root, CERRADA);
  const { next } = await nextAction({ project: root, sessionId: CERRADA, unattended: true });
  assert.match(next.command, /delegation:add .*--role auditor/);
  assert.equal(next.delegation.executor.surface, "external-cli");
  const delegation = await createDelegation({ project: root, sessionId: CERRADA, block, role: "auditor", agentId: "auditor-aparte", objective: "Juzgar lo entregado del bloque", env,
    startRun: (where, entry, options) => startRoleRun(where, entry, { ...options, supervise: async () => {} }) });
  assert.deepEqual([delegation.status, delegation.executor.surface], ["DISPATCHED", "external-cli"]);
});
