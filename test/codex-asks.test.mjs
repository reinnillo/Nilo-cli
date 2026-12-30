import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { openOrchestratorSession } from "#agents/agents";
import { afterTool } from "#agents/codex-after";
import { currentTurn } from "#agents/codex-host";
import { permissionRequest } from "#agents/codex-permission";
import { CODEX_RULES } from "#agents/codex-rules";
import { EXTERNAL_ENV } from "#agents/roles";
import { quotedIds } from "#agents/caller-identity";
import { gateOutput } from "#agents/tool-policy";
import { CHAT_ENV, UNATTENDED_ENV } from "#autonomy/machine";
import { acceptedFlags } from "#cli/usage";
import { askedOrder, askedOrderId, namesAskedOrder, runAskedOrder } from "#execution/asked-order";
import { PROJECT_GATE, answerHumanGate, listHumanGates } from "#work/human-gate";
import { proyecto } from "./support/code-cycle.mjs";

/** CD2 (1.8.6): Codex pregunta en su ventana lo que Claude Code pregunta en la suya, y usa Nilo sin pasos de más. */
const NILO_BIN = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));

async function fixture(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-codex-asks-"));
  t.after(() => rm(parent, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const root = await proyecto(parent, "proyecto");
  const env = { ...process.env, NILO_HOME: join(parent, "nilo-home") };
  for (const name of [EXTERNAL_ENV, UNATTENDED_ENV, CHAT_ENV]) delete env[name];
  let count = 0;
  /** El registro de una conversación de Codex: su versión, cuándo nació y con qué permisos corre el turno. */
  const conversation = async ({ version = "0.180.0", born = Date.now() + 60_000, turn = {} } = {}) => {
    const path = join(parent, `rollout-${count += 1}.jsonl`);
    const line = (type, payload) => `${JSON.stringify({ type, payload })}\n`;
    await writeFile(path, line("session_meta", { id: "c-1", cli_version: version, timestamp: new Date(born).toISOString() })
      + line("turn_context", { approval_policy: "never" }) + line("response_item", { text: "x".repeat(300_000) })
      + line("turn_context", { approval_policy: "on-request", approvals_reviewer: "user", ...turn }) + line("response_item", { text: "ñ".repeat(200_000) }));
    return path;
  };
  const input = (command, transcript, more = {}) => ({ hook_event_name: "PreToolUse", session_id: "c-1", tool_name: "Bash", tool_input: { command }, cwd: root, permission_mode: "default", transcript_path: transcript, ...more });
  const gate = async (command, transcript, more, extra = {}) => (await gateOutput(root, input(command, transcript, more), { host: "codex", env: { ...env, ...extra }, accepts: acceptedFlags }))?.hookSpecificOutput ?? null;
  const pending = async () => (await listHumanGates({ project: root, initiative: PROJECT_GATE })).pending;
  const ask = (command, transcript) => permissionRequest({ env, input: { ...input(command, transcript), hook_event_name: "PermissionRequest" } });
  return { parent, root, env, conversation, input, gate, pending, ask };
}

test("una orden delicada se cambia por la que la pregunta, se lee entera y con sus claves tapadas, y no abre otra pregunta aparte", async (t) => {
  const data = await fixture(t);
  const transcript = await data.conversation();
  assert.equal((await currentTurn(transcript)).approval_policy, "on-request", "manda el último turno, aunque haya mucho detrás");
  const said = await data.gate(`GH_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789 npm publish --tag "la 'nueva'"`, transcript);
  assert.equal(said.permissionDecision, "allow");
  assert.ok(askedOrderId(said.updatedInput.command), said.updatedInput.command);
  assert.match(said.updatedInput.command, /npm publish --tag ″la ′nueva′″'$/);
  assert.doesNotMatch(said.updatedInput.command, /ghp_abc/);
  assert.equal(await data.pending(), 0);
  assert.equal((await data.gate("cat .env.production", transcript)).permissionDecision, "deny", "leer claves se niega siempre");
  assert.equal(await data.gate("git status", transcript), null);
});

test("sin la seguridad de que Codex le preguntará al propietario, todo sigue como antes: se niega y se pide aparte", async (t) => {
  const data = await fixture(t);
  const good = await data.conversation();
  const cases = {
    "aprobación never": [await data.conversation({ turn: { approval_policy: "never" } }), { permission_mode: "bypassPermissions" }],
    "el turno dice never aunque la entrada no": [await data.conversation({ turn: { approval_policy: "never" } })],
    "contesta otro modelo": [await data.conversation({ turn: { approvals_reviewer: "auto_review" } })],
    "reglas a medias": [await data.conversation({ turn: { approval_policy: { granular: { rules: false } } } })],
    "un Codex antiguo": [await data.conversation({ version: "0.158.0" })],
    "sin registro": [null],
    "nació antes que las reglas": [await data.conversation({ born: Date.now() - 3_600_000 })],
    "un turno de chat": [good, {}, { [CHAT_ENV]: "c" }],
  };
  for (const [name, [transcript, more, env]] of Object.entries(cases)) {
    const said = await data.gate("npm publish", transcript, more, env);
    assert.equal(said.permissionDecision, "deny", name);
    assert.match(said.permissionDecisionReason, /human-gate:list/, name);
  }
  assert.equal(await data.pending(), 1);
  for (const env of [{ [UNATTENDED_ENV]: "u" }, { [EXTERNAL_ENV]: "ext-1" }]) assert.equal((await data.gate("npm unpublish x", good, {}, env)).permissionDecision, "deny");
  assert.equal(await data.pending(), 1, "lo desatendido y el run de un rol no preguntan");
  // El sí que ya dio aparte vale aquí también: no se le pregunta otra vez.
  const [{ questions }] = (await listHumanGates({ project: data.root, initiative: PROJECT_GATE })).initiatives;
  await answerHumanGate({ project: data.root, initiative: PROJECT_GATE, questionId: questions[0].id, choice: "Autorizar" });
  assert.equal(await data.gate("npm publish", good), null);
  assert.equal((await data.gate("npm publish", good)).permissionDecision, "allow", "gastado, se pregunta en su ventana");
  assert.match((await data.gate(`npm publish ${"x".repeat(1_600)}`, good)).permissionDecisionReason, /human-gate:list/, "lo que no se leería entero se pide aparte");
  await writeFile(join(data.root, ...CODEX_RULES.split("/")), "# otra cosa\n");
  assert.equal((await data.gate("npm deprecate x", good)).permissionDecision, "deny", "sin la regla correría sin preguntar");
});

test("con el sí corre la original, una vez, en su carpeta y con su código de salida", async (t) => {
  const data = await fixture(t);
  const remote = join(data.parent, "remoto.git");
  const git = (...args) => { const run = spawnSync("git", args, { cwd: data.root, encoding: "utf8" }); assert.equal(run.status, 0, run.stderr); return run.stdout.trim(); };
  git("init", "-q", "--bare", remote); git("remote", "add", "lejos", remote);
  const { updatedInput } = await data.gate("git push --force lejos HEAD:refs/heads/principal", await data.conversation());
  const id = askedOrderId(updatedInput.command);
  const run = () => spawnSync(process.execPath, [NILO_BIN, "delicate:run", id, "texto", "--que", "no cuenta"], { cwd: data.root, encoding: "utf8", env: data.env });
  const transcript = await data.conversation();
  assert.match(run().stderr, /DELICATE-UNASKED/, "Codex la lanzó sin preguntar: no se hace");
  assert.throws(() => git("--git-dir", remote, "rev-parse", "--verify", "principal"));
  assert.match((await data.gate("git push --force lejos HEAD:refs/heads/principal", transcript)).permissionDecisionReason, /human-gate:list/, "y desde entonces el permiso se pide aparte");
  await rm(join(data.env.NILO_HOME, "delicate-orders"), { recursive: true });
  await data.gate("git push --force lejos HEAD:refs/heads/principal", transcript);
  assert.deepEqual(await data.ask(updatedInput.command, transcript), {}, "pregunta Codex");
  await data.gate("git push --force lejos HEAD:refs/heads/principal", transcript);
  assert.match(run().stderr, /DELICATE-UNASKED/, "haberla preguntado antes no vale para ahora");
  await rm(join(data.env.NILO_HOME, "delicate-orders"), { recursive: true });
  await data.gate("git push --force lejos HEAD:refs/heads/principal", transcript);
  await data.ask(updatedInput.command, transcript);
  assert.equal(run().status, 0);
  assert.equal(git("--git-dir", remote, "rev-parse", "principal"), git("rev-parse", "HEAD"));
  const again = run();
  assert.notEqual(again.status, 0);
  assert.match(again.stderr, /DELICATE-SPENT/);
  assert.deepEqual(await readdir(join(data.env.NILO_HOME, "delicate-orders")), [], "la orden no queda guardada");
  const failing = await data.gate("git push --force no-existe HEAD", transcript);
  await data.ask(failing.updatedInput.command, transcript);
  assert.notEqual(await runAskedOrder(askedOrderId(failing.updatedInput.command), { env: data.env, stdio: "ignore" }), 0);
  await assert.rejects(runAskedOrder("../x", { env: data.env }), /DELICATE-UNKNOWN/);
});

test("escrita a mano se niega, en los dos programas y de cualquier forma", async (t) => {
  const data = await fixture(t);
  const transcript = await data.conversation();
  const { updatedInput } = await data.gate("npm publish", transcript);
  for (const command of [updatedInput.command, `cd . && ${updatedInput.command}`, "node /x/bin/nilo.mjs delicate:run o123456789abcdef", "nilo.cmd  delicate:run x"]) {
    assert.ok(namesAskedOrder(command), command);
    for (const host of ["codex", "claude"]) {
      const said = await gateOutput(data.root, data.input(command, transcript), { host, env: data.env });
      assert.match(said.hookSpecificOutput.permissionDecisionReason, /DELICATE-HANDWRITTEN/, `${host}: ${command}`);
    }
  }
});

test("aprobada y frenada por el encierro: se dice, se apunta, y la repetición no se pregunta otra vez", async (t) => {
  const data = await fixture(t);
  const transcript = await data.conversation();
  const order = (await data.gate("npm publish", transcript)).updatedInput.command;
  const id = askedOrderId(order);
  const ask = (command) => data.ask(command, transcript);
  assert.deepEqual(await ask(order), {}, "sin contestar, pregunta Codex");
  let output = "";
  const after = (command, response) => afterTool({ root: data.root, env: data.env, input: { ...data.input(command, transcript), hook_event_name: "PostToolUse", tool_response: response } });
  const move = async () => { throw Object.assign(new Error("EPERM"), { code: "EPERM" }); };
  assert.equal(await runAskedOrder(id, { env: data.env, move, say: (text) => { output += text; } }), 1);
  assert.match(output, /require_escalated/);
  await after(order, "Rejected");
  assert.deepEqual(await ask(order), {}, "que no corriera no es un sí");
  await after(`echo ${order}`, output);
  assert.deepEqual(await ask(order), {}, "tampoco un eco de su aviso");
  await after(order, output);
  assert.equal((await data.gate("npm publish", transcript)).updatedInput.command, order, "la misma orden es la misma pregunta");
  await assert.rejects(runAskedOrder(id, { env: data.env, stdio: "ignore" }), /DELICATE-UNASKED/, "tampoco un sí anterior se salta la pregunta");
  await rm(join(data.env.NILO_HOME, "delicate-orders"), { recursive: true });
  await data.gate("npm publish", transcript); await ask(order); await after(order, output); await data.gate("npm publish", transcript);
  assert.deepEqual(await ask(order), { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } });
  assert.deepEqual(await ask((await data.gate("npm publish --tag otra", transcript)).updatedInput.command), {}, "otra parecida se pregunta");
  assert.deepEqual(await ask(`${order}; npm publish`), {});
  assert.deepEqual(await ask("git add -A"), {});
  const path = join(data.env.NILO_HOME, "delicate-orders", `${id}.json`);
  await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, "utf8")), approved_at: new Date(Date.now() - 3_600_000).toISOString() }));
  assert.deepEqual(await ask(order), {}, "un sí viejo caduca");
});

