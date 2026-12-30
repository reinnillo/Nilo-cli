import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { listDelegations } from "#agents/delegation-store";
import { observeHookTrust } from "#agents/hook-trust";
import { readSubagentMetrics } from "#runtime/subagent-metrics";
import { UNIT } from "./support/code-cycle.mjs";
import { patches, realCodex, says, uses, withoutCodex } from "./support/real-codex.mjs";

/** CD1, CD3, CD2, HK1 y HK2 (1.8.6) recorridos con el Codex de verdad y un modelo falso. */

const pushed = ({ remote }, branch) => spawnSync("git", ["--git-dir", remote, "rev-parse", "--verify", "-q", branch], { encoding: "utf8" }).status === 0;
const escalate = { sandbox_permissions: "require_escalated", justification: "Hace falta salir del encierro" };

test("sin aprobar los hooks, Codex trabaja sin ellos y Nilo lo dice; aprobados, confirma que protegen", { skip: withoutCodex }, async (t) => {
  const bare = await realCodex(t, { approve: false });
  assert.deepEqual([(await observeHookTrust(bare.root, "codex", { env: bare.env })).hooks, (await observeHookTrust(bare.root, "codex", { env: bare.env })).verified], ["untrusted", true]);
  assert.match((await bare.run("nilo session:list")).output, /NILO-CODEX-UNPROTECTED/);
  assert.doesNotMatch((await bare.run("nilo session:list")).output, /NILO-CODEX-UNPROTECTED/);
});

test("aprobados, Codex pregunta la orden delicada entera y la hace una vez", { skip: withoutCodex }, async (t) => {
  const codex = await realCodex(t);
  assert.match((await observeHookTrust(codex.root, "codex", { env: codex.env })).why, /^protegido/);
  const { output, asked } = await codex.run("git push --force lejos \"HEAD:refs/heads/uno\"");
  assert.equal(asked.length, 1, output);
  assert.match(asked[0].command, /git push --force lejos ″HEAD:refs\/heads\/uno″/);
  assert.match(asked[0].reason, /Nilo: /);
  assert.ok(pushed(codex, "uno"), output);
  assert.doesNotMatch(output, /NILO-CODEX-UNPROTECTED/);
  const purpose = await codex.run("nilo session:purpose work");
  assert.match(purpose.output, new RegExp(`exited with code 0[^]*"session_id": ?"${codex.thread}"`), "la sesión la pone el hook");
  assert.equal(purpose.asked.length, 0);
});

test("con un no, la orden delicada no se hace, y volver a intentarla vuelve a preguntar", { skip: withoutCodex }, async (t) => {
  const codex = await realCodex(t, { answer: "decline" });
  for (let time = 0; time < 2; time += 1) assert.equal((await codex.run("git push --force lejos HEAD:refs/heads/dos")).asked.length, 1);
  assert.equal(pushed(codex, "dos"), false);
});

test("con la aprobación en never nadie pregunta: lo corriente corre y lo delicado se pide aparte", { skip: withoutCodex }, async (t) => {
  const codex = await realCodex(t, { approval: "never" });
  const commit = await codex.run("git commit --allow-empty -m prueba");
  assert.match(commit.output, /exited with code 0/, commit.output);
  const push = await codex.run("git push --force lejos HEAD:refs/heads/tres");
  assert.match(push.output, /human-gate:list/);
  assert.equal(pushed(codex, "tres"), false);
});

/** Codex encerrado en el proyecto, o `null`, con la prueba omitida, donde su encierro no arranca (en Linux, sin espacios de usuario). */
async function enclosed(t) {
  const codex = await realCodex(t, { sandbox: "workspace-write" });
  if (/exited with code 0/.test((await codex.run("echo hola")).output)) return codex;
  t.skip("el encierro de Codex no arranca en este equipo");
  return null;
}

test("encerrado en el proyecto, Nilo escribe lo suyo, y git dice cómo pedir permiso y con el sí se hace", { skip: withoutCodex }, async (t) => {
  const codex = await enclosed(t);
  if (!codex) return;
  const outside = await codex.run("nilo language es");
  assert.match(outside.output, /exited with code 0/, outside.output);
  assert.equal(outside.asked.length, 0);
  const commit = await codex.run("git commit --allow-empty -m prueba");
  assert.match(commit.said, /require_escalated/, commit.output);
  const allowed = await codex.run("git commit --allow-empty -m prueba", escalate);
  assert.deepEqual([allowed.asked.length, /exited with code 0/.test(allowed.output)], [1, true], allowed.output);
});

