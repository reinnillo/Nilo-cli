import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { readJson, writeJsonAtomic } from "#core/json";
import { syncAgentIntegration } from "#agents/hooks";
import { providerStatePath } from "#agents/external-providers";
import { createDelegation, declareSubagentCapability, startAgentSession } from "#agents/agents";
import { readExternalRun, writeExternalRun } from "#agents/external-runs";
import { startRoleRun, superviseExternalRun } from "#agents/external-agents";
import { projectRoleProfile } from "#agents/model-profile";
import { credentialsHook } from "#agents/caller-identity";
import { claimHook, claimWorkItem } from "#work/claims";
import { writeDecision } from "#work/reservations";
import { readUsage } from "#runtime/usage-ledger";
import { ROLE_AGENT_ENV } from "#agents/roles";
import { addAuthorizedWorkItem } from "./support/planning.mjs";
import { fakeClis } from "./support/fake-cli.mjs";

/**
 * E2, 22.5.0: el run externo de un rol trabaja la unit como un subagente: la
 * misma delegación, claim, reserva, gate y ciclo, con el perfil del proyecto.
 */

async function fixture(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo run de rol "));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "proyecto");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Run de rol" }));
  const root = await resolveProject(created);
  await syncAgentIntegration({ project: root, apply: true });
  await writeJsonAtomic(providerStatePath(root, "claude"), { provider: "claude", account: "default", pause: null, installed: true, version: "9.9.9",
    logged_in: true, confinement: { read: "enforced", write: "instructed" }, observed_at: new Date().toISOString() });
  await addAuthorizedWorkItem({ project: root, id: "UNIT-ROL", goal: "Documentar la puesta en marcha con la otra CLI", risk: "low", assignedRole: "developer",
    readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["ok"], tests: ["node --version"] });
  const session = await startAgentSession({ project: root, provider: "codex", sessionId: "codex-principal" });
  await declareSubagentCapability({ project: root, sessionId: session.session_id, state: "reported_available", runtime: "collaboration", evidence: ["Superficie simulada en la prueba"] });
  const clis = await fakeClis(parent, ["claude"]);
  return { root, session, clis };
}

test("delegation:add lanza el developer en la otra CLI: run ligado a la delegación, en la raíz, con el perfil y el launch_prompt (E2)", async (t) => {
  const data = await fixture(t);
  const supervised = [];
  const startRun = (root, delegation, options) => startRoleRun(root, delegation, { ...options, supervise: async (where, runId) => { supervised.push(runId); } });
  const delegation = await createDelegation({ project: data.root, sessionId: data.session.session_id, id: "UNIT-ROL", role: "developer", agentId: "dev-otra-cli",
    mode: "background", objective: "Trabajar la unit en la CLI que no es la principal.", startRun });
  assert.equal(delegation.status, "DISPATCHED");
  assert.deepEqual([delegation.executor.provider, delegation.executor.surface], ["claude", "external-cli"]);
  assert.equal(delegation.launch.tool, "nilo:external-run");
  assert.deepEqual([delegation.model, delegation.effort], ["sonnet", "medium"], "el perfil del proyecto para Claude");
  assert.deepEqual(supervised, [delegation.external_run]);
  const run = await readExternalRun(data.root, delegation.external_run);
  assert.deepEqual([run.cwd, run.access, run.role_run], [".", "role", { delegation_id: delegation.delegation_id, role: "developer", agent_id: "dev-otra-cli" }]);
  // La delegación dice el aislamiento del run y de dónde sale, igual que su registro (K3, 22.8.0).
  assert.deepEqual([delegation.launch.confinement, run.confinement], ["nilo-hooks", "nilo-hooks"]);
  assert.match(delegation.launch.confinement_source, /el aislamiento que el propietario configuró en Claude; el límite son los hooks de Nilo/);
  assert.equal(run.task, delegation.launch_prompt, "trabaja como el subagente: su launch_prompt");
  assert.deepEqual(run.command.slice(0, 2), ["claude", "-p"]);
  assert.deepEqual(run.command.slice(-2), ["--model", "sonnet"]);
  const settings = JSON.parse(await readFile(join(data.root, run.command[run.command.indexOf("--settings") + 1]), "utf8"));
  assert.equal(settings.effortLevel, "medium");
});

