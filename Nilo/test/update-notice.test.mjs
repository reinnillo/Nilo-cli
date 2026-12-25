import assert from "node:assert/strict";
import test from "node:test";
import net from "node:net";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { harnessPaths, resolveProject } from "#core/paths";
import { VERSION } from "#core/version";
import { sessionHook, startAgentSession } from "#agents/agents";
import { nextAction } from "#work/next";
import { launchUpdateCheck, saveUpdateCheck } from "#runtime/self-update";
import { UPDATE_CHECK_INTERVAL_MS, updateRecordPath } from "#runtime/update-record";

/**
 * U3 (1.0.22): abrir una sesión lanza `nilo update --check --save`; esa consulta sale
 * a npm como mucho una vez cada 6 h y deja `NILO_HOME/update.json`. La sesión se lo
 * dice a la persona (AV1, 1.8.0).
 * `next` sólo lee ese archivo y avisa a la sesión del propietario, no a un subagente
 * ni a una desatendida, sin abrir ninguna conexión.
 */

const [major, minor, patch] = VERSION.split(".").map(Number);
const NEWER = `${major}.${minor}.${patch + 1}`;
const GLOBAL_ENTRY = process.platform === "win32" ? "C:\\npm\\node_modules\\nilo-cli\\bin\\nilo.mjs" : "/usr/local/lib/node_modules/nilo-cli/bin/nilo.mjs";

function fakeNpm({ latest = NEWER, fail = false } = {}) {
  const calls = [];
  return { calls, npm: async (args, options) => {
    calls.push({ args, options });
    return fail ? { code: 1, stdout: "", stderr: "npm error network request failed" } : { code: 0, stdout: `"${latest}"`, stderr: "" };
  } };
}

