import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { createDelegation, sessionHook } from "#agents/agents";
import { completeCredentials, credentialsHook } from "#agents/caller-identity";
import { bindClaim, claimHook, claimPlanningContext, claimWorkItem } from "#work/claims";
import { acceptedFlags, usageEntries } from "#cli/cli";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

/**
 * Credenciales resueltas (S2, 14.0.0): un PreToolUse sobre Bash completa
 * `--agent-id`, `--claim-id`, `--delegation-id` y `--planning-context` de un
 * comando de Nilo desde el claim vivo ligado al `agent_id` que llama. Sólo flags
 * ausentes (o con el marcador de `next`), nunca un comando que no es de Nilo.
 */

process.env.NILO_HOME = join(tmpdir(), `nilo-home-credentials-${process.pid}`);

const UNIT = "UNIT-CRED";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "nilo-credentials-"));
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Credenciales", docsProfile: "minimal" }));
  await addAuthorizedWorkItem({ project: root, id: UNIT, goal: "Unit para probar las credenciales resueltas", risk: "medium",
    readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["ok"], tests: ["node --version"], assignedRole: "planner" });
  await sessionHook({ project: root, host: "claude", input: { hook_event_name: "SessionStart", session_id: "S-CRED" } });
  const delegation = await createDelegation({ project: root, sessionId: "S-CRED", id: UNIT, role: "planner", agentId: "pl-1",
    mode: "sequential", objective: "Trabajar la unit de las credenciales." });
  const claim = await claimWorkItem({ project: root, id: UNIT, owner: "pl-1", role: "planner", ttlSeconds: 600 });
  await bindClaim({ project: root, claimId: claim.claim_id, agentId: "ag-claude-1" });
  return { root, claim, delegation, cleanup: () => rm(root, { recursive: true, force: true }) };
}

const hook = (root, command, extra = {}) => credentialsHook({ project: root, accepts: acceptedFlags,
  input: { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command, description: "probar" }, ...extra } });

test("completa los flags ausentes de un comando de Nilo con el claim y la delegación del agent_id", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const output = await hook(data.root, `nilo history:record --id ${UNIT} --role planner --outcome COMPLETED`, { agent_id: "ag-claude-1" });
  assert.equal(output.hookSpecificOutput.permissionDecision, "allow");
  assert.deepEqual(output.hookSpecificOutput.updatedInput, { command: `nilo history:record --id ${UNIT} --role planner --outcome COMPLETED --agent-id pl-1`,
    description: "probar" }, "reescribe el comando entero y conserva el resto de la entrada");

  const full = await completeCredentials({ project: data.root, command: `nilo code:run:develop --id ${UNIT} --response r.json`, agentId: "ag-claude-1", accepts: acceptedFlags });
  assert.equal(full.command, `nilo code:run:develop --id ${UNIT} --response r.json --agent-id pl-1 --claim-id ${data.claim.claim_id} --delegation-id ${data.delegation.delegation_id}`);
  // Un flag que el modelo ya pasó no se toca; el marcador de next sí se rellena, en su sitio.
  const given = await completeCredentials({ project: data.root, agentId: "ag-claude-1", accepts: acceptedFlags,
    command: `nilo code:run:develop --id ${UNIT} --agent-id otro --claim-id UUID --response "mi respuesta.json"` });
  assert.equal(given.command, `nilo code:run:develop --id ${UNIT} --agent-id otro --claim-id ${data.claim.claim_id} --response "mi respuesta.json" --delegation-id ${data.delegation.delegation_id}`);
  assert.deepEqual(given.filled, ["--claim-id", "--delegation-id"]);
});

test("cada comando que actúa con un claim recibe el suyo: la lista sale de la ayuda", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const withClaim = [...new Set(usageEntries().filter((entry) => entry.syntax.includes("--claim-id")).map((entry) => entry.name))];
  assert.ok(withClaim.length > 10);
  for (const name of withClaim) {
    const completed = await completeCredentials({ project: data.root, command: `nilo ${name} --id ${UNIT}`, agentId: "ag-claude-1", accepts: acceptedFlags });
    assert.match(completed?.command ?? "", new RegExp(`--claim-id ${data.claim.claim_id}`), name);
    for (const flag of ["--agent-id", "--delegation-id"]) {
      assert.equal(completed.command.includes(flag), acceptedFlags(name).includes(flag), `${name} ${flag}`);
    }
  }
});

