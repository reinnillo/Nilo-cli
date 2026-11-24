import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { readJson, writeJsonAtomic } from "#core/json";
import { installAutonomy, setInspection } from "#autonomy/autonomy";
import { UNATTENDED_ENV } from "#autonomy/machine";
import { runProbe } from "#knowledge/probes";
import { listExplorationFindings, readExplorationFinding } from "#knowledge/findings-ledger";
import { inspectionRisk, projectChecks, runInspection } from "#knowledge/inspection";
import { asExistingInstallation } from "./support/planning.mjs";
import { initRepository } from "./support/git-repo.mjs";
import { provenInstall } from "./support/autonomy.mjs";

/** Un proyecto de Nilo con git y los ficheros que se le pasen, commiteados. */
async function project(t, files = {}) {
  const directory = await mkdtemp(join(tmpdir(), "nilo inspect "));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const created = join(directory, "proyecto");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Inspección" }));
  const root = await resolveProject(created);
  const git = initRepository(root);
  await asExistingInstallation(root);
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(root, path, ".."), { recursive: true });
    await writeFile(join(root, path), content);
  }
  if (Object.keys(files).length) { git("add", "--", ...Object.keys(files)); git("commit", "-q", "-m", "ficheros"); }
  return { directory, root, git, env: { NILO_HOME: join(directory, "nilo-home") } };
}

/** Las órdenes del proyecto no corren: responden con el código que diga `codes`. */
function runner(codes = {}) {
  const calls = [];
  const run = async (command, { cwd }) => { calls.push({ command, cwd }); return { exit_code: codes[command] ?? 0, output: `salida de ${command}` }; };
  return { run, calls, codes };
}

const inspect = (data, run, extra = {}) => runInspection({ project: data.root, env: data.env, run, ...extra });
const ofCheck = async (root, id) => (await listExplorationFindings(root)).filter((finding) => finding.subject === id);

const ECOSYSTEMS = [
  ["npm", { "package.json": JSON.stringify({ name: "web", scripts: { build: "vite build", test: "vitest" } }), "package-lock.json": "{}" },
    ["npm run build", "npm test", "npm audit --audit-level=high --omit=dev"]],
  ["go", { "go.mod": "module ejemplo\n" }, ["go build ./...", "go test ./..."]],
  ["cargo", { "Cargo.toml": "[package]\nname = \"ejemplo\"\n" }, ["cargo build", "cargo test"]],
  ["python", { "pyproject.toml": "[project]\nname = \"ejemplo\"\n", "tests/test_uno.py": "def test_uno():\n    assert True\n" }, ["python -m pytest -q"]],
];

for (const [ecosystem, files, commands] of ECOSYSTEMS) {
  test(`capa sin modelo en un proyecto ${ecosystem}: cada fallo deja un hallazgo, repetido no se duplica y arreglado se resuelve (I1, 21.7.0)`, async (t) => {
    const data = await project(t, files);
    assert.deepEqual((await projectChecks(data.root)).map((check) => check.command), commands);
    const failing = runner(Object.fromEntries(commands.map((command) => [command, 1])));
    const first = await inspect(data, failing.run);
    assert.equal(first.failed, commands.length);
    assert.deepEqual(failing.calls.map((call) => call.command), commands);
    const opened = (await listExplorationFindings(data.root)).filter((finding) => finding.source === "inspection");
    assert.equal(opened.length, commands.length);
    for (const finding of opened) {
      assert.equal(finding.status, "open");
      assert.equal(finding.class, "fallo");
      assert.equal(finding.evidence[0].exit_code, 1);
      assert.ok(["low", "high"].includes(finding.risk));
    }

    const again = await inspect(data, failing.run);
    assert.deepEqual(again.results.map((entry) => entry.finding_status), commands.map(() => "updated"));
    const repeated = (await listExplorationFindings(data.root)).filter((finding) => finding.source === "inspection");
    assert.equal(repeated.length, commands.length, "la misma comprobación no abre otro hallazgo");
    assert.deepEqual(repeated.map((finding) => finding.occurrences), commands.map(() => 2));

    const fixed = await inspect(data, runner().run);
    assert.equal(fixed.failed, 0);
    const closed = (await listExplorationFindings(data.root)).filter((finding) => finding.source === "inspection");
    assert.deepEqual(closed.map((finding) => finding.status), commands.map(() => "resolved"));
    assert.equal((await inspect(data, failing.run)).results.every((entry) => entry.finding_status === "created"), true, "si vuelve a fallar, es otro hallazgo");
  });
}

test("una validación declarada sustituye a la genérica de su clase y corre en su cwd (I1, 21.7.0)", async (t) => {
  const data = await project(t, { "package.json": JSON.stringify({ name: "web", scripts: { build: "vite build", test: "vitest" } }), "api/README.md": "api\n" });
  const config = await readJson(harnessPaths(data.root).config);
  await writeJsonAtomic(harnessPaths(data.root).config, { ...config, quality: { ...config.quality,
    validations: [{ id: "suite", category: "unit", scope: ".", command: "npm run test:all", cwd: "api" }] } });
  const checks = await projectChecks(data.root);
  assert.deepEqual(checks.map((check) => [check.id, check.command, check.cwd]), [["validacion:suite", "npm run test:all", "api"], ["npm:build", "npm run build", "."]]);
});