test("EN7: un rol de Claude lanzado desde el encierro del chat trabaja sin preguntar, también reanudado; fuera, como siempre", async (t) => {
  const data = await fixture(t);
  const roleProfile = await projectRoleProfile(data.root, "claude", "developer", { risk: "low" });
  const lanza = async (delegationId, walled) => {
    const delegation = { delegation_id: delegationId, session_id: data.session.session_id, work_item_id: "UNIT-ROL", to_role: "developer", agent_id: "dev-chat", launch_prompt: "Trabaja la unit" };
    const { run_id: runId } = await startRoleRun(data.root, delegation, { provider: "claude", roleProfile, supervise: async () => {}, walled });
    const run = await readExternalRun(data.root, runId);
    return { run, settings: JSON.parse(await readFile(join(data.root, run.command[run.command.indexOf("--settings") + 1]), "utf8")) };
  };
  const dentro = await lanza("D-MURO", true);
  assert.equal(dentro.run.confinement, "chat-wall");
  const { allow, deny } = dentro.settings.permissions;
  for (const tool of ["Bash", "Read", "Edit", "Write"]) assert.ok(allow.includes(tool), tool);
  assert.ok(!allow.includes("Agent") && deny.includes("Agent") && deny.includes("Task"), "un rol no encarga trabajo a otros");
  assert.ok(deny.includes("Read(**/.env)") && deny.includes("Read(**/id_ed25519)"), "los ficheros con claves siguen negados");
  assert.deepEqual([dentro.settings.autoMemoryEnabled, dentro.settings.effortLevel], [false, "medium"]);
  // La sesión del chat recibe lo mismo, y además puede delegar: un solo dueño de las reglas.
  const { chatPermissions } = await import("#chat/provider-lines");
  assert.deepEqual(chatPermissions(true), { allow: [...allow, "Agent"], deny: deny.filter((rule) => !["Agent", "Task"].includes(rule)) });
  // Se cortó con su conversación: el que la continúa también las lleva.
  await writeExternalRun(data.root, { ...dentro.run, status: "INTERRUPTED", finished_at: new Date().toISOString() });
  const reanudado = await lanza("D-MURO", true);
  assert.equal(reanudado.run.resumed_from, dentro.run.run_id);
  assert.ok(reanudado.run.command.includes("--resume"));
  assert.deepEqual(reanudado.settings.permissions, dentro.settings.permissions);
  const fuera = await lanza("D-FUERA", false);
  assert.equal(fuera.settings.permissions, undefined);
  assert.equal(fuera.run.confinement, "nilo-hooks");
});

test("el supervisor corre la CLI con la identidad de la delegación y la cierra con su consumo una vez, con rol y delegación (E2)", async (t) => {
  const data = await fixture(t);
  const startRun = (root, delegation, options) => startRoleRun(root, delegation, { ...options, supervise: async () => {} });
  const delegation = await createDelegation({ project: data.root, sessionId: data.session.session_id, id: "UNIT-ROL", role: "developer", agentId: "dev-otra-cli",
    mode: "background", objective: "Trabajar la unit en la CLI que no es la principal.", startRun });
  const closed = await superviseExternalRun({ project: data.root, runId: delegation.external_run, env: data.clis.env });
  assert.equal(closed.status, "COMPLETED");
  const call = await readJson(data.clis.log("claude"));
  assert.equal(call.role_agent, "dev-otra-cli", "sus hooks lo reconocen como el subagente de la delegación");
  assert.equal(call.run, delegation.external_run, "y como run externo: los hooks de orquestación no actúan");
  assert.equal(call.stdin, delegation.launch_prompt);
  const usage = (await readUsage(data.root, { source: "external-run" })).filter((entry) => entry.run_id === delegation.external_run);
  assert.equal(usage.length, 1);
  assert.deepEqual([usage[0].role, usage[0].delegation_id, usage[0].unit], ["developer", delegation.delegation_id, "UNIT-ROL"]);
});

