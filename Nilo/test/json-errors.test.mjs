import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject, safeRelativePath } from "#core/paths";
import { claimWorkItem } from "#work/claims";
import { syncAgentIntegration } from "#agents/hooks";
import { startAgentSession } from "#agents/agents";
import { describeCliError, EXIT_CODES } from "#cli/errors";
import { unknownCommand } from "#cli/help";
import { git, gitAsync } from "#core/git";
import { assertObject, assertString, assertStringArray } from "#core/json";
import { addAuthorizedWorkItem } from "./support/planning.mjs";
import "./support/without-agents.mjs";

const CLI = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));

async function fixture(name) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-json-errors-"));
  const created = join(parent, name);
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Errores" }));
  const git = (args) => execFileSync("git", args, { cwd: created, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git(["init"]); git(["config", "user.email", "h@e.invalid"]); git(["config", "user.name", "H"]);
  git(["add", "."]); git(["commit", "-m", "baseline"]);
  const home = join(parent, "home");
  process.env.NILO_HOME = home;
  const root = await resolveProject(created);
  await addAuthorizedWorkItem({ project: root, id: "UNIT-ERR", goal: "Unit para ejercitar los errores de la CLI",
    risk: "medium", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["ok"], tests: ["node --version"] });
  const run = (args, env = {}) => {
    const result = spawnSync(process.execPath, [CLI, ...args, "--project", root], { encoding: "utf8",
      env: { ...process.env, NILO_HOME: home, NILO_JSON_ERRORS: "", ...env } });
    return { status: result.status, stderr: result.stderr.trim(), stdout: result.stdout };
  };
  const json = (args, env) => {
    const result = run([...args, "--json-errors"], env);
    return { ...result, error: JSON.parse(result.stderr).error };
  };
  return { root, run, json, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

test("un argumento que falta sale como JSON con lo que falta y código 2", async (t) => {
  const data = await fixture("argumento"); t.after(data.cleanup);
  const { status, error } = data.json(["claim", "--id", "UNIT-ERR", "--owner", "dev"]);
  assert.equal(status, EXIT_CODES.usage);
  assert.deepEqual(Object.keys(error).sort(), ["code", "fix", "message", "missing"]);
  assert.deepEqual(error.missing, ["--role"]);
  assert.equal(error.code, "CLI-USAGE");
  assert.equal(data.run(["reclamar"]).status, EXIT_CODES.usage, "un comando desconocido también es uso");
});

test("un gate sale con su código estable y código 3", async (t) => {
  const data = await fixture("gate"); t.after(data.cleanup);
  const { status, error } = data.json(["owner:set", "--scope", "project", "--field", "standing_approvals", "--value", "[]", "--apply"]);
  assert.equal(status, EXIT_CODES.gate);
  assert.equal(error.code, "OWNER-SET-FIELD-RESERVED");
  assert.deepEqual(error.missing, []);
});

test("un conflicto de claim sale con código 4, en JSON y en texto", async (t) => {
  const data = await fixture("claim"); t.after(data.cleanup);
  await claimWorkItem({ project: data.root, id: "UNIT-ERR", owner: "dev", role: "developer", ttlSeconds: 300 });
  const conflicto = ["claim", "--id", "UNIT-ERR", "--owner", "otro", "--role", "developer"];
  const { status, error } = data.json(conflicto);
  assert.equal(status, EXIT_CODES.claim);
  assert.equal(error.code, "CLAIM-CONFLICT");
  assert.match(error.message, /Conflicto con claim activo/);
  // Sin flag, la salida de texto no cambia; sólo el código de salida es por clase.
  const texto = data.run(conflicto);
  assert.equal(texto.status, EXIT_CODES.claim);
  assert.match(texto.stderr, /^ERROR: Conflicto con claim activo/);
  // La variable de entorno es la misma vía que usan los hooks de Claude.
  const porEntorno = data.run(conflicto, { NILO_JSON_ERRORS: "1" });
  assert.equal(JSON.parse(porEntorno.stderr).error.code, "CLAIM-CONFLICT");
});

test("DELEGATION-BLOCKED dice qué hacer sin pedir una decisión del propietario", async (t) => {
  const data = await fixture("delegacion"); t.after(data.cleanup);
  const delegar = (session) => data.json(["delegation:add", "--session-id", session, "--id", "UNIT-ERR", "--role", "developer",
    "--agent-id", "dev", "--objective", "Implementar el cambio de la prueba"]);
  // Una sesión escrita sin subagentes (las de antes de 14.0.0 lo declaraban con session:start).
  await startAgentSession({ project: data.root, provider: "claude", sessionId: "S-SIN", withoutSubagents: true });
  const claude = delegar("S-SIN").error;
  assert.equal(claude.code, "DELEGATION-BLOCKED");
  assert.match(claude.message, /^DELEGATION-BLOCKED provider=claude capability=subagents: capacidad unavailable/);
  assert.match(claude.message, /instrucciones superiores permiten delegar/);

  await startAgentSession({ project: data.root, provider: "generic", sessionId: "S-GENERIC" });
  const generic = delegar("S-GENERIC").error;
  assert.match(generic.message, /^DELEGATION-BLOCKED provider=generic capability=subagents: capacidad unknown/);
  assert.equal(generic.fix, null);
  // session:start se retiró: su error nombra la versión y lo que la sustituye.
  assert.match(data.run(["session:start", "--provider", "claude"]).stderr, /session:start ya no existe: .*hook de SessionStart/);
});

test("la clase de un error la dice quien lo lanza, y su frase puede ir en cualquier idioma", async () => {
  const raised = async (run) => { try { await run(); } catch (error) { return error; } throw new Error("no falló"); };
  const outside = tmpdir();
  const errors = [[unknownCommand("reclamar"), "usage"], [await raised(() => assertString("", "goal")), "usage"], [await raised(() => assertString("a", "goal", { min: 3 })), "usage"],
    [await raised(() => assertString("a", "id", { pattern: /^b$/ })), "usage"], [await raised(() => assertStringArray("a", "tests")), "usage"], [await raised(() => assertObject([], "spec")), "usage"],
    [await raised(() => safeRelativePath("", "write_set")), "usage"], [await raised(() => git(outside, ["rev-parse", "--verify", "no-existe"])), "infrastructure"],
    [await raised(() => gitAsync(outside, ["rev-parse", "--verify", "no-existe"])), "infrastructure"]];
  for (const [error, expected] of errors) {
    error.message = "translated";
    assert.deepEqual([describeCliError(error).class, describeCliError(error).exit_code], [expected, EXIT_CODES[expected]]);
  }
  assert.equal(describeCliError(new Error("falta algo sin valor, que debe ser texto")).class, "other", "una frase no decide");
});

test("la clase se deriva del mensaje: infraestructura y el resto", () => {
  assert.equal(describeCliError(new Error("spawn node ENOENT")).exit_code, EXIT_CODES.infrastructure);
  const otro = describeCliError(new Error("algo que ninguna clase reconoce"));
  assert.deepEqual([otro.code, otro.exit_code], ["ERROR", EXIT_CODES.other]);
  const conCodigo = Object.assign(new Error("mensaje"), { code: "UNIT-PLACEMENT-REQUIRED" });
  assert.equal(describeCliError(conCodigo).code, "UNIT-PLACEMENT-REQUIRED", "error.code manda sobre el prefijo");
});

test("agents:hooks:sync activa el modo JSON para los agentes y conserva el env del propietario", async (t) => {
  const data = await fixture("hooks"); t.after(data.cleanup);
  await mkdir(join(data.root, ".claude"), { recursive: true });
  await writeFile(join(data.root, ".claude", "settings.local.json"), JSON.stringify({ env: { MI_VARIABLE: "1" } }), "utf8");
  const result = await syncAgentIntegration({ project: data.root, apply: true });
  assert.equal(result.json_errors, true);
  const settings = JSON.parse(await readFile(join(data.root, ".claude", "settings.local.json"), "utf8"));
  assert.deepEqual(settings.env, { MI_VARIABLE: "1", NILO_JSON_ERRORS: "1", NILO_AGENT: "1", CLAUDE_CODE_STOP_HOOK_BLOCK_CAP: "40", NILO_PROVIDER: "claude" });
  assert.equal(result.agent_output, "compact");
});