test("encerrado en el proyecto, la orden delicada que se aprobó no se pregunta dos veces", { skip: withoutCodex }, async (t) => {
  const codex = await enclosed(t);
  if (!codex) return;
  const first = await codex.run("git push --force lejos HEAD:refs/heads/cuatro");
  assert.equal(first.asked.length, 1);
  assert.match(first.output, /require_escalated/);
  assert.equal(pushed(codex, "cuatro"), false);
  const second = await codex.run("git push --force lejos HEAD:refs/heads/cuatro", escalate);
  assert.equal(second.asked.length, 0, "ya dijo que sí");
  assert.ok(pushed(codex, "cuatro"), second.output);
});

const states = (input) => [...JSON.stringify(input).matchAll(/<nilo-(?:state|summary)(?: changed=)?/g)].length;

test("Codex recibe el estado al abrir y tras compactar, y en un mensaje sin cambios no lo recibe otra vez", { skip: withoutCodex }, async (t) => {
  const codex = await realCodex(t);
  const opened = await codex.turn(says("hola"));
  assert.equal(states(opened), 1, "al abrir, una vez y el de su sesión");
  assert.doesNotMatch(JSON.stringify(opened), /Identificar la sesión/);
  // El segundo mensaje trae la primera medida de su ventana; desde ahí, sin cambios, nada.
  const second = states(await codex.turn(says("ya medido")));
  assert.equal(states(await codex.turn(says("nada nuevo"))), second);
  await codex.compact();
  const after = await codex.turn(says("sigo"));
  assert.equal(states(after), 1, "la conversación resumida vuelve a tenerlo, una vez");
  assert.match(JSON.stringify(after), new RegExp(`--session-id ${codex.thread}`));
});

for (const [version, config, spawnIn, given] of [
  ["la de hoy", "[features]\nmulti_agent_v2 = true\n", "collaboration", ({ arguments: launch }) => launch],
  ["la anterior", "", "multi_agent_v1", ({ arguments: { message } }) => ({ message })],
]) {
  test(`un agente que abre Codex con su herramienta (${version}) queda ligado a su encargo, escribe en su parte y su consumo consta; otro no escribe`, { skip: withoutCodex }, async (t) => {
    const codex = await realCodex(t, { config });
    const settings = join(codex.root, ".Nilo", "config.json");
    const document = JSON.parse(await readFile(settings, "utf8"));
    await writeFile(settings, JSON.stringify({ ...document, agent_runtime: { ...document.agent_runtime, roles: { ...document.agent_runtime?.roles, developer: { executor: "principal" } } } }));
    await codex.run("nilo session:purpose work");
    const added = await codex.run(`nilo delegation:add --id ${UNIT} --role developer --agent-id dev-1 --objective "Implementar la unit con su contrato"`);
    const [delegation] = await listDelegations(codex.root);
    assert.ok(delegation, added.output);
    const until = async (ready) => { for (const end = Date.now() + 180_000; !await ready() && Date.now() < end;) await new Promise((resolve) => { setTimeout(resolve, 100); }); };
    // El otro lo intenta con la reserva tomada, y quien la tiene no termina hasta entonces.
    const other = { about: "ENCARGO-AJENO", steps: [async () => { await until(() => existsSync(join(codex.root, "src", "propio.mjs"))); return patch("src/ajeno.mjs"); }] };
    const patch = (path) => patches(`*** Begin Patch\n*** Add File: ${path}\n+export default 1;\n*** End Patch`);
    codex.agents.push({ about: JSON.stringify(delegation.launch_prompt.slice(0, 60)).slice(1, -1), steps: [uses("exec_command", { cmd: `nilo claim --id ${UNIT} --owner dev-1 --role developer`, yield_time_ms: 30_000 }), patch("src/propio.mjs"),
      async () => { await until(() => JSON.stringify(other.seen?.at(-1) ?? "").includes("custom_tool_call_output")); return says("hecho"); }] }, other);
    await codex.turn(uses("spawn_agent", given(delegation.launch), { namespace: spawnIn }), uses("spawn_agent", { message: "ENCARGO-AJENO", ...(spawnIn === "collaboration" ? { task_name: "otra_cosa", fork_turns: "none" } : {}) }, { namespace: spawnIn }));
    const ended = async () => (await readSubagentMetrics(codex.root)).filter((entry) => entry.provider === "codex");
    await until(async () => (await ended()).length === 2);
    const [bound] = await listDelegations(codex.root);
    assert.match(bound.runtime_agent_id ?? "", /^[0-9a-f-]{36}$/, JSON.stringify(bound.launch_evidence));
    assert.deepEqual([existsSync(join(codex.root, "src", "propio.mjs")), existsSync(join(codex.root, "src", "ajeno.mjs"))], [true, false], JSON.stringify(codex.agents.map((agent) => agent.seen?.slice(-2))));
    const spent = (await ended()).find((entry) => entry.agent_id === bound.runtime_agent_id);
    assert.deepEqual([spent.delegation_id, spent.unit, spent.tokens.input > 0], [delegation.delegation_id, UNIT, true]);
  });
}