test("RD1: un run de rol terminado entrega por su delegación: ni next, ni el aviso, ni la vista, ni la unit esperan un informe; el archivado lo asienta", async (t) => {
  const { nextAction } = await import("#work/next");
  const { archiveSettledRuns, externalRunSummary, listExternalRuns, unannouncedFinishedRuns, undelivered } = await import("#agents/external-runs");
  const { unitRunsStep } = await import("#agents/external-need");
  const { projectView } = await import("#view/project-view");
  const { getWorkItem } = await import("#work/work-items");
  const data = await fixture(t);
  const startRun = (root, delegation, options) => startRoleRun(root, delegation, { ...options, supervise: async () => {} });
  const delegation = await createDelegation({ project: data.root, sessionId: data.session.session_id, id: "UNIT-ROL", role: "developer", agentId: "dev-otra-cli",
    mode: "background", objective: "Trabajar la unit en la CLI que no es la principal.", startRun });
  assert.equal("delivered_at" in await readExternalRun(data.root, delegation.external_run), false, "un run de rol no nace con un informe pendiente");
  await superviseExternalRun({ project: data.root, runId: delegation.external_run, env: data.clis.env });
  // Los registros de antes de 1.6.0 nacían con delivered_at: null; la regla los corrige sin migración, acaben como acaben.
  const legacy = [];
  for (const [index, status] of ["COMPLETED", "FAILED", "EXHAUSTED", "INTERRUPTED", "COMPLETED"].entries()) {
    const run_id = `ext-rd1${index}-abcdef`;
    legacy.push(run_id);
    await writeExternalRun(data.root, { schema_version: "1.0.0", run_id, provider: "claude", initiative_id: "fixture", work_item_id: `UNIT-VIEJA-${index}`,
      access: "role", role_run: { delegation_id: `DEL-VIEJA-${index}`, role: "developer", agent_id: `dev-viejo-${index}` },
      status, started_at: "2026-12-10T10:00:00.000Z", finished_at: "2026-12-10T10:05:00.000Z", delivered_at: null });
  }
  const runs = await listExternalRuns(data.root);
  assert.equal(runs.filter(undelivered).length, 0, "ningún run de rol terminado cuenta como pendiente de leer");
  for (const run of runs) assert.equal((await externalRunSummary(data.root, run)).delivered, undefined, `${run.run_id}: entregar no aplica a un run de rol`);

  const step = await nextAction({ project: data.root, sessionId: data.session.session_id });
  assert.equal(step.external_runs, undefined, "next no lista runs de rol terminados");
  assert.equal(step.external_finished, undefined, "ni los anuncia");
  assert.doesNotMatch(step.next.command ?? "", /external:status/, "ni pide leer un informe que no llega por ahí");
  assert.deepEqual(await unannouncedFinishedRuns(data.root), []);
  assert.equal(await unitRunsStep(data.root, { item: await getWorkItem(data.root, "UNIT-ROL") }), null, "la unit sigue por su delegación");
  const view = await projectView(data.root);
  assert.ok(view.agents.external_runs.every((entry) => entry.status === "RUNNING" || entry.delivered === undefined), "la vista no los cuenta como pendientes");

  const archived = await archiveSettledRuns(data.root, { liveUnits: new Set(["UNIT-ROL"]), liveInitiatives: new Set(["fixture"]) });
  assert.deepEqual(archived.sort(), legacy.sort(), "se asientan los de units que ya no están vivas; el de la unit viva se queda");
});

test("su protección es la de un subagente: claim ligado a su agent_id, credenciales completadas, escribe en su reserva y no fuera (E2)", async (t) => {
  const data = await fixture(t);
  const env = { [ROLE_AGENT_ENV]: "dev-otra-cli" };
  const claim = await claimWorkItem({ project: data.root, id: "UNIT-ROL", owner: "dev-otra-cli", role: "developer", ttlSeconds: 600 });
  const bound = await claimHook({ project: data.root, env, input: { hook_event_name: "PostToolUse", tool_input: { command: "nilo claim --id UNIT-ROL --owner dev-otra-cli --role developer" },
    tool_response: { stdout: JSON.stringify({ claim_id: claim.claim_id }) } } });
  assert.ok(bound.bound.length, "el claim queda ligado al agent_id del run, sin agent_id del host");
  assert.equal((await writeDecision(data.root, "docs/arranque.md", { agentId: "dev-otra-cli" })).decision, "allow");
  // La reserva de otra unit no se pisa: como a cualquier subagente, se le deniega.
  await addAuthorizedWorkItem({ project: data.root, id: "UNIT-OTRA", goal: "Otra unit con su reserva viva en src", risk: "low", assignedRole: "developer",
    readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["ok"], tests: ["node --version"] });
  await claimWorkItem({ project: data.root, id: "UNIT-OTRA", owner: "otro-dev", role: "developer", ttlSeconds: 600 });
  const denied = await writeDecision(data.root, "src/fuera.mjs", { agentId: "dev-otra-cli" });
  assert.deepEqual([denied.decision, denied.unit], ["deny", "UNIT-OTRA"]);
  const accepts = () => ["--agent-id", "--claim-id", "--delegation-id"];
  const completed = await credentialsHook({ project: data.root, env, accepts,
    input: { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "nilo verify --id UNIT-ROL" } } });
  assert.match(completed.hookSpecificOutput.updatedInput.command, /--agent-id dev-otra-cli --claim-id/);
  const gate = await readFile(join(data.root, ".Nilo", "hooks", "claude-write-gate.mjs"), "utf8");
  assert.match(gate, new RegExp(`process\\.env\\["${ROLE_AGENT_ENV}"\\]`), "el gate lee la identidad del run de su entorno");
});

