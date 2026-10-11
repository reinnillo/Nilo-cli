import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { claimWorkItem } from "#work/claims";
import { authorizeOperation } from "#execution/execution-policy";
import { syncAgentIntegration } from "#agents/hooks";
import { describeCliError, EXIT_CODES } from "#cli/cli";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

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

// H1 (9.0.0): con Docker activo y sin runner no hay a quién pedir permiso: es infraestructura.
test("ISOLATION-RUNNER-UNAVAILABLE sale como infraestructura, con el comando que lo arregla", async (t) => {
  const data = await fixture("autoridad"); t.after(data.cleanup);
  const configPath = join(data.root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.execution.isolation = "docker";
  await writeFile(configPath, JSON.stringify(config, null, 2), "utf8");
  const claim = await claimWorkItem({ project: data.root, id: "UNIT-ERR", owner: "dev", role: "developer", ttlSeconds: 300 });
  const error = await authorizeOperation({ root: data.root, workItemId: "UNIT-ERR", claimId: claim.claim_id, owner: "dev",
    operation: { cwd: ".", network_policy: "deny", environment_allowlist: [] }, runner: null }).catch((caught) => caught);
  const described = describeCliError(error);
  assert.equal(described.exit_code, EXIT_CODES.infrastructure);
  assert.equal(described.code, "ISOLATION-RUNNER-UNAVAILABLE");
  assert.equal(described.fix, "nilo tools:ensure runner --apply");
});

test("DELEGATION-BLOCKED trae el session:start que reabre la sesión cuando el proveedor tiene lanzador", async (t) => {
  const data = await fixture("delegacion"); t.after(data.cleanup);
  const delegar = (session) => data.json(["delegation:add", "--session-id", session, "--id", "UNIT-ERR", "--role", "developer",
    "--agent-id", "dev", "--objective", "Implementar el cambio de la prueba", "--skill-decision", "none", "--skill-reason", "Sin capacidades extra"]);
  assert.equal(data.run(["session:start", "--provider", "claude", "--session-id", "S-SIN", "--without-subagents"]).status, 0);
  const claude = delegar("S-SIN").error;
  assert.equal(claude.code, "DELEGATION-BLOCKED");
  assert.match(claude.message, /^DELEGATION-BLOCKED provider=claude capability=subagents: .*session:start/);
  assert.match(claude.message, /No es una decisión del propietario/);
  assert.equal(claude.fix, "nilo session:start --provider claude --work-item-id UNIT-ERR");

  assert.equal(data.run(["session:start", "--provider", "generic", "--session-id", "S-GENERIC"]).status, 0);
  const generic = delegar("S-GENERIC").error;
  assert.match(generic.message, /^DELEGATION-BLOCKED provider=generic capability=subagents: /);
  assert.doesNotMatch(generic.message, /session:start/, "sin lanzador no hay sesión que reabrir");
  assert.equal(generic.fix, null);
});

test("la clase se deriva del mensaje: infraestructura y el resto", () => {
  assert.equal(describeCliError(new Error("DOCKER-RUNNER-UNAVAILABLE: no se pudo ejecutar docker")).exit_code, EXIT_CODES.infrastructure);
  assert.equal(describeCliError(new Error("git rev-parse fallo: not a git repository")).exit_code, EXIT_CODES.infrastructure);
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