test("la orden que se enseña llega como un solo argumento en la shell de esta máquina, lleve lo que lleve", async (t) => {
  const data = await fixture(t);
  const printer = join(data.parent, "args.mjs");
  await writeFile(printer, "console.log(JSON.stringify(process.argv.slice(2)))");
  for (const command of [`psql -c "drop table 'x'; select \`1\`" && echo $HOME`, "rm -rf ../a\nrm -rf ../b", "echo “uno” ‘dos’ & del %PATH% | x", "npm publish # nota $(whoami)"]) {
    const asked = await askedOrder(command, { cwd: data.root, env: data.env });
    assert.ok(askedOrderId(asked), asked);
    const line = asked.replace(/^nilo /, process.platform === "win32" ? `& '${process.execPath}' '${printer}' ` : `'${process.execPath}' '${printer}' `);
    const run = process.platform === "win32" ? spawnSync("powershell", ["-NoProfile", "-Command", line], { encoding: "utf8" }) : spawnSync("/bin/sh", ["-c", line], { encoding: "utf8" });
    const given = JSON.parse(run.stdout);
    assert.equal(given.length, 3, run.stdout + run.stderr);
    assert.deepEqual(given.slice(0, 2), ["delicate:run", askedOrderId(asked)]);
    assert.doesNotMatch(asked.split("'")[0], /\s\d/, "con una palabra que empieza por cifra, Codex en Windows no aplicaría la regla");
  }
});

