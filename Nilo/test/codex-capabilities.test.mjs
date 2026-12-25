import test from "node:test";
import assert from "node:assert/strict";
import { createDelegation, delegationLaunch, startAgentSession, declareSubagentCapability } from "#agents/agents";
import { HOST_LAUNCH } from "#agents/launch-settings";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { addAuthorizedWorkItem } from "./support/planning.mjs";
import { confirmDelegationLaunch, listDelegations } from "#agents/delegation-store";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkCliCommand } from "#cli/arguments";
import { nextAction } from "#work/next";
import { removeWorkUnit } from "#work/work-remove";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

test("nombrar el proveedor no prueba que el host permita delegar, ni abrir la sesión lo declara", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "nilo-provider-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await applyInstallPlan(await buildInstallPlan({ project: root, scm: "none" }));
  for (const provider of ["codex", "claude", "generic"]) {
    const session = await startAgentSession({ project: root, provider, sessionId: `PROV-${provider}` });
    assert.deepEqual([session.supports_subagents, session.subagent_capability.state, session.subagent_capability.source], [false, "unknown", "not_observed"], provider);
    const without = await startAgentSession({ project: root, provider, sessionId: `PROV-${provider}-sin`, withoutSubagents: true });
    assert.deepEqual([without.supports_subagents, without.subagent_capability.state], [false, "unavailable"], provider);
    // Abrir la sesión no es una vía para declarar disponibilidad sin superficie ni evidencia.
    await assert.rejects(startAgentSession({ project: root, provider, sessionId: `PROV-${provider}-con`, supportsSubagents: true }), /session:capability/);
  }
  // Una superficie de otro proveedor, o ninguna, no se acepta.
  await assert.rejects(declareSubagentCapability({ project: root, sessionId: "PROV-codex", state: "reported_available", runtime: "claude-code", evidence: ["x"] }), /runtime no verificado/);
  await assert.rejects(declareSubagentCapability({ project: root, sessionId: "PROV-generic", state: "reported_available", runtime: "collaboration", evidence: ["x"] }), /runtime no verificado/);
  await assert.rejects(declareSubagentCapability({ project: root, sessionId: "PROV-claude", state: "reported_available", evidence: ["x"] }), /runtime no verificado/);
});

test("una delegación no se anuncia lanzada sin evidencia de creación del host", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "nilo-launch-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await applyInstallPlan(await buildInstallPlan({ project: root, scm: "none" }));
  const item = await addAuthorizedWorkItem({ project: root, goal: "Implementar una unit verificable", assignedRole: "developer",
    risk: "medium", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["El resultado pasa"], tests: ["node --version"] });
  await startAgentSession({ project: root, provider: "codex", sessionId: "CAP-2" });
  const params = { project: root, sessionId: "CAP-2", id: item.id, role: "developer", agentId: "dev-1", objective: "Implementar la unit verificable" };
  await assert.rejects(createDelegation(params), /DELEGATION-BLOCKED/);
  const sessionPath = join(root, ".Nilo", "runtime", "agents", "sessions", "CAP-2.json");
  const legacy = JSON.parse(await readFile(sessionPath, "utf8"));
  delete legacy.subagent_capability;
  legacy.supports_subagents = true;
  await writeFile(sessionPath, JSON.stringify(legacy));
  await assert.rejects(createDelegation(params), /DELEGATION-BLOCKED/);
  const unknown = (await nextAction({ project: root, sessionId: "CAP-2" })).next;
  assert.match(unknown.command, /^nilo session:capability/);
  assert.match(unknown.why, /desconocida/);
  assert.equal(unknown.guide, "delegation-launch");
  await declareSubagentCapability({ project: root, sessionId: "CAP-2", state: "reported_available", runtime: "collaboration",
    evidence: ["La herramienta y las instrucciones permiten delegar"] });
  const delegation = await createDelegation(params);
  assert.equal(delegation.status, "PREPARED");
  assert.equal(delegation.dispatched_at, undefined);
  assert.equal(delegation.launch.tool, "collaboration.spawn_agent");
  assert.match(delegation.launch.arguments.message, /espera.*mensaje/i);
  assert.doesNotMatch(delegation.launch.arguments.message, /nilo claim/);
  assert.match(delegation.launch.arguments.task_name, /^[a-z0-9_]+$/);
  assert.equal("model" in delegation.launch.arguments, false);
  await assert.rejects(createDelegation({ ...params, agentId: "dev-2" }), /DELEGATION-PREPARED/);
  await assert.rejects(removeWorkUnit({ project: root, id: item.id, sessionId: "CAP-2", reason: "La unit ya no es necesaria" }), /WORK-REMOVE-REFERENCED[\s\S]*delegación/i);
  const pending = (await nextAction({ project: root, sessionId: "CAP-2" })).next;
  assert.equal(pending.command, "nilo delegation:list");
  assert.equal(pending.guide, "delegation-launch");
  assert.match(pending.why, new RegExp(delegation.delegation_id));
  await assert.rejects(confirmDelegationLaunch({ project: root, delegationId: delegation.delegation_id, sessionId: "OTRA", runtimeAgentId: "agent-1" }), /session/i);
  const launched = await confirmDelegationLaunch({ project: root, delegationId: delegation.delegation_id, sessionId: "CAP-2", runtimeAgentId: "agent-1" });
  assert.equal(launched.status, "DISPATCHED");
  assert.equal(launched.runtime_agent_id, "agent-1");
  await assert.rejects(createDelegation({ ...params, agentId: "dev-2" }), /DELEGATION-OPEN/);
  assert.equal(launched.launch_evidence.source, "caller_report");
  assert.deepEqual(launched.followup, { tool: "collaboration.followup_task",
    arguments: { target: "agent-1", message: delegation.launch_prompt } });
  const repeated = await confirmDelegationLaunch({ project: root, delegationId: delegation.delegation_id, sessionId: "CAP-2", runtimeAgentId: "agent-1" });
  assert.deepEqual(repeated.followup, launched.followup);
  await assert.rejects(confirmDelegationLaunch({ project: root, delegationId: delegation.delegation_id, sessionId: "CAP-2", runtimeAgentId: "agent-2" }), /no está preparada/);
  // Volver a delegar al mismo subagente vivo no se rechaza como duplicado (A3, 20.1.0); la nueva queda preparada.
  assert.equal((await createDelegation(params)).status, "PREPARED");
});