test("lo versionado con material sensible es un hallazgo crítico de riesgo alto, sin su valor; un ejemplo no lo es; quitarlo lo resuelve (I1, 21.7.0)", async (t) => {
  const secret = "password = \"supersecreto123\"\n";
  const data = await project(t, { "config/app.ini": `[db]\nhost = local\n${secret}`, ".env": "TOKEN=abc\n", ".env.example": "TOKEN=\n" });
  await inspect(data, runner().run);
  const findings = (await listExplorationFindings(data.root)).filter((finding) => finding.source === "inspection");
  assert.deepEqual(findings.map((finding) => finding.subject).sort(), [".env", "config/app.ini"]);
  const ini = findings.find((finding) => finding.subject === "config/app.ini");
  assert.equal(ini.severity, "critica");
  assert.equal(ini.risk, "high");
  assert.deepEqual(ini.evidence.map((evidence) => evidence.line), [3]);
  assert.equal(JSON.stringify(findings).includes("supersecreto123"), false, "el valor nunca se guarda");

  await writeFile(join(data.root, "config/app.ini"), "[db]\nhost = local\n");
  data.git("rm", "-q", "--cached", ".env");
  data.git("commit", "-q", "-am", "sin secretos");
  await inspect(data, runner().run);
  assert.deepEqual((await listExplorationFindings(data.root)).filter((finding) => finding.source === "inspection").map((finding) => finding.status), ["resolved", "resolved"]);
});

test("la salud local vuelve a correr las sondas http contra esta máquina: caído abre, de vuelta resuelve (I1, 21.7.0)", async (t) => {
  const data = await project(t);
  const curl = (status) => async (argv) => (argv[0] === "curl" ? { code: status ? 0 : 7, stdout: status ? `${status}\ttext/html\t10\t` : "", stderr: status ? "" : "Failed to connect" }
    : { code: null, stdout: "", stderr: "", missing: true });
  await runProbe({ project: data.root, type: "http", params: { url: "http://localhost:3999/salud" }, executor: curl(200) });
  await runProbe({ project: data.root, type: "http", params: { url: "https://ejemplo.invalid/" }, executor: curl(200) });
  const down = await inspect(data, runner().run, { probeExecutor: curl(null) });
  assert.deepEqual(down.results.map((entry) => [entry.check, entry.status]), [["salud:http://localhost:3999/salud", "fail"]], "sólo lo de esta máquina");
  const [finding] = await ofCheck(data.root, "http://localhost:3999/salud");
  assert.equal(finding.risk, "high", "levantar un servicio toca algo vivo");
  await inspect(data, runner().run, { probeExecutor: curl(503) });
  assert.equal((await readExplorationFinding(data.root, finding.id)).occurrences, 2);
  await inspect(data, runner().run, { probeExecutor: curl(200) });
  assert.equal((await readExplorationFinding(data.root, finding.id)).status, "resolved");
});

test("un hallazgo que el propietario descartó no se reabre si no cambia; con otro detalle es otro (I1, 21.7.0)", async (t) => {
  const data = await project(t, { "go.mod": "module ejemplo\n" });
  await inspect(data, runner({ "go build ./...": 1 }).run);
  const [build] = await ofCheck(data.root, "go:build");
  await writeJsonAtomic(join(harnessPaths(data.root).exploration, "findings", `${build.id}.json`), { ...build, status: "declined", decision: "denied" });
  const same = await inspect(data, runner({ "go build ./...": 1 }).run);
  assert.equal(same.results.find((entry) => entry.check === "go:build").finding_status, "declined");
  assert.equal((await ofCheck(data.root, "go:build")).length, 1);
  const changed = await inspect(data, runner({ "go build ./...": 2 }).run);
  assert.equal(changed.results.find((entry) => entry.check === "go:build").finding_status, "created");
  assert.equal((await ofCheck(data.root, "go:build")).length, 2);
});

test("en una sesión desatendida nilo inspect se niega con la inspección apagada y no deja nada; encendida corre (I1, 21.7.0)", async (t) => {
  const data = await project(t, { "go.mod": "module ejemplo\n" });
  const home = join(data.directory, "home");
  await installAutonomy({ prove: provenInstall, project: data.root, type: "server", account: "claude:default", env: data.env, platform: "linux", home, run: () => ({ code: 0, stdout: "", stderr: "" }) });
  const unattended = { ...data.env, [UNATTENDED_ENV]: "unattended-1" };
  const failing = runner({ "go build ./...": 1 });
  await assert.rejects(runInspection({ project: data.root, env: unattended, run: failing.run }), /INSPECT-OFF/);
  assert.equal(failing.calls.length, 0);
  assert.equal(await exists(join(harnessPaths(data.root).exploration, "inspections.json")), false);
  assert.deepEqual(await listExplorationFindings(data.root), []);
  assert.equal((await inspect(data, failing.run)).failed, 1, "a mano el propietario la corre siempre");
  await setInspection({ project: data.root, enabled: true, env: data.env });
  assert.equal((await runInspection({ project: data.root, env: unattended, run: failing.run })).failed, 1);
});

test("el riesgo de un hallazgo de la inspección: bajo si su arreglo cambia sólo el repositorio (I1/T1, 21.7.0)", () => {
  assert.equal(inspectionRisk({ severity: "alta", fix_effect: "repositorio" }), "low");
  assert.equal(inspectionRisk({ severity: "media" }), "low");
  assert.equal(inspectionRisk({ severity: "critica" }), "high");
  assert.equal(inspectionRisk({ severity: "baja", category: "seguridad" }), "high");
  assert.equal(inspectionRisk({ severity: "baja", effect: "produccion" }), "high");
  assert.equal(inspectionRisk({ severity: "baja", fix_effect: "vivo" }), "high");
  assert.equal(inspectionRisk({ severity: "baja", deletes: true }), "high");
});