async function home(t) {
  const path = await mkdtemp(join(tmpdir(), "nilo-update-notice-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  return { NILO_HOME: path };
}

const record = async (env) => JSON.parse(await readFile(updateRecordPath(env), "utf8"));
const writeRecord = async (env, value) => {
  await mkdir(env.NILO_HOME, { recursive: true });
  await writeFile(updateRecordPath(env), JSON.stringify(value));
};

test("--save consulta y guarda la última versión con su fecha, con su propio límite de tiempo", async (t) => {
  const env = await home(t);
  const now = new Date("2026-11-26T10:00:00.000Z");
  const { npm, calls } = fakeNpm();
  const saved = await saveUpdateCheck({ env, entry: GLOBAL_ENTRY, now, npm });
  assert.equal(saved.saved, true);
  assert.deepEqual(await record(env), { latest: NEWER, checked_at: now.toISOString() });
  assert.deepEqual(calls[0].args, ["view", "nilo-cli", "version", "--json"]);
  assert.ok(calls[0].options.timeout > 0, "la consulta separada no puede quedarse colgada");
});

test("con una consulta reciente no se vuelve a consultar; pasadas 6 h, o con fecha futura, sí", async (t) => {
  const env = await home(t);
  const now = new Date("2026-11-26T10:00:00.000Z");
  const at = (ms) => new Date(now.getTime() - ms).toISOString();
  await writeRecord(env, { latest: VERSION, checked_at: at(UPDATE_CHECK_INTERVAL_MS - 60_000) });
  const fresh = fakeNpm();
  assert.equal((await saveUpdateCheck({ env, entry: GLOBAL_ENTRY, now, npm: fresh.npm })).saved, false);
  assert.deepEqual(fresh.calls, []);
  for (const checked of [at(UPDATE_CHECK_INTERVAL_MS), new Date(now.getTime() + 3_600_000).toISOString(), "ayer"]) {
    await writeRecord(env, { latest: VERSION, checked_at: checked });
    const due = fakeNpm();
    assert.equal((await saveUpdateCheck({ env, entry: GLOBAL_ENTRY, now, npm: due.npm })).saved, true, checked);
    assert.equal(due.calls.length, 1, checked);
  }
});

test("desde un checkout o npx --save no consulta ni escribe: no hay instalación que actualizar", async (t) => {
  const env = await home(t);
  for (const entry of ["/src/HARNESS/Nilo/bin/nilo.mjs", "/home/a/.npm/_npx/0a/node_modules/nilo-cli/bin/nilo.mjs"]) {
    const { npm, calls } = fakeNpm();
    assert.equal((await saveUpdateCheck({ env, entry, platform: "linux", npm })).saved, false);
    assert.deepEqual(calls, []);
  }
  await assert.rejects(readFile(updateRecordPath(env)), { code: "ENOENT" });
});

test("sin red se guarda el fallo con su fecha y se conserva la última versión conocida", async (t) => {
  const env = await home(t);
  await writeRecord(env, { latest: NEWER, checked_at: "2026-01-01T00:00:00.000Z" });
  const now = new Date("2026-11-26T10:00:00.000Z");
  await saveUpdateCheck({ env, entry: GLOBAL_ENTRY, now, npm: fakeNpm({ fail: true }).npm });
  const saved = await record(env);
  assert.equal(saved.latest, NEWER);
  assert.equal(saved.checked_at, now.toISOString(), "no se reintenta en cada sesión");
  assert.match(saved.error, /UPDATE-REGISTRY-UNREACHABLE/);
});

async function project(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-update-next-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "proyecto");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Aviso", scm: "none" }));
  const env = { NILO_HOME: join(parent, "nilo-home") };
  const previous = process.env.NILO_HOME;
  process.env.NILO_HOME = env.NILO_HOME;
  t.after(() => { if (previous === undefined) delete process.env.NILO_HOME; else process.env.NILO_HOME = previous; });
  return { root: await resolveProject(created), env };
}

test("next avisa a la sesión del propietario sólo si lo guardado es más nuevo, y nunca a un subagente ni a una desatendida", async (t) => {
  const { root, env } = await project(t);
  const owner = await startAgentSession({ project: root, provider: "claude" });
  assert.equal((await nextAction({ project: root, sessionId: owner.session_id })).update_available, undefined, "sin update.json no hay aviso");
  for (const latest of [VERSION, "0.0.1"]) {
    await writeRecord(env, { latest, checked_at: new Date().toISOString() });
    assert.equal((await nextAction({ project: root, sessionId: owner.session_id })).update_available, undefined, latest);
  }
  await writeRecord(env, { latest: NEWER, checked_at: new Date().toISOString() });
  assert.deepEqual((await nextAction({ project: root, sessionId: owner.session_id })).update_available, { version: NEWER, command: "nilo update --apply" });
  assert.equal((await nextAction({ project: root, sessionId: owner.session_id, agentId: "dev-1" })).update_available, undefined, "un subagente no");
  const unattended = await startAgentSession({ project: root, provider: "claude", unattended: "wake-1" });
  assert.equal((await nextAction({ project: root, sessionId: unattended.session_id })).update_available, undefined, "una desatendida no");
});

test("next no abre ninguna conexión: lee lo guardado aunque la red esté cortada", async (t) => {
  const { root, env } = await project(t);
  const owner = await startAgentSession({ project: root, provider: "claude" });
  await writeRecord(env, { latest: NEWER, checked_at: new Date().toISOString() });
  const connect = net.Socket.prototype.connect;
  const attempts = [];
  net.Socket.prototype.connect = function cut(...args) { attempts.push(args[0]); throw new Error("red cortada en la prueba"); };
  try {
    assert.equal((await nextAction({ project: root, sessionId: owner.session_id })).update_available.version, NEWER);
  } finally { net.Socket.prototype.connect = connect; }
  assert.deepEqual(attempts, []);
});

test("AV1: al abrir la sesión, en Claude y en Codex, la persona ve la versión nueva, la orden y que reinicie", async (t) => {
  const { root, env } = await project(t);
  let sesion = 0;
  const checks = [];
  const open = async (host, source, extra = {}) => sessionHook({ project: root, host, env: { ...env, ...extra }, input: { hook_event_name: "SessionStart", session_id: `S-${sesion += 1}`, source },
    checkUpdates: async () => { checks.push(`${host} ${source}`); } });
  assert.equal((await open("claude", "startup")).systemMessage, undefined, "sin saber nada no dice nada");
  await writeRecord(env, { latest: VERSION, checked_at: new Date().toISOString() });
  assert.equal((await open("claude", "startup")).systemMessage, undefined, "al día");

  await writeRecord(env, { latest: NEWER, checked_at: new Date().toISOString() });
  const expected = `Hay una versión nueva de Nilo: ${NEWER} (tienes ${VERSION}).\nEn la terminal, en la carpeta del proyecto: nilo update\nDespués cierra esta sesión y ábrela de nuevo.`;
  for (const host of ["claude", "codex"]) for (const source of ["startup", "resume", "clear"]) {
    const opened = await open(host, source);
    assert.equal(opened.systemMessage, expected, `${host} ${source}`);
    assert.doesNotMatch(opened.hookSpecificOutput.additionalContext, /versión nueva/, "no gasta contexto del agente");
  }
  assert.ok(checks.includes("codex startup"), "con sólo Codex también se consulta");
  const before = checks.length;
  assert.equal((await open("claude", "compact")).systemMessage, undefined, "la misma sesión a medias");
  for (const extra of [{ NILO_UNATTENDED: "una-x-abcdef" }, { NILO_CHAT: "c-1" }, { NILO_EXTERNAL_RUN: "ext-x-abcdef" }]) {
    assert.equal((await open("claude", "startup", extra)).systemMessage, undefined, Object.keys(extra)[0]);
  }
  assert.equal(checks.length, before, "donde no hay nadie delante tampoco se consulta");

  // El programa al día y el proyecto en una versión anterior: el mismo mensaje, con la misma orden.
  await writeRecord(env, { latest: VERSION, checked_at: new Date().toISOString() });
  const path = harnessPaths(root).manifest;
  const manifest = JSON.parse(await readFile(path, "utf8"));
  await writeFile(path, JSON.stringify({ ...manifest, product: { ...manifest.product, version: "1.0.22" } }));
  assert.match((await open("claude", "startup")).systemMessage, new RegExp(`^Tu Nilo es ${VERSION}, pero este proyecto sigue en 1\\.0\\.22\\.\nEn la terminal.*nilo update\n`));
  // Un registro ilegible no impide abrir.
  await writeFile(updateRecordPath(env), "{roto");
  assert.ok((await open("claude", "startup")).hookSpecificOutput);
});

test("AV1: la consulta se lanza aparte sólo si toca y si hay una instalación que actualizar", async (t) => {
  const env = await home(t);
  const started = [];
  const child = { on() { return this; }, unref() {} };
  const launch = (entry = GLOBAL_ENTRY) => launchUpdateCheck({ env, entry, start: (...args) => { started.push(args); return child; } });
  assert.equal(await launch("/src/HARNESS/Nilo/bin/nilo.mjs"), false);
  assert.equal(await launch(), true);
  assert.deepEqual(started[0][1], [GLOBAL_ENTRY, "update", "--check", "--save"]);
  assert.deepEqual([started[0][2].detached, started[0][2].stdio], [true, "ignore"]);
  await writeRecord(env, { latest: VERSION, checked_at: new Date().toISOString() });
  assert.equal(await launch(), false, "acaba de consultarse");
  assert.equal(started.length, 1);
});