test("sin un contrato de host verificado no anuncia una llamada parcial de Codex", () => {
  assert.equal(delegationLaunch({ provider: "codex", model: "gpt-5.6-terra", thinking: "medium" }), null);
  assert.equal(delegationLaunch({ provider: "codex", surface: "collaboration", message: "Trabaja la unit" }), null, "sin task_name no hay llamada");
  assert.equal(delegationLaunch({ provider: "codex", surface: "claude-code", role: "developer", message: "m", description: "d" }), null);
  assert.equal(delegationLaunch({ provider: "generic", surface: "collaboration", taskName: "t", message: "m" }), null);
});

// RD6 (1.6.0): sin fork_turns, Codex copia al subagente toda la conversación de la sesión que lo lanza (39 000 a
// 46 000 tokens medidos en un proyecto real). El encargo de Nilo es autosuficiente: el subagente nace sin ella.
test("RD6: la colaboración de Codex recibe nombre, mensaje y fork_turns none, sin forzar modelo, con el contrato contrastado", () => {
  const launch = delegationLaunch({ provider: "codex", surface: "collaboration", taskName: "nilo_developer",
    message: "Trabaja la unit", model: "gpt-5.6-terra", thinking: "medium" });
  assert.deepEqual(launch, { tool: "collaboration.spawn_agent", arguments: { task_name: "nilo_developer", message: "Trabaja la unit", fork_turns: "none" } });
  for (const argument of Object.keys(launch.arguments)) assert.ok(HOST_LAUNCH.collaboration.arguments.includes(argument), `${argument} está en el contrato`);
  assert.match(HOST_LAUNCH.collaboration.verified, /^\d+\.\d+\.\d+$/, "el contrato se contrastó con una versión de Codex");
});

test("Claude sólo recibe una llamada completa en su superficie declarada", () => {
  assert.equal(delegationLaunch({ provider: "claude", role: "developer" }), null);
  assert.deepEqual(delegationLaunch({ provider: "claude", surface: "claude-code", role: "developer", model: "sonnet",
    message: "Trabaja la unit", description: "Implementar" }),
  { tool: "Agent", arguments: { subagent_type: "nilo-developer", prompt: "Trabaja la unit", description: "Implementar" } });
});

test("cada sesión inicia desconocida y conserva la procedencia de la declaración del host", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "nilo-capabilities-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await applyInstallPlan(await buildInstallPlan({ project: root }));
  const session = await startAgentSession({ project: root, provider: "codex", sessionId: "CAP-1" });
  assert.equal(session.supports_subagents, false);
  assert.equal(session.subagent_capability.state, "unknown");
  await assert.rejects(declareSubagentCapability({ project: root, sessionId: "CAP-1", state: "reported_available", runtime: "collaboration" }), /evidence/);
  const declared = await declareSubagentCapability({ project: root, sessionId: "CAP-1", state: "reported_available",
    runtime: "collaboration", evidence: ["La interfaz y las instrucciones permiten esta herramienta"] });
  assert.equal(declared.subagent_capability.state, "reported_available");
  assert.equal(declared.subagent_capability.runtime, "collaboration");
  assert.equal(declared.subagent_capability.source, "caller_report");
  const cli = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
  const output = execFileSync(process.execPath, [cli, "session:capability", "--project", root, "--session-id", "CAP-1", "--state", "unavailable"], { encoding: "utf8" });
  assert.equal(JSON.parse(output).subagent_capability.state, "unavailable");
});

test("la CLI acepta declarar y registrar la respuesta del host", () => {
  assert.deepEqual(checkCliCommand('nilo session:capability --session-id CAP-1 --state reported_available --runtime collaboration --evidence "Herramienta permitida"').errors, []);
  assert.deepEqual(checkCliCommand("nilo delegation:started --delegation-id DELEGATION --session-id CAP-1 --runtime-agent-id AGENT").errors, []);
});

test("dos sesiones simultáneas no preparan el mismo rol y unit", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "nilo-cap-race-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await applyInstallPlan(await buildInstallPlan({ project: root, scm: "none" }));
  const item = await addAuthorizedWorkItem({ project: root, goal: "Construir una unit sin duplicados", assignedRole: "developer",
    risk: "medium", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["El resultado pasa"], tests: ["node --version"] });
  for (const sessionId of ["RACE-A", "RACE-B"]) {
    await startAgentSession({ project: root, provider: "codex", sessionId });
    await declareSubagentCapability({ project: root, sessionId, state: "reported_available", runtime: "collaboration", evidence: ["Herramienta permitida"] });
  }
  const results = await Promise.allSettled(["RACE-A", "RACE-B"].map((sessionId) => createDelegation({ project: root, sessionId,
    id: item.id, role: "developer", agentId: `dev-${sessionId}`, objective: "Implementar la unit sin duplicados" })));
  assert.equal(results.filter((entry) => entry.status === "fulfilled").length, 1);
  assert.match(results.find((entry) => entry.status === "rejected").reason.message, /DELEGATION-PREPARED/);
  assert.equal((await listDelegations(root)).filter((entry) => entry.status === "PREPARED").length, 1);
});