test("el hook completa la sesión de una orden de Nilo donde Codex deja cambiarla, y donde no, no dice nada", async (t) => {
  const data = await fixture(t);
  await openOrchestratorSession({ project: data.root, provider: "codex", sessionId: "c-1", env: { ...data.env, CODEX_HOME: data.parent } });
  const now = await data.conversation();
  for (const command of ["nilo session:purpose work", "nilo work:quick --goal x"]) {
    assert.deepEqual(await data.gate(command, now), { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: { command: `${command} --session-id c-1` } });
    assert.equal(await data.gate(command, await data.conversation({ version: "0.158.0" })), null);
  }
  assert.equal(await data.gate("nilo next", now), null, "la que no firma nadie se queda como está");
  // En Windows, Codex no aplica ninguna regla a una orden con una palabra como un id de sesión suelto.
  assert.equal(quotedIds("nilo next --session-id 01a2c875-6905-7de3 --goal 'x 1a' --n 30 --v 1.8.6"), "nilo next --session-id '01a2c875-6905-7de3' --goal 'x 1a' --n 30 --v 1.8.6");
  for (const plain of ["nilo next --session-id '01a2-x'", "nilo next --id UNIT-1A", "git show 1a2b3c", "nilo next 1a && ls"]) assert.equal(quotedIds(plain), null, plain);
  if (process.platform === "win32") assert.equal((await data.gate("nilo next --session-id 01a2c875-x", now)).updatedInput.command, "nilo next --session-id '01a2c875-x'");
  assert.equal(await data.gate("nilo session:purpose work && ls", now), null);
});

