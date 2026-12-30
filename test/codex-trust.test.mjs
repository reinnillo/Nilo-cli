import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { codexApprovalNotice, observeHookTrust, rememberedHookTrust, unprotectedCodexSession } from "#agents/hook-trust";
import { installedCodexHooks } from "#agents/hooks";
import { EXTERNAL_ENV } from "#agents/roles";
import { proyecto } from "./support/code-cycle.mjs";
import { fakeClis } from "./support/fake-cli.mjs";

/** CD1 (1.8.6): si las protecciones de Nilo corren en Codex lo dice Codex; con un `app-server` simulado que contesta como 0.180.0. */
const NILO_BIN = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));

async function installed(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo codex trust "));
  t.after(() => rm(parent, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const root = await proyecto(parent, "proyecto");
  const home = join(parent, "codex-home");
  await mkdir(home);
  const { env } = await fakeClis(join(parent, "cli"), ["codex"]);
  delete env.NILO_ASK_CODEX;
  Object.assign(env, { CODEX_HOME: home });
  const configure = (trust) => writeFile(join(home, "config.toml"), trust ? `[projects.'${root}']\ntrust_level = "${trust}"\n` : "model = \"x\"\n");
  /** Lo que Codex contestaría: cada hook de Nilo con su aprobación, salvo lo que `change` diga. */
  const answer = async (change = () => ({})) => {
    const { hooks } = await installedCodexHooks(root);
    const list = hooks.map((hook) => ({ eventName: `${hook.event[0].toLowerCase()}${hook.event.slice(1)}`, command: hook.command, enabled: true, trustStatus: "trusted", currentHash: "sha256:x", ...change(hook) }));
    env.FAKE_CODEX_HOOKS = join(parent, "hooks-de-codex.json");
    await writeFile(env.FAKE_CODEX_HOOKS, JSON.stringify([{ eventName: "preToolUse", command: "echo ajeno", enabled: true, trustStatus: "trusted" }, ...list]));
  };
  await configure("trusted");
  return { parent, root, home, env, configure, answer, ask: () => observeHookTrust(root, "codex", { env }) };
}

test("cada estado de los hooks en Codex tiene su respuesta, y sólo el aprobado dice «protegido»", async (t) => {
  const data = await installed(t);
  const cases = [
    ["aprobado", {}, "trusted", /^protegido/],
    ["sin aprobar", { trustStatus: "untrusted" }, "untrusted", /sin aprobar/],
    ["cambiado después de aprobar", { trustStatus: "modified" }, "untrusted", /cambiaron después de aprobarlos/],
    ["desactivado", { enabled: false }, "untrusted", /desactivado/],
  ];
  for (const [name, change, hooks, why] of cases) {
    await data.answer(() => change);
    const trust = await data.ask();
    assert.deepEqual([trust.hooks, trust.verified], [hooks, true], name);
    assert.match(trust.why, why, name);
    assert.equal(/protegido/.test(trust.why), name === "aprobado", name);
    assert.equal(Boolean(trust.remedy), name !== "aprobado", name);
  }
});

test("un proyecto sin confiar, o que Codex nunca abrió, no enseña los hooks de Nilo y lo dice", async (t) => {
  const data = await installed(t);
  await writeFile(data.env.FAKE_CODEX_HOOKS = join(data.parent, "vacio.json"), "[]");
  for (const [trust, project, why] of [["untrusted", false, /no confiable/], [null, null, /aún no tiene este proyecto como de confianza/], ["trusted", true, /no carga los hooks/]]) {
    await data.configure(trust);
    const seen = await data.ask();
    assert.deepEqual([seen.hooks, seen.verified, seen.project_trusted], ["untrusted", true, project]);
    assert.match(seen.why, why);
  }
});

test("si falta aprobar un hook que no protege, se dice cuál y no se da por protegido", async (t) => {
  const data = await installed(t);
  await data.answer((hook) => (hook.event === "Stop" ? { trustStatus: "untrusted" } : {}));
  const trust = await data.ask();
  assert.deepEqual([trust.hooks, trust.pending], ["trusted", ["Stop"]]);
  assert.doesNotMatch(trust.why, /protegido/);
  assert.match(await codexApprovalNotice(data.root, { env: data.env }), /faltan Stop.*\/hooks/);
});

test("un Codex que no conoce la pregunta o no contesta queda sin comprobar, diga lo que diga su configuración", async (t) => {
  const data = await installed(t);
  const { hooks } = await installedCodexHooks(data.root);
  const [slot] = hooks.find((hook) => hook.protects).slots;
  await writeFile(join(data.home, "config.toml"), `[projects.'${data.root}']\ntrust_level = "trusted"\n\n[hooks.state.'${join(data.root, ".codex", "hooks.json")}:pre_tool_use:${slot.entry}:${slot.hook}']\ntrusted_hash = "vieja"\n`);
  const old = await data.ask();
  assert.deepEqual([old.hooks, old.verified], ["trusted", false]);
  assert.doesNotMatch(old.why, /protegido/);
  assert.equal(await codexApprovalNotice(data.root, { env: data.env }), null, "sin saberlo no se pide aprobar otra vez");
  const { askCodexHooks } = await import("#agents/codex-host");
  const started = Date.now();
  assert.equal(await askCodexHooks(data.root, { env: { ...data.env, FAKE_CODEX_HOOKS: "mute" }, timeoutMs: 500 }), null);
  assert.ok(Date.now() - started < 8_000, "no se queda esperando a quien no contesta");
});

test("lo que Codex contestó vale sin volver a arrancarlo hasta que cambia su configuración o los hooks", async (t) => {
  const data = await installed(t);
  await data.answer();
  const trust = await data.ask();
  const again = () => rememberedHookTrust(data.root, "codex", trust, { env: data.env });
  assert.equal(await again(), trust);
  const path = join(data.root, ".codex", "hooks.json");
  const before = await readFile(path, "utf8");
  await writeFile(path, before.replace('"timeout": 30', '"timeout": 31'));
  assert.equal((await again()).verified, false, "los hooks son otros");
  await writeFile(path, before);
  assert.equal(await again(), trust);
  await data.configure("untrusted");
  assert.deepEqual([(await again()).hooks, (await again()).verified], ["untrusted", false], "el propietario retiró su confianza");
});

const conversation = async (home, id, parent = null) => {
  const path = join(home, "sessions", "2026", "12", "30", `rollout-2026-12-30T10-00-00-${id}.jsonl`);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify({ type: "session_meta", payload: { id, session_id: parent ?? id, cli_version: "0.180.0", source: parent ? { subagent: { thread_spawn: { parent_thread_id: parent, depth: 1 } } } : "cli" } })}\n`);
};

test("una conversación de Codex que ningún hook abrió lo dice una vez; una protegida, un subagente suyo o un rol, nunca", async (t) => {
  const data = await installed(t);
  await Promise.all([conversation(data.home, "hilo-suelto"), conversation(data.home, "hijo-del-suelto", "hilo-suelto"), conversation(data.home, "hijo-del-abierto", "hilo-abierto")]);
  const sessions = join(data.root, ".Nilo", "runtime", "agents", "sessions");
  await mkdir(sessions, { recursive: true });
  await writeFile(join(sessions, "hilo-abierto.json"), "{}");
  const said = (thread, more = {}) => unprotectedCodexSession(data.root, { env: { ...data.env, CODEX_THREAD_ID: thread, ...more } });
  assert.equal(await said("hilo-abierto"), null);
  assert.equal(await said("hijo-del-abierto"), null, "su conversación sí la abrió un hook");
  assert.equal(await said("hilo-suelto", { [EXTERNAL_ENV]: "ext-1" }), null, "el run de un rol no abre sesión");
  assert.equal(await said(undefined), null);
  assert.match(await said("hijo-del-suelto"), /sin las protecciones de Nilo.*\/hooks/);
  assert.equal(await said("hilo-suelto"), null, "ya se dijo en esa conversación");
});

test("la primera orden de Nilo lo dice por stderr y su salida no cambia", async (t) => {
  const data = await installed(t);
  await conversation(data.home, "hilo-cli");
  const run = (...args) => spawnSync(process.execPath, [NILO_BIN, ...args, "--project", data.root], { encoding: "utf8", input: "{}", env: { ...data.env, CODEX_THREAD_ID: "hilo-cli" } });
  const hook = run("tool:gate", "--host", "codex");
  assert.doesNotMatch(hook.stderr, /NILO-CODEX-UNPROTECTED/, "un hook no se avisa a sí mismo");
  const first = run("session:list");
  assert.match(first.stderr, /NILO-CODEX-UNPROTECTED/);
  assert.doesNotMatch(first.stdout, /NILO-CODEX-UNPROTECTED/);
  assert.doesNotMatch(run("session:list").stderr, /NILO-CODEX-UNPROTECTED/);
  assert.ok(existsSync(join(data.root, ".Nilo", "runtime", "agents", "codex-unprotected", "hilo-cli")));
});

test("instalar, actualizar y doctor dicen que falta aprobarlos, sin romper su JSON", async (t) => {
  const data = await installed(t);
  await data.answer(() => ({ trustStatus: "modified" }));
  const run = (...args) => spawnSync(process.execPath, [NILO_BIN, ...args, "--project", data.root], { encoding: "utf8", env: data.env });
  const applied = run("agents:integration", "--apply");
  assert.match(JSON.parse(applied.stdout).codex_approval, /cambiaron después de aprobarlos.*\/hooks/, applied.stderr);
  assert.equal(JSON.parse(run("agents:integration").stdout).codex_approval, undefined, "mirar no pregunta");
  assert.match(JSON.parse(run("upgrade", "--apply").stdout).codex_approval, /\/hooks/);
  assert.match(run("doctor").stdout, /WARN codex-hooks: los hooks de Nilo cambiaron/);
  await data.answer();
  assert.match(run("doctor").stdout, /PASS codex-hooks: protegido/);
});
