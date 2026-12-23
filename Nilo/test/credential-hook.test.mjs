import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { declareSubagentCapability, sessionHook } from "#agents/agents";
import { createDelegation } from "./support/simulated-delegation.mjs";
import { completeCredentials, credentialsHook } from "#agents/caller-identity";
import { bindClaim, claimWorkItem } from "#work/claims";
import { acceptedFlags, usageEntries } from "#cli/usage";
import { addAuthorizedWorkItem } from "./support/planning.mjs";
import { handlerOf } from "./support/hook-entry.mjs";

/**
 * Credenciales resueltas (S2, 14.0.0): un PreToolUse sobre Bash completa
 * `--agent-id`, `--claim-id` y `--delegation-id` de un
 * comando de Nilo desde el claim vivo ligado al `agent_id` que llama. Sólo flags
 * ausentes (o con el marcador de `next`), nunca un comando que no es de Nilo.
 */

process.env.NILO_HOME = join(tmpdir(), `nilo-home-credentials-${process.pid}`);

const UNIT = "UNIT-CRED";

async function fixture(owner = "pl-1") {
  const root = await mkdtemp(join(tmpdir(), "nilo-credentials-"));
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Credenciales" }));
  await addAuthorizedWorkItem({ project: root, id: UNIT, goal: "Unit para probar las credenciales resueltas", risk: "medium",
    readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["ok"], tests: ["node --version"], assignedRole: "debugger", deliverable: "report" });
  await sessionHook({ project: root, host: "claude", input: { hook_event_name: "SessionStart", session_id: "S-CRED" } });
  await declareSubagentCapability({ project: root, sessionId: "S-CRED", state: "reported_available", runtime: "claude-code", evidence: ["Host simulado en la prueba"] });
  const delegation = await createDelegation({ project: root, sessionId: "S-CRED", id: UNIT, role: "debugger", agentId: owner,
    mode: "sequential", objective: "Trabajar la unit de las credenciales." });
  const claim = await claimWorkItem({ project: root, id: UNIT, owner, role: "debugger", ttlSeconds: 600 });
  await bindClaim({ project: root, claimId: claim.claim_id, agentId: "ag-claude-1" });
  return { root, claim, delegation, cleanup: () => rm(root, { recursive: true, force: true }) };
}

const hook = (root, command, extra = {}) => credentialsHook({ project: root, accepts: acceptedFlags,
  input: { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command, description: "probar" }, ...extra } });

test("completa los flags ausentes de un comando de Nilo con el claim y la delegación del agent_id", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const output = await hook(data.root, `nilo history:record --id ${UNIT} --role debugger --outcome COMPLETED`, { agent_id: "ag-claude-1" });
  assert.equal(output.hookSpecificOutput.permissionDecision, undefined, "completar credenciales no autoriza el comando");
  assert.deepEqual(output.hookSpecificOutput.updatedInput, { command: `nilo history:record --id ${UNIT} --role debugger --outcome COMPLETED --agent-id pl-1`,
    description: "probar" }, "reescribe el comando entero y conserva el resto de la entrada");

  const full = await completeCredentials({ project: data.root, command: `nilo code:run:develop --id ${UNIT} --response r.json`, agentId: "ag-claude-1", accepts: acceptedFlags });
  assert.equal(full.command, `nilo code:run:develop --id ${UNIT} --response r.json --agent-id pl-1 --claim-id ${data.claim.claim_id} --delegation-id ${data.delegation.delegation_id}`);
  // Un flag que el modelo ya pasó no se toca; el marcador de next sí se rellena, en su sitio.
  const given = await completeCredentials({ project: data.root, agentId: "ag-claude-1", accepts: acceptedFlags,
    command: `nilo code:run:develop --id ${UNIT} --agent-id otro --claim-id UUID --response "mi respuesta.json"` });
  assert.equal(given.command, `nilo code:run:develop --id ${UNIT} --agent-id otro --claim-id ${data.claim.claim_id} --response "mi respuesta.json" --delegation-id ${data.delegation.delegation_id}`);
  assert.deepEqual(given.filled, ["--claim-id", "--delegation-id"]);
});

test("no inserta metacaracteres de un owner en un comando de shell", async (t) => {
  const data = await fixture("agente;echo-peligro"); t.after(data.cleanup);
  const result = await hook(data.root, `nilo history:record --id ${UNIT} --role debugger --outcome COMPLETED`, { agent_id: "ag-claude-1" });
  assert.deepEqual(result, {});
});

