import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { EXTERNAL_ACCESS, EXTERNAL_AGENTS, EXTERNAL_PROVIDERS, detectExternalAgent, externalInvocation, listExternalAgents, runExternalAgent } from "#agents/external-agents";
import { EXTERNAL_MARKER } from "#agents/roles";
import { harnessArea } from "#work/harness-areas";
import { listExternalRuns } from "#agents/external-runs";
import { readProviderState } from "#agents/external-providers";
import { startAgentSession } from "#agents/agents";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { exists, resolveProject } from "#core/paths";
import { AUTHORIZE, answerQuestions, readHumanGate, requireExternalConsent } from "#work/human-gate";
import { addAuthorizedWorkItem } from "./support/planning.mjs";
import { fakeClis } from "./support/fake-cli.mjs";

async function scratch(t) {
  const directory = await mkdtemp(join(tmpdir(), "nilo external "));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

/** Un proyecto instalado con una initiative (`fixture`) y la sesión de orchestrator `S-1` del proveedor dado. */
async function externalProject(t, provider = "claude") {
  const directory = await scratch(t);
  const created = join(directory, "proyecto");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "External" }));
  const git = (args) => execFileSync("git", args, { cwd: created, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git(["init"]); git(["config", "user.email", "x@e.invalid"]); git(["config", "user.name", "X"]);
  git(["add", "."]); git(["commit", "-m", "baseline"]);
  const root = await resolveProject(created);
  await addAuthorizedWorkItem({ project: root, id: "UNIT-UI", goal: "Pantalla de inicio con su imagen", risk: "medium",
    readSet: ["src/ui/**"], writeSet: ["src/ui/**"], acceptance: ["ok"], tests: ["node --version"] });
  await startAgentSession({ project: root, provider, sessionId: "S-1" });
  return { root, directory, ...(await fakeClis(directory, ["codex", "claude"])) };
}

test("external:list dice, con la sesión, cuál es su propio proveedor y, con la initiative, el permiso de cada uno", async (t) => {
  const data = await externalProject(t, "claude");
  await requireExternalConsent(data.root, "fixture", { provider: "codex", name: "Codex" }).catch(() => {});
  await answerQuestions(data.root, "fixture", [{ question_id: "Q-001", choice: AUTHORIZE }]);
  await requireExternalConsent(data.root, "fixture", { provider: "gemini", name: "Gemini" }).catch(() => {});
  const listed = await listExternalAgents({ project: data.root, sessionId: "S-1", initiative: "fixture", env: data.env });
  assert.equal(listed.session_provider, "claude");
  assert.equal(listed.initiative_id, "fixture");
  const by = Object.fromEntries(listed.agents.map((agent) => [agent.provider, agent]));
  assert.deepEqual(Object.keys(by), EXTERNAL_PROVIDERS);
  assert.equal(by.claude.own_provider, true);
  assert.equal(by.codex.own_provider, false);
  assert.equal(by.codex.installed, true);
  assert.equal(by.gemini.installed, false);
  assert.deepEqual(by.codex.consent, { state: "granted", question_id: "Q-001" });
  assert.deepEqual(by.gemini.consent, { state: "pending", question_id: "Q-002" });
  assert.deepEqual(by.claude.consent, { state: "not_asked" });
  assert.deepEqual(by.codex.confinement, { read: "enforced", write: "enforced" });
  assert.match(by.codex.strengths, /imágenes/);
  // Sin sesión ni initiative, sólo lo observado.
  const bare = await listExternalAgents({ project: data.root, env: data.env });
  assert.equal(Object.hasOwn(bare.agents[0], "own_provider"), false);
  assert.equal(Object.hasOwn(bare.agents[0], "consent"), false);
  await assert.rejects(listExternalAgents({ project: data.root, sessionId: "S-x", env: data.env }), /EXTERNAL-SESSION-REQUIRED/);
});

test("una CLI instalada se observa con su versión; una ausente sale no instalada con el motivo", async (t) => {
  const directory = await scratch(t);
  const { env } = await fakeClis(directory, ["codex", "claude"]);
  assert.deepEqual(await detectExternalAgent("codex", { env }), { provider: "codex", installed: true, version: "codex-fake 9.9.9",
    confinement: { read: "enforced", write: "enforced" }, confinement_check: { status: "enforced", command: "codex sandbox -- node --version" } });
  assert.deepEqual(await detectExternalAgent("claude", { env }), { provider: "claude", installed: true, version: "claude-fake 9.9.9",
    confinement: { read: "enforced", write: "instructed" } });
  const missing = await detectExternalAgent("gemini", { env });
  assert.equal(missing.installed, false);
  assert.equal(missing.version, null);
  assert.match(missing.reason, /gemini/);
  await assert.rejects(async () => detectExternalAgent("copilot", { env }), /EXTERNAL-AGENT-UNKNOWN/);
});

test("el aislamiento por sandbox se observa: si no arranca, external:list lo dice y external:run no lanza: pide en un lote correr sin él y el permiso del proveedor (#97)", async (t) => {
  const data = await externalProject(t, "claude");
  const broken = { ...data.env, FAKE_CLI_SANDBOX_EXIT: "1" };
  const observed = await detectExternalAgent("codex", { env: broken });
  assert.equal(observed.installed, true);
  assert.deepEqual(observed.confinement, { read: "unavailable", write: "unavailable" });
  assert.equal(observed.confinement_check.status, "unavailable");
  assert.match(observed.confinement_check.reason, /código 1/);
  assert.match(observed.confinement_check.output, /bwrap: loopback/);
  // Claude no confina con un sandbox propio: su límite sigue siendo el declarado.
  assert.deepEqual((await detectExternalAgent("claude", { env: broken })).confinement, { read: "enforced", write: "instructed" });

  const listed = await listExternalAgents({ project: data.root, env: broken });
  const codex = listed.agents.find((agent) => agent.provider === "codex");
  assert.deepEqual(codex.confinement, { read: "unavailable", write: "unavailable" });
  assert.equal(codex.confinement_check.status, "unavailable");

  for (const write of [false, true]) {
    await assert.rejects(runExternalAgent({ project: data.root, sessionId: "S-1", initiative: "fixture", provider: "codex", task: TASK, write, env: broken }),
      /EXTERNAL-CONFINEMENT-UNAVAILABLE: Codex .*codex sandbox -- node --version.*código 1.*bwrap: loopback.*Human-Gate \(Q-001, Q-002\).*no se creó ningún run/s);
  }
  // Desde 21.3.0 (K5) la única vía de usarlo en esta máquina es que el propietario autorice correr sin aislamiento:
  // Nilo la añade junto con el permiso del proveedor, una vez, sin retener units.
  assert.deepEqual((await readHumanGate(data.root, "fixture")).questions.map((question) => [question.key, question.retains]),
    [["external-agent-unconfined:codex", false], ["external-agent:codex", false]]);
  assert.deepEqual(await listExternalRuns(data.root), [], "ningún run");
  assert.equal(await exists(data.log("codex")), false, "ninguna tarea lanzada");
});

test("la invocación de cada proveedor por acceso sale del catálogo, con argumentos fijos y rutas relativas aunque el proyecto tenga espacios", async (t) => {
  const root = join(await scratch(t), "mi proyecto");
  const runDirectory = join(root, ".Nilo", "runtime", "external", "ext-1");
  for (const provider of EXTERNAL_PROVIDERS) {
    for (const access of EXTERNAL_ACCESS) {
      const invocation = externalInvocation(provider, access, { root, runDirectory });
      assert.equal(invocation.command, EXTERNAL_AGENTS[provider].command);
      assert.equal(invocation.cwd, access === "write" ? join(runDirectory, "out") : root);
      assert.equal(invocation.confinement, EXTERNAL_AGENTS[provider].access[access].confinement);
      for (const value of invocation.args) assert.match(value, /^[\w./:=-]+$/, `${provider} ${access}: ${value}`);
      assert.equal(invocation.args.some((value) => value.includes("mi proyecto")), false);
    }
  }
  const codexRead = externalInvocation("codex", "read", { root, runDirectory });
  assert.deepEqual(codexRead.args, ["exec", "--skip-git-repo-check", "--color", "never", "--json", "--sandbox", "read-only", "-o", ".Nilo/runtime/external/ext-1/last-message.md", "-"]);
  assert.equal(codexRead.providerSession, null, "Codex dice su sesión (thread_id); no la fija Nilo");
  assert.equal(codexRead.lastMessage, join(runDirectory, "last-message.md"));
  const codexWrite = externalInvocation("codex", "write", { root, runDirectory });
  assert.deepEqual(codexWrite.args.slice(4, 9), ["--json", "--sandbox", "workspace-write", "-o", "../last-message.md"]);
  assert.equal(codexWrite.confinement, "enforced");
  const claudeWrite = externalInvocation("claude", "write", { root, runDirectory, providerSession: "0b7c2a3e-1111-4222-8333-444455556666" });
  assert.deepEqual(claudeWrite.args, ["-p", "--output-format", "json", "--permission-mode", "acceptEdits", "--add-dir", "../../../../..",
    "--session-id", "0b7c2a3e-1111-4222-8333-444455556666"]);
  assert.equal(claudeWrite.providerSession, "0b7c2a3e-1111-4222-8333-444455556666");
  assert.equal(claudeWrite.lastMessage, null);
  assert.equal(claudeWrite.confinement, "instructed");
  const claudeRead = externalInvocation("claude", "read", { root, runDirectory });
  assert.match(claudeRead.providerSession, /^[0-9a-f-]{36}$/, "Nilo fija la sesión de Claude de antemano para poder reanudarla");
  assert.deepEqual(claudeRead.args, ["-p", "--output-format", "json", "--permission-mode", "dontAsk", "--session-id", claudeRead.providerSession]);
  assert.throws(() => externalInvocation("codex", "admin", { root, runDirectory }), /EXTERNAL-ACCESS/);
});

const TASK = "Genera una imagen de portada para la pantalla de inicio";

test("external:run rechaza sin lanzar nada: sin sesión, con su propio proveedor, fuera de su initiative, del proyecto, sin tarea o sin la CLI", async (t) => {
  const data = await externalProject(t, "claude");
  await startAgentSession({ project: data.root, provider: "claude", sessionId: "S-UNIT", workItemId: "UNIT-UI" });
  await mkdir(join(data.root, ".Nilo", "work", "queue", "otra"), { recursive: true });
  const run = (extra) => runExternalAgent({ project: data.root, sessionId: "S-1", initiative: "fixture", provider: "codex", task: TASK, env: data.env, ...extra });
  await assert.rejects(run({ sessionId: undefined }), /EXTERNAL-SESSION-REQUIRED/);
  await assert.rejects(run({ sessionId: "S-x" }), /EXTERNAL-SESSION-REQUIRED/);
  await assert.rejects(run({ provider: "claude" }), /EXTERNAL-OWN-PROVIDER: .*delegation:add/);
  await assert.rejects(run({ provider: "copilot" }), /EXTERNAL-AGENT-UNKNOWN/);
  await assert.rejects(run({ initiative: undefined }), /EXTERNAL-INITIATIVE-REQUIRED/);
  await assert.rejects(run({ sessionId: "S-UNIT", initiative: "otra" }), /EXTERNAL-OUTSIDE-SESSION/);
  // Con dos units abiertas, una sesión nueva no queda ligada a ninguna initiative: el gate del proyecto sigue sin valer.
  await addAuthorizedWorkItem({ project: data.root, id: "UNIT-DOC", goal: "Documentar la pantalla de inicio", risk: "medium",
    readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["ok"], tests: ["node --version"] });
  await startAgentSession({ project: data.root, provider: "claude", sessionId: "S-FREE" });
  await assert.rejects(run({ sessionId: "S-FREE", initiative: "@proyecto" }), /EXTERNAL-CONSENT-SCOPE/);
  await assert.rejects(run({ task: undefined }), /EXTERNAL-TASK-REQUIRED/);
  await assert.rejects(run({ taskFile: "x.md" }), /EXTERNAL-TASK-REQUIRED/);
  await assert.rejects(run({ task: "corto" }), /EXTERNAL-TASK-REQUIRED/);
  await assert.rejects(run({ timeoutMin: "0" }), /EXTERNAL-TIMEOUT/);
  await assert.rejects(run({ timeoutMin: "999" }), /EXTERNAL-TIMEOUT/);
  // Sin la CLI no se pide permiso al propietario.
  await assert.rejects(run({ provider: "gemini" }), /EXTERNAL-AGENT-UNAVAILABLE/);
  assert.deepEqual((await readHumanGate(data.root, "fixture")).questions, []);
  assert.deepEqual(await listExternalRuns(data.root), [], "ningún run");
  // La CLI ausente queda dicha en el estado del proveedor (K4, 21.3.0): next no la propone sin arrancar nada.
  assert.match((await readProviderState(data.root, "gemini")).missing.reason, /gemini/);
  assert.equal(await exists(data.log("codex")), false, "ninguna CLI lanzada");
});

test("el primer run de un proveedor en la initiative pide el permiso y no lanza; concedido, lee con la tarea por stdin y queda registrado", async (t) => {
  const data = await externalProject(t, "claude");
  const run = () => runExternalAgent({ project: data.root, sessionId: "S-1", initiative: "fixture", provider: "codex", task: TASK, env: data.env });
  await assert.rejects(run(), /EXTERNAL-CONSENT-PENDING: .*Q-001/);
  assert.equal(await exists(data.log("codex")), false);
  await answerQuestions(data.root, "fixture", [{ question_id: "Q-001", choice: AUTHORIZE }]);

  const result = await run();
  assert.equal(result.status, "COMPLETED");
  assert.equal(result.access, "read");
  assert.equal(result.confinement, "enforced");
  assert.equal(result.consent_question, "Q-001");
  assert.equal(result.last_message, "mensaje final de codex");
  assert.deepEqual(result.produced, [], "una lectura no produce: termina COMPLETED sin ficheros");
  assert.match(result.review, /no que la tarea saliera.*last_message/s);
  const seen = JSON.parse(await readFile(data.log("codex"), "utf8"));
  assert.equal(await realpath(seen.cwd), await realpath(data.root), "lee desde la raíz");
  assert.deepEqual(seen.args, externalInvocation("codex", "read", { root: data.root, runDirectory: join(data.root, ".Nilo", "runtime", "external", result.run_id) }).args);
  assert.ok(seen.stdin.startsWith(EXTERNAL_MARKER), "la tarea empieza con la marca del agente externo");
  assert.match(seen.stdin, /Genera una imagen de portada/);
  assert.match(seen.stdin, /Sólo lees/);
  assert.equal(seen.run, result.run_id, "el proceso lleva NILO_EXTERNAL_RUN");
  const record = JSON.parse(await readFile(join(data.root, result.run), "utf8"));
  assert.equal(record.status, "COMPLETED");
  assert.equal(record.exit_code, 0);
  assert.equal(record.session_id, "S-1");
  assert.equal(record.provider, "codex");
  assert.equal(record.cli_version, "codex-fake 9.9.9");
  assert.equal(record.consent.question_id, "Q-001");
  assert.equal(record.task, TASK);
  assert.match(await readFile(join(data.root, ".Nilo", "runtime", "external", result.run_id, "stderr.log"), "utf8"), /progreso de codex/);
  // El mismo permiso vale para otro run de la initiative: no se vuelve a preguntar.
  assert.equal((await run()).status, "COMPLETED");
  assert.equal((await readHumanGate(data.root, "fixture")).questions.length, 1);
});

test("con --write trabaja en el out/ de su run y lo producido vuelve; un error y el límite de tiempo quedan registrados como tales", async (t) => {
  const data = await externalProject(t, "codex");
  await requireExternalConsent(data.root, "fixture", { provider: "claude", name: "Claude" }).catch(() => {});
  await answerQuestions(data.root, "fixture", [{ question_id: "Q-001", choice: AUTHORIZE }]);
  const taskFile = join(data.root, ".Nilo", "work", "drafts", "tarea.md");
  await mkdir(dirname(taskFile), { recursive: true });
  await writeFile(taskFile, TASK, "utf8");
  const run = (env, extra = {}) => runExternalAgent({ project: data.root, sessionId: "S-1", initiative: "fixture", provider: "claude", taskFile, write: true,
    env: { ...data.env, ...env }, ...extra });

  const written = await run({ FAKE_CLI_WRITE: "portada.txt" });
  assert.equal(written.status, "COMPLETED");
  assert.equal(written.access, "write");
  assert.equal(written.confinement, "instructed");
  assert.match(written.note, /no confina/);
  assert.equal(written.last_message, "salida de claude");
  const out = `.Nilo/runtime/external/${written.run_id}/out`;
  assert.deepEqual(written.produced, [`${out}/portada.txt`]);
  assert.match(written.integrate, /unit/);
  const seen = JSON.parse(await readFile(data.log("claude"), "utf8"));
  assert.equal(await realpath(seen.cwd), await realpath(join(data.root, out)));
  assert.match(seen.stdin, /va sólo en tu directorio de trabajo/);

  assert.match(written.review, /terminó.*no que la tarea saliera.*last_message/s);

  // Sale 0 sin dejar nada (#97): la CLI terminó, pero un --write que no produjo no entregó.
  const empty = await run({});
  assert.equal(empty.status, "EMPTY");
  assert.equal(empty.exit_code, 0);
  assert.deepEqual(empty.produced, []);
  assert.match(empty.why, /código 0 sin dejar nada en .*out\//);
  assert.match(empty.stderr_tail, /progreso de claude/);
  assert.equal(empty.last_message, "salida de claude", "su informe vuelve: suele decir por qué no pudo");
  assert.equal(Object.hasOwn(empty, "integrate"), false, "no hay nada que integrar");
  assert.equal(JSON.parse(await readFile(join(data.root, empty.run), "utf8")).status, "EMPTY");

  const failed = await run({ FAKE_CLI_EXIT: "3" });
  assert.equal(failed.status, "FAILED");
  assert.equal(failed.exit_code, 3);
  assert.match(failed.why, /código 3/);
  assert.match(failed.stderr_tail, /progreso de claude/);
  assert.equal(JSON.parse(await readFile(join(data.root, failed.run), "utf8")).status, "FAILED");

  const started = Date.now();
  const slow = await run({ FAKE_CLI_SLEEP_MS: "30000" }, { timeoutMin: "0.02" });
  assert.equal(slow.status, "TIMED_OUT");
  assert.match(slow.why, /no terminó/);
  assert.ok(Date.now() - started < 20_000, "el límite detiene el proceso");
  assert.equal(JSON.parse(await readFile(join(data.root, slow.run), "utf8")).status, "TIMED_OUT");
});

test("lo que produce un agente externo lo puede escribir él; el resto de su run sólo la CLI", () => {
  assert.equal(harnessArea(".Nilo/runtime/external/ext-1/out/portada.png").writer, "agent");
  assert.equal(harnessArea(".Nilo/runtime/external/ext-1/out/sub/a.md").writer, "agent");
  for (const path of [".Nilo/runtime/external/ext-1/run.json", ".Nilo/runtime/external/ext-1/last-message.md", ".Nilo/runtime/external/ext-1/outx/a"]) {
    const area = harnessArea(path);
    assert.equal(area.writer, "cli", path);
    assert.match(area.reason(path), /external:run/);
  }
});
