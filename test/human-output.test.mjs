import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { runCli } from "#cli/cli";
import { reportCliError } from "#cli/errors";
import { HUMAN_FORMS, humanOutput, when } from "#cli/human-output";
import { clip, humanReads, render, terminal, visible } from "#core/terminal";
import "./support/without-agents.mjs";

/** TR3 (1.7.3): en una terminal contesta a una persona; a un agente, un script o `--json`, lo de siempre. */
const MARKS = ["NILO_AGENT", "NILO_PROVIDER", "NILO_EXTERNAL_RUN", "NILO_UNATTENDED", "CLAUDECODE", "CODEX_THREAD_ID", "CODEX_CI", "CODEX_SANDBOX"];
const CLI = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
const plain = (text) => text.replace(/\x1b\[[0-9;]*m/g, "");
const wide = { ...terminal({ columns: 80 }, { env: { WT_SESSION: "x" }, platform: "win32" }) };

/** Corre la CLI en este proceso con una terminal simulada, y devuelve lo que enseñó. */
async function inTerminal(args, { env = {}, columns = 80, tty = true } = {}) {
  const saved = { log: console.log, exitCode: process.exitCode, env: Object.fromEntries([...MARKS, "NO_COLOR", "TERM", "WT_SESSION"].map((key) => [key, process.env[key]])),
    tty: Object.getOwnPropertyDescriptor(process.stdout, "isTTY"), columns: Object.getOwnPropertyDescriptor(process.stdout, "columns") };
  for (const key of Object.keys(saved.env)) delete process.env[key];
  Object.assign(process.env, { WT_SESSION: "x", ...env });
  Object.defineProperty(process.stdout, "isTTY", { value: tty, configurable: true });
  Object.defineProperty(process.stdout, "columns", { value: columns, configurable: true });
  const lines = [];
  console.log = (...parts) => lines.push(parts.join(" "));
  try { await runCli(args); return lines.join("\n"); } finally {
    console.log = saved.log;
    process.exitCode = saved.exitCode;
    for (const [key, value] of Object.entries(saved.env)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    for (const key of ["tty", "columns"]) {
      const name = key === "tty" ? "isTTY" : "columns";
      if (saved[key]) Object.defineProperty(process.stdout, name, saved[key]); else delete process.stdout[name];
    }
  }
}

async function project(t) {
  const root = await mkdtemp(join(tmpdir(), "nilo humano "));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const created = join(root, "proyecto");
  await mkdir(created);
  return { created, installed: await inTerminal(["init", "--project", created]) };
}

/** Ninguna línea pasa del ancho, salvo una orden o una ruta que se copia entera. */
const fits = (text, width = 80) => text.split("\n").filter((line) => visible(line) > width && !/^(→|>| {2})/.test(plain(line)));

test("cada comando con forma propia cabe en 80 columnas y acaba con su siguiente paso o cómo ver el detalle", async (t) => {
  const { created, installed } = await project(t);
  assert.match(plain(installed), /^✓ Nilo está instalado en/);
  assert.ok(installed.split("\n").length < 20, "resume en vez de listar las rutas");
  assert.deepEqual(fits(installed), []);
  for (const command of ["upgrade", "validate", "doctor", "human-gate:list", "wake:runs", "autonomy:status", "profile:show", "next", "report", "status", "note:list", "memory:list"]) {
    assert.ok(HUMAN_FORMS.includes(command), `${command} tiene forma propia`);
    const text = await inTerminal([command, "--project", created]);
    assert.doesNotMatch(plain(text), /^\s*[{[]/, `${command} no contesta JSON`);
    assert.deepEqual(fits(text), [], command);
    assert.match(text, /\x1b\[/, `${command} lleva color`);
    assert.doesNotMatch(text, /undefined|\[object/, command);
  }
  // Uno sin forma propia tiene la vista general.
  assert.match(plain(await inTerminal(["scm:status", "--project", created])), /provider\s+none/);
});

test("sin terminal, con cada marca de agente y con --json, --full o --compact, contesta el JSON de siempre", async (t) => {
  const { created } = await project(t);
  const args = ["profile:show", "--project", created];
  const same = JSON.stringify(JSON.parse(await inTerminal(args, { tty: false })), null, 2);
  assert.equal(await inTerminal(args, { tty: false }), same);
  for (const mark of MARKS.filter((name) => name !== "NILO_AGENT")) assert.equal(await inTerminal(args, { env: { [mark]: "1" } }), same, mark);
  assert.equal(await inTerminal(args, { env: { NILO_AGENT: "1" } }), JSON.stringify(JSON.parse(same)), "el agente, en una línea");
  for (const flag of ["--json", "--full"]) assert.equal(await inTerminal([...args, flag]), same, flag);
  assert.equal(await inTerminal([...args, "--compact"]), JSON.stringify(JSON.parse(same)));
  assert.match(await inTerminal(["validate", "--project", created], { env: { CLAUDECODE: "1" } }), /^(WARN|PASS)/m);
  assert.match(await inTerminal(["doctor", "--project", created], { tty: false }), /^PASS node: /m);
  // Con una tubería de verdad.
  const piped = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env: { ...process.env, NILO_AGENT: "" } });
  assert.equal(piped.stdout.trimEnd(), same);
});

test("NO_COLOR y TERM=dumb quitan todo el color, y el estado se sigue distinguiendo", async (t) => {
  const { created } = await project(t);
  for (const env of [{ NO_COLOR: "1" }, { TERM: "dumb" }]) assert.doesNotMatch(await inTerminal(["status", "--project", created], { env }), /\x1b/);
  const say = (ok) => plain(humanOutput("status", { ok, errors: ok ? [] : ["falta config"], warnings: [], work_items: [], claims: [] }, wide));
  assert.match(say(true), /^✓ /);
  assert.match(say(false), /^✗ [\s\S]*✗ falta config/);
});

test("ninguna forma pierde un error ni un aviso: salen enteros, estén donde estén", () => {
  const long = `el aviso ${"muy largo ".repeat(30)}termina aquí`;
  for (const command of [...HUMAN_FORMS.filter((name) => !["init", "mount", "doctor"].includes(name)), "roles:list"]) {
    const value = { ok: false, errors: ["falla uno"], warnings: [long], nested: { deep: { warnings: [{ code: "DEEP-CODE", message: "aviso hondo" }] } }, wakes: [], initiatives: [], projects: [], matrix: {}, entries: [], actions: [], accounts: [], changed: [] };
    const text = plain(humanOutput(command, value, wide)).replace(/\s+/g, " ");
    for (const expected of ["falla uno", long, "DEEP-CODE: aviso hondo"]) assert.ok(text.includes(expected), `${command} pierde: ${expected.slice(0, 40)}`);
  }
  const doctor = plain(humanOutput("doctor", { ok: false, checks: [{ status: "PASS", id: "node", detail: "26" }, { status: "FAIL", id: "git", detail: long, command: "nilo doctor --probe" }, { status: "WARN", id: "hooks", detail: "faltan" }] }, wide));
  assert.ok(doctor.replace(/\s+/g, " ").includes(`✗ git: ${long}`));
  assert.match(doctor, /nilo doctor --probe/);
  assert.match(doctor, /! hooks: faltan/);
});

test("el error de una persona dice qué pasó y cómo se arregla, con el mismo código de salida", () => {
  const written = [];
  const stream = (isTTY) => ({ isTTY, columns: 80, write: (text) => written.push(text) });
  const previous = process.exitCode;
  const error = new Error("NILO-NOT-INSTALLED: aquí no hay un proyecto; instálalo con nilo init --project X");
  const person = reportCliError(error, ["status"], { stream: stream(true), env: { WT_SESSION: "x", NO_COLOR: "1" } });
  const script = reportCliError(error, ["status"], { stream: stream(false), env: {} });
  const agent = reportCliError(error, ["status"], { stream: stream(true), env: { CLAUDECODE: "1" } });
  process.exitCode = previous;
  assert.match(written[0], /^✗ NILO-NOT-INSTALLED[\s\S]*→ nilo init --project X\n$/);
  assert.equal(written[1], `ERROR: ${error.message}\n`);
  assert.equal(written[2], written[1]);
  assert.deepEqual([script.exit_code, agent.exit_code], [person.exit_code, person.exit_code]);
});

test("un texto del proyecto no maneja la terminal, y sin UTF-8 los símbolos son ASCII", () => {
  const hostile = "título\x1b[2J\x1b]0;otro\x07 y más\r\nlínea";
  for (const blocks of [[hostile], [{ status: "warn", text: hostile, command: hostile }], [{ pairs: [["a", hostile]] }], [{ table: { columns: ["a"], rows: [[hostile]] } }], [{ next: hostile }]]) {
    assert.doesNotMatch(plain(render(blocks, wide)), /[\x00-\x09\x0b-\x1f\x7f]/);
  }
  const old = terminal({ columns: 80 }, { env: {}, platform: "win32" });
  assert.match(plain(render([{ status: "ok", text: "bien" }, { status: "fail", text: "mal" }, { next: "nilo" }], old)), /^\+ bien\nx mal\n> nilo$/);
  assert.equal(plain(render([{ table: { columns: ["a", "b"], rows: [["uno", "palabra ".repeat(20)]] } }], old)).split("\n").every((line) => line.length <= 80), true);
  assert.equal(clip("uno dos tres", 8, "..."), "uno...");
});

test("a cualquier ancho, una tabla enseña entero lo que identifica cada fila, y ninguna línea se sale (TM1, 1.7.4)", () => {
  const account = (name, more = {}) => ({ account: name, credential: "token", principal: false, this_terminal: false, projects: [{}, {}], expires_at: "2027-12-23", days_left: 365, ...more });
  const limits = { at: "2026-12-23T10:00:00Z", source: "asked", windows: [{ minutes: 300, used_percent: 12, resets_at: "2099-01-01T00:00:00Z" }, { minutes: 10_080, used_percent: 40, resets_at: "2099-01-01T00:00:00Z" }] };
  const long = "Un texto que explica con calma lo que pasa y no cabe en ninguna columna";
  const samples = {
    "account:list": [{ accounts: [account("claude:alexander-trabajo", { principal: true, this_terminal: true, limits }), account("claude:remasterholdings", { limits }), account("codex:reinnillo-personal")] }, ["claude:alexander-trabajo", "claude:remasterholdings", "codex:reinnillo-personal"]],
    status: [{ ok: true, errors: [], warnings: [], claims: [], work_items: [{ id: "PAGOS-UNIT-000123", status: "IN_PROGRESS", goal: long }, { id: "U-2", status: "READY", goal: long }] }, ["PAGOS-UNIT-000123", "U-2"]],
    "note:list": [{ status: "abierta", notes: { arquitectura: [{ id: "N-20261223-abcdef", state: "abierta", title: long }] } }, ["N-20261223-abcdef"]],
    "memory:list": [{ entries: [{ name: "decision-sobre-los-pagos", topic: "arquitectura", description: long }] }, ["decision-sobre-los-pagos"]],
  };
  for (const columns of [40, 60, 80, 120]) {
    const ui = terminal({ columns }, { env: { WT_SESSION: "x" }, platform: "win32" });
    for (const [command, [value, ids]] of Object.entries(samples)) {
      const text = plain(humanOutput(command, value, ui));
      for (const id of ids) assert.ok(text.split("\n").some((line) => line.trim().split(/ {2,}/).includes(id)), `${command} a ${columns}: ${id}\n${text}`);
      assert.deepEqual(fits(text, columns), [], `${command} a ${columns}`);
    }
    // La columna que identifica puede no ser la primera, y un nombre que no cabe se parte sin perder nada.
    const name = "claude:un-nombre-muy-largo-de-una-cuenta-que-no-cabe-en-la-ventana";
    const other = plain(render([{ table: { columns: ["qué", "cuenta", "dónde"], id: 1, rows: [[long, name, long]] } }], ui));
    assert.ok(other.replace(/\s+/g, "").includes(name), other);
    for (const line of other.split("\n")) assert.ok(line.length <= columns || line.includes(name), line);
  }
  assert.match(plain(humanOutput("account:list", samples["account:list"][0], wide)), /Aún sin lectura de su cupo: codex:reinnillo-personal/);
});

test("quién lee y cuándo se dice", () => {
  assert.equal(humanReads({ isTTY: true }, {}), true);
  assert.equal(humanReads({}, {}), false);
  for (const mark of MARKS) assert.equal(humanReads({ isTTY: true }, { [mark]: "1" }), false, mark);
  const now = new Date(2026, 11, 23, 10, 0);
  assert.deepEqual([new Date(2026, 11, 23, 15, 0), new Date(2026, 11, 24, 9, 10), new Date(2026, 11, 27, 8, 0), new Date(2027, 0, 2, 8, 5)].map((date) => when(date.toISOString(), now)),
    ["hoy 15:00", "mañana 09:10", "27 dic 08:00", "2 ene 2027 08:05"]);
});