test("una sesión de Codex nace pudiendo repartir, salvo que su configuración quite la herramienta", async (t) => {
  const data = await fixture(t);
  const home = join(data.parent, "codex-home");
  await mkdir(home);
  const env = { ...data.env, CODEX_HOME: home };
  let count = 0;
  const capability = async (user, project = "") => {
    await writeFile(join(home, "config.toml"), user);
    await writeFile(join(data.root, ".codex", "config.toml"), project);
    const { supports_subagents: supports, subagent_capability: seen } = await openOrchestratorSession({ project: data.root, provider: "codex", sessionId: `r-${count += 1}`, env });
    return [supports, seen.state, seen.runtime];
  };
  const yes = [true, "assumed_available", "collaboration"];
  const no = [false, "unavailable", null];
  assert.deepEqual(await capability(""), yes);
  assert.deepEqual(await capability("[features]\nmulti_agent = false\n"), no);
  assert.deepEqual(await capability("[agents]\nenabled = false\n"), no);
  assert.deepEqual(await capability("[features]\nmulti_agent = false\nmulti_agent_v2 = true\n"), yes);
  assert.deepEqual(await capability("[agents]\nenabled = false\n\n[features.multi_agent_v2]\nenabled = true\n"), yes);
  assert.deepEqual(await capability("[features]\nmulti_agent = false\n", "[features]\nmulti_agent = true\n"), yes, "la del proyecto manda");
});