test("un run de rol cortado con su sesión del proveedor se reanuda en vez de rehacerse (E2)", async (t) => {
  const data = await fixture(t);
  const startRun = (root, delegation, options) => startRoleRun(root, delegation, { ...options, supervise: async () => {} });
  const delegation = await createDelegation({ project: data.root, sessionId: data.session.session_id, id: "UNIT-ROL", role: "developer", agentId: "dev-otra-cli",
    mode: "background", objective: "Trabajar la unit en la CLI que no es la principal.", startRun });
  const first = await readExternalRun(data.root, delegation.external_run);
  await writeExternalRun(data.root, { ...first, status: "INTERRUPTED", finished_at: new Date().toISOString(), interrupted: { by: "signal", signal: "SIGTERM" } });
  const again = await startRun(data.root, delegation, { provider: "claude", roleProfile: delegation.role_profile });
  const resumed = await readExternalRun(data.root, again.run_id);
  assert.equal(resumed.resumed_from, first.run_id);
  assert.equal(resumed.command[resumed.command.indexOf("--resume") + 1], first.provider_session);
});

test("con la otra CLI en pausa el rol va al subagente con el motivo en la delegación; sin pausa, la siguiente vuelve a ella; nunca una pregunta nueva (E3)", async (t) => {
  const { recordProviderEnding } = await import("#agents/external-providers");
  const { completeDelegation } = await import("#agents/delegation-store");
  const { readHumanGate } = await import("#work/human-gate");
  const { externalRunSummary } = await import("#agents/external-runs");
  const data = await fixture(t);
  const startRun = (root, delegation, options) => startRoleRun(root, delegation, { ...options, supervise: async () => {} });
  await recordProviderEnding(data.root, { run_id: "ext-p-abc123", provider: "claude", status: "EXHAUSTED", resets_at: new Date(Date.now() + 3_600_000).toISOString() });
  const paused = await createDelegation({ project: data.root, sessionId: data.session.session_id, id: "UNIT-ROL", role: "developer", agentId: "dev-sub",
    mode: "background", objective: "Trabajar la unit mientras la otra CLI está en pausa.", startRun });
  assert.deepEqual([paused.executor.provider, paused.executor.surface], ["codex", "subagent"]);
  assert.match(paused.executor.why, /Claude está en pausa/);
  assert.equal(paused.launch.tool, "collaboration.spawn_agent", "el subagente de la sesión principal");
  await completeDelegation({ project: data.root, delegationId: paused.delegation_id, outcome: "FAILED", evidence: ["la prueba la cierra"] });

  await recordProviderEnding(data.root, { run_id: "ext-q-abc123", provider: "claude", status: "COMPLETED" });
  const back = await createDelegation({ project: data.root, sessionId: data.session.session_id, id: "UNIT-ROL", role: "developer", agentId: "dev-otra-cli",
    mode: "background", objective: "Trabajar la unit en la otra CLI de nuevo.", startRun });
  assert.deepEqual([back.executor.provider, back.executor.surface], ["claude", "external-cli"]);
  assert.deepEqual((await readHumanGate(data.root, "fixture")).questions, [], "ninguna pregunta del Human-Gate");
  const summary = await externalRunSummary(data.root, await readExternalRun(data.root, back.external_run));
  assert.deepEqual([summary.provider, summary.role, summary.agent_id, summary.delegation], ["claude", "developer", "dev-otra-cli", back.delegation_id]);
});

test("C1: dos delegaciones de rol a la vez a la otra CLI no pasan de su límite de runs externos; el rechazo dice por qué", async (t) => {
  const data = await fixture(t);
  const path = join(data.root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(path, "utf8"));
  await writeFile(path, JSON.stringify({ ...config, agent_runtime: { ...config.agent_runtime, limits: { claude: { external_runs: 1 } } } }));
  await addAuthorizedWorkItem({ project: data.root, id: "UNIT-ROL-2", goal: "Otra unit para la otra CLI a la vez", risk: "low", assignedRole: "developer",
    readSet: ["notes/**"], writeSet: ["notes/**"], acceptance: ["ok"], tests: ["node --version"] });
  const startRun = (root, delegation, options) => startRoleRun(root, delegation, { ...options, supervise: async () => {} });
  const results = await Promise.allSettled([["UNIT-ROL", "dev-1"], ["UNIT-ROL-2", "dev-2"]].map(([id, agentId]) => createDelegation({ project: data.root,
    sessionId: data.session.session_id, id, role: "developer", agentId, mode: "background", objective: "Trabajar la unit en la otra CLI a la vez.", startRun })));
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  assert.match(results.find((result) => result.status === "rejected").reason.message, /DELEGATION-ADMISSION: hay 1 runs de claude vivos y el límite es 1/);
});