test("no toca lo que no es un comando simple de Nilo, ni a quien no tiene claim ligado", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const agent = { agent_id: "ag-claude-1" };
  for (const command of ["git status", `echo nilo code:run:develop --id ${UNIT}`, `nilo code:run:develop --id ${UNIT} && rm -rf docs`,
    `nilo code:run:develop --id ${UNIT} | tee x`, `nilo code:run:develop --id $(cat id)`, "nilo next", `nilo claim --id ${UNIT} --owner pl-1 --role planner`,
    `nilo delegation:add --session-id S-CRED --id ${UNIT} --role developer --agent-id dev-2 --objective "otra cosa"`]) {
    assert.deepEqual(await hook(data.root, command, agent), {}, command);
  }
  assert.deepEqual(await hook(data.root, `nilo code:run:develop --id ${UNIT}`, { agent_id: "ag-sin-claim" }), {});
  assert.deepEqual(await hook(data.root, `nilo code:run:develop --id ${UNIT}`, { ...agent, tool_name: "Read" }), {});
});

test("en la sesión principal completa el --session-id de delegation:add con la sesión que abrió el hook", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const command = `nilo delegation:add --id ${UNIT} --role planner --agent-id pl-2 --objective "Seguir con la unit"`;
  const output = await hook(data.root, command, { session_id: "S-CRED" });
  assert.equal(output.hookSpecificOutput.updatedInput.command, `${command} --session-id S-CRED`);
  assert.deepEqual(await hook(data.root, command, { session_id: "S-DESCONOCIDA" }), {}, "una sesión que Nilo no abrió no se inventa");
  assert.deepEqual(await hook(data.root, `nilo code:run:develop --id ${UNIT}`, { session_id: "S-CRED" }), {}, "sin agent_id no hay claim que leer");
});

// F1 (15.0.0): el orchestrator escribe la unit de un pedido suelto con su sesión como autoridad.
test("en la sesión principal completa el --session-id de work:add, work:update y work:remove, salvo si ya traen al planner", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  for (const command of ["nilo work:add --from unit.json", `nilo work:update --id ${UNIT} --from cambio.json --reason "Ajustar la unit suelta"`,
    `nilo work:remove --id ${UNIT} --reason "Ya no hace falta la unit"`]) {
    const output = await hook(data.root, command, { session_id: "S-CRED" });
    assert.equal(output.hookSpecificOutput.updatedInput.command, `${command} --session-id S-CRED`, command);
  }
  assert.deepEqual(await hook(data.root, "nilo work:add --from unit.json --agent-id pl-1 --claim-id C --delegation-id D", { session_id: "S-CRED" }), {},
    "un comando con las credenciales del planner ya tiene autor");
  assert.deepEqual(await hook(data.root, "nilo next", { session_id: "S-CRED" }), {}, "next no se firma");
});

test("el planner queda ligado al reclamar su contexto, y sus comandos de planificación se completan", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const delegation = await createDelegation({ project: data.root, sessionId: "S-CRED", planningContext: "otra-iniciativa", role: "planner",
    agentId: "pl-plan", mode: "sequential", objective: "Planificar la otra iniciativa." });
  assert.match(delegation.launch_prompt, /reclama el contexto tú: `nilo claim:planning --planning-context otra-iniciativa --owner pl-plan`/);
  const planning = await claimPlanningContext({ project: data.root, planningContext: "otra-iniciativa", owner: "pl-plan" });
  const bound = await claimHook({ project: data.root, input: { hook_event_name: "PostToolUse", agent_id: "ag-planner",
    tool_input: { command: "nilo claim:planning --planning-context otra-iniciativa --owner pl-plan" }, tool_response: { stdout: JSON.stringify(planning) } } });
  assert.deepEqual(bound.bound, ["otra-iniciativa"]);
  const completed = await completeCredentials({ project: data.root, command: "nilo work:add --from unit.json", agentId: "ag-planner", accepts: acceptedFlags });
  assert.equal(completed.command, `nilo work:add --from unit.json --agent-id pl-plan --claim-id ${planning.claim_id} `
    + `--delegation-id ${delegation.delegation_id} --planning-context otra-iniciativa`);
});

test("la integración instala el hook, que sólo arranca la CLI ante un comando de Nilo", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const local = JSON.parse(await readFile(join(data.root, ".claude", "settings.local.json"), "utf8"));
  assert.ok(local.hooks.PreToolUse.some((entry) => entry.matcher === "Bash" && entry.hooks[0].command.includes("claude-credential-hook.mjs")));
  const run = (command) => execFileSync(process.execPath, [join(data.root, ".Nilo", "hooks", "claude-credential-hook.mjs")], { encoding: "utf8",
    input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", agent_id: "ag-claude-1", tool_input: { command } }) });
  assert.equal(run("git status"), "");
  const output = JSON.parse(run(`nilo history:record --id ${UNIT} --role planner --outcome COMPLETED`));
  assert.match(output.hookSpecificOutput.updatedInput.command, / --agent-id pl-1$/);
});