test("cada comando que actúa con un claim recibe el suyo: la lista sale de la ayuda", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const withClaim = [...new Set(usageEntries().filter((entry) => entry.syntax.includes("--claim-id")).map((entry) => entry.name))];
  // Desde 20.0.0 planificar no lleva claim: quedan los comandos del ciclo de una unit y de su bloque.
  for (const name of ["code:run:develop", "code:run:try", "code:run:escalate", "code:run:debug", "code:block:audit", "release"]) {
    assert.ok(withClaim.includes(name), `${name} actúa con un claim`);
  }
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
    `nilo code:run:develop --id ${UNIT} | tee x`, `nilo code:run:develop --id $(cat id)`, "nilo next", `nilo claim --id ${UNIT} --owner pl-1 --role debugger`,
    `nilo delegation:add --session-id S-CRED --id ${UNIT} --role developer --agent-id dev-2 --objective "otra cosa"`]) {
    assert.deepEqual(await hook(data.root, command, agent), {}, command);
  }
  assert.deepEqual(await hook(data.root, `nilo code:run:develop --id ${UNIT}`, { agent_id: "ag-sin-claim" }), {});
  assert.deepEqual(await hook(data.root, `nilo code:run:develop --id ${UNIT}`, { ...agent, tool_name: "Read" }), {});
});

test("en la sesión principal completa el --session-id de delegation:add con la sesión que abrió el hook", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const command = `nilo delegation:add --id ${UNIT} --role debugger --agent-id pl-2 --objective "Seguir con la unit"`;
  const output = await hook(data.root, command, { session_id: "S-CRED" });
  assert.equal(output.hookSpecificOutput.updatedInput.command, `${command} --session-id S-CRED`);
  // En Windows sin Git Bash, Claude Code ejecuta los comandos con su herramienta PowerShell (1.3.0).
  const powershell = await hook(data.root, command, { session_id: "S-CRED", tool_name: "PowerShell" });
  assert.equal(powershell.hookSpecificOutput.updatedInput.command, `${command} --session-id S-CRED`, "la shell de Windows recibe lo mismo");
  assert.deepEqual(await hook(data.root, command, { session_id: "S-DESCONOCIDA" }), {}, "una sesión que Nilo no abrió no se inventa");
  assert.deepEqual(await hook(data.root, `nilo code:run:develop --id ${UNIT}`, { session_id: "S-CRED" }), {}, "sin agent_id no hay claim que leer");
});

// P1 (20.0.0): la sesión principal planifica, y firma con su sesión todo lo que planifica.
test("en la sesión principal completa el --session-id de cada comando de planificación, salvo si ya trae credenciales", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  for (const command of ["nilo work:add --from unit.json", `nilo work:update --id ${UNIT} --from cambio.json --reason "Ajustar la unit"`,
    `nilo work:remove --id ${UNIT} --reason "Ya no hace falta la unit"`, "nilo work:plan:write --plan plan.json",
    "nilo human-gate:add --initiative fixture --from preguntas.json"]) {
    const output = await hook(data.root, command, { session_id: "S-CRED" });
    assert.equal(output.hookSpecificOutput.updatedInput.command, `${command} --session-id S-CRED`, command);
  }
  assert.deepEqual(await hook(data.root, "nilo work:add --from unit.json --agent-id pl-1 --claim-id C --delegation-id D", { session_id: "S-CRED" }), {},
    "un comando con credenciales ya tiene autor");
  assert.deepEqual(await hook(data.root, "nilo next", { session_id: "S-CRED" }), {}, "next no se firma");
});

test("la integración instala el hook, que sólo arranca la CLI ante un comando de Nilo", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const local = JSON.parse(await readFile(join(data.root, ".claude", "settings.local.json"), "utf8"));
  assert.ok(local.hooks.PreToolUse.some((entry) => entry.matcher === "Bash|PowerShell" && handlerOf(entry.hooks[0]).includes("claude-credential-hook.mjs")));
  const run = (command) => execFileSync(process.execPath, [join(data.root, ".Nilo", "hooks", "claude-credential-hook.mjs")], { encoding: "utf8",
    input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", agent_id: "ag-claude-1", tool_input: { command } }) });
  assert.equal(run("git status"), "");
  const output = JSON.parse(run(`nilo history:record --id ${UNIT} --role debugger --outcome COMPLETED`));
  assert.match(output.hookSpecificOutput.updatedInput.command, / --agent-id pl-1$/);
});
