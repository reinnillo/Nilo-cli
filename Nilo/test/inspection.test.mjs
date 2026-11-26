import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
import { technicalFragments } from "#core/plain-language";
import { composeContract, writeArchitectureContract } from "#quality/architecture";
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

// C1 (22.8.0): nilo inspect detecta sin modelo los archivos que acumulan, del
// historial de commits por unit, y los abre como hallazgo de estructura.
const lines = (count) => Array.from({ length: count }, (_, index) => `const v${index} = ${index};`).join("\n") + "\n";

/**
 * Cada unit commitea `path` con sus líneas y deja su run con el commit, como lo
 * deja el PASS de su bloque (U2, 9.0.0). `heavy` marca la entrega como grew_heavy (T1).
 */
async function unitSeries(data, path, steps, { prefix = "U" } = {}) {
  const runs = join(data.root, ".Nilo", "runtime", "code-runs");
  await mkdir(runs, { recursive: true });
  let index = 0;
  for (const { size, heavy = false } of steps) {
    index += 1;
    await mkdir(join(data.root, path, ".."), { recursive: true });
    await writeFile(join(data.root, path), lines(size));
    data.git("add", "--", path); data.git("commit", "-q", "--allow-empty", "-m", `${prefix}${index}`);
    const sha = data.git("rev-parse", "HEAD");
    const unit = `${prefix}-${String(index).padStart(3, "0")}`;
    // Cada entrega después de la anterior, dentro de la ventana de 30 días.
    data.clock = (data.clock ?? 0) + 1;
    const at = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000 + data.clock * 60 * 1000).toISOString();
    await writeJsonAtomic(join(runs, `${unit}.json`), { unit_id: unit, run_id: `run-${unit}`, rounds: [{
      developer: { weight: heavy ? [{ path, lines_before: size - 10, lines_after: size, grew_heavy: true }] : [] },
      audit: { result: "PASS", recorded_at: at, unit_commit: { sha, paths: [path] } } }] });
  }
}

async function withStructure(root, structure) {
  const config = await readJson(harnessPaths(root).config);
  await writeJsonAtomic(harnessPaths(root).config, { ...config, quality: { ...config.quality, structure } });
}

const structureOf = async (root) => (await listExplorationFindings(root)).filter((finding) => finding.dimension === "estructura");

test("un archivo tocado por muchas units es un hallazgo de estructura en palabras del propietario; repetido no se duplica (C1, 22.8.0)", async (t) => {
  const data = await project(t);
  await withStructure(data.root, { max_file_lines: 50 });
  // Bajo el umbral, pero lo han tocado cinco tareas: serializa las units.
  await unitSeries(data, "web/src/pages/UsoFotos.jsx", [10, 14, 18, 22, 30].map((size) => ({ size })));
  const first = await inspect(data, runner().run);
  const [finding] = await structureOf(data.root);
  assert.equal(finding.status, "open");
  assert.equal(finding.class, "mejora");
  assert.equal(finding.subject, "web/src/pages/UsoFotos.jsx");
  assert.equal(finding.title, "Un archivo acumula los cambios de muchas tareas");
  assert.match(finding.proof, /lo han tocado 5 tareas y tiene 30 líneas: cada cambio en él tarda más y no se puede trabajar en paralelo/);
  assert.match(finding.impact, /^10 → 14 → 18 → 22 → 30 líneas en 5 unit\(s\)/);
  assert.equal(finding.risk, "high", "reorganizar es una mejora que decide el propietario");
  assert.ok(first.results.some((entry) => entry.check === "estructura:web/src/pages/UsoFotos.jsx" && entry.status === "fail"));
  await inspect(data, runner().run);
  const again = await structureOf(data.root);
  assert.equal(again.length, 1);
  assert.equal(again[0].occurrences, 2);
});

test("pesado sin crecer no es punto caliente; pesado y creciendo sí (C1, 22.8.0)", async (t) => {
  const data = await project(t);
  await withStructure(data.root, { max_file_lines: 50 });
  await unitSeries(data, "src/quieto.js", [{ size: 300 }, { size: 300 }], { prefix: "Q" });
  await unitSeries(data, "src/crece.js", [{ size: 120 }, { size: 260, heavy: true }], { prefix: "C" });
  await inspect(data, runner().run);
  const findings = await structureOf(data.root);
  assert.deepEqual(findings.map((finding) => finding.subject), ["src/crece.js"]);
  assert.equal(findings[0].title, "Un archivo grande sigue creciendo");
  assert.match(findings[0].proof, /src\/crece\.js lo han tocado 2 tareas y tiene 260 líneas/);
});

test("lo excluido por el proyecto, un bloqueo de dependencias y lo ignorado no son estructura (C1, 22.8.0)", async (t) => {
  const data = await project(t, { ".gitignore": "dist/\n" });
  await withStructure(data.root, { max_file_lines: 50, exclude: ["test/fixtures/**"] });
  const five = [10, 20, 30, 40, 50].map((size) => ({ size }));
  await unitSeries(data, "test/fixtures/datos.json", five, { prefix: "F" });
  await unitSeries(data, "package-lock.json", five, { prefix: "L" });
  await inspect(data, runner().run);
  assert.deepEqual(await structureOf(data.root), []);
});

test("un archivo que se reorganiza y vuelve a bajar deja de acumular y su hallazgo se resuelve (C1, 22.8.0)", async (t) => {
  const data = await project(t);
  await withStructure(data.root, { max_file_lines: 50 });
  await unitSeries(data, "src/Pantalla.jsx", [100, 200, 300, 400, 500].map((size) => ({ size, heavy: size > 100 })), { prefix: "P" });
  await inspect(data, runner().run);
  assert.equal((await structureOf(data.root))[0].status, "open");
  // La unit de refactor la parte: el archivo baja y lo de antes ya no cuenta como acumulado.
  await unitSeries(data, "src/Pantalla.jsx", [{ size: 40 }], { prefix: "R" });
  const after = await inspect(data, runner().run);
  const [finding] = await structureOf(data.root);
  assert.equal(finding.status, "resolved");
  assert.ok(after.results.some((entry) => entry.check === "estructura:src/Pantalla.jsx" && entry.status === "pass" && entry.resolved === finding.id));
});

test("sin historial de units la inspección no abre ningún hallazgo de estructura (C1, 22.8.0)", async (t) => {
  const data = await project(t, { "src/grande.js": lines(2000) });
  await inspect(data, runner().run);
  assert.deepEqual(await structureOf(data.root), []);
});

test("el riesgo de un hallazgo de estructura es alto: lo decide el propietario (C1, 22.8.0)", () => {
  assert.equal(inspectionRisk({ severity: "media", dimension: "estructura", fix_effect: "repositorio" }), "high");
});

// P3 (1.0.23): un documento que contradice el contrato de arquitectura elegido abre un hallazgo de documentación que
// engaña; Nilo no reescribe la documentación humana.

const webManifest = JSON.stringify({ name: "web", dependencies: { react: "18.0.0" } });
const documentsOf = async (root) => (await listExplorationFindings(root)).filter((finding) => finding.category === "documentacion-que-engana");

async function chosen(root, directory, architecture) {
  await writeArchitectureContract(root, { ...composeContract(root, { directory, ecosystem: "npm", architecture }), adoption: null,
    decided_by: { gate: "proyecto", question_id: "Q-001", choice: architecture, answered_at: new Date().toISOString() } });
}

test("un documento que nombra otra arquitectura o describe un sitio que el contrato no tiene abre su hallazgo; repetido no se duplica y corregido se resuelve (P3, 1.0.23)", async (t) => {
  const data = await project(t, { "web/package.json": webManifest, "web/src/features/a.js": "",
    "web/ARCHITECTURE.md": "# Arquitectura\n\nEl código sigue Feature-Sliced Design.\nLos ayudantes van en `src/helpers`; las funcionalidades, en `src/features/fotos`.\n" });
  await chosen(data.root, "web", "bulletproof-react");
  const first = await inspect(data, runner().run);
  const [finding] = await documentsOf(data.root);
  assert.deepEqual([finding.status, finding.dimension, finding.class, finding.subject, finding.risk], ["open", "practicas", "mejora", "web/ARCHITECTURE.md", "high"]);
  assert.equal(finding.title, "Un documento del proyecto contradice la organización del código elegida");
  assert.match(finding.proof, /dice que el código sigue Feature-Sliced Design, y la organización elegida para su app es Bulletproof React; además describe 1 sitio para el código que esa organización no tiene/);
  assert.deepEqual([finding.title, finding.proof].flatMap(technicalFragments), [], "lo lee el propietario en su pregunta");
  assert.match(finding.impact, /web\/ARCHITECTURE\.md:3 dice Feature-Sliced Design; el contrato de web \(versión 1\) dice Bulletproof React/);
  assert.match(finding.impact, /web\/ARCHITECTURE\.md:4 describe web\/src\/helpers/);
  assert.doesNotMatch(finding.impact, /src\/features\/fotos/, "una ubicación dentro de un sitio del contrato es coherente");
  assert.deepEqual(finding.evidence.map((entry) => [entry.file, entry.line]), [["web/ARCHITECTURE.md", 3], ["web/ARCHITECTURE.md", 4]]);
  assert.deepEqual(finding.paths, ["web/ARCHITECTURE.md"]);
  assert.match(finding.action, /lo corrige una unit de documentación; Nilo no lo reescribe por su cuenta/);
  assert.ok(first.results.some((entry) => entry.check === "documentacion:web:web/ARCHITECTURE.md" && entry.status === "fail"));
  // Otra pasada no lo duplica, y Nilo no tocó el documento.
  await inspect(data, runner().run);
  const again = await documentsOf(data.root);
  assert.deepEqual([again.length, again[0].occurrences], [1, 2]);
  assert.match(await readFile(join(data.root, "web/ARCHITECTURE.md"), "utf8"), /Feature-Sliced Design/);
  // Corregido por una unit, el hallazgo se resuelve.
  await writeFile(join(data.root, "web/ARCHITECTURE.md"), "# Arquitectura\n\nEl código sigue Bulletproof React.\nLas funcionalidades van en `src/features`.\n");
  await inspect(data, runner().run);
  assert.equal((await documentsOf(data.root))[0].status, "resolved");
});

test("un documento coherente con el contrato, un ADR, una app sin contrato y fijar la actual con otra arquitectura nombrada no abren hallazgo (P3, 1.0.23)", async (t) => {
  const data = await project(t, { "web/package.json": webManifest, "web/src/features/a.js": "",
    "web/ARCHITECTURE.md": "# Arquitectura\n\nSeguimos Bulletproof React; antes probamos Feature-Sliced Design.\nTodo en `src/features` y `src/lib`.\n",
    "web/docs/adr/0001.md": "# 1. Capas\n\nAdoptamos Feature-Sliced Design.\n",
    "api/package.json": JSON.stringify({ name: "api" }), "api/src/a.js": "", "api/ARCHITECTURE.md": "# Arquitectura\n\nHexagonal, en `src/domain`.\n",
    "cli/package.json": JSON.stringify({ name: "cli" }), "cli/src/core/main.js": "", "cli/ARCHITECTURE.md": "# Arquitectura\n\nUn monolito modular, en `src/core`.\n" });
  await chosen(data.root, "web", "bulletproof-react");
  await chosen(data.root, "cli", "current");
  await inspect(data, runner().run);
  assert.deepEqual(await documentsOf(data.root), []);
});

test("el riesgo de un hallazgo de documentación que engaña es alto: la documentación humana es del propietario (P3, 1.0.23)", () => {
  assert.equal(inspectionRisk({ severity: "media", dimension: "practicas", category: "documentacion-que-engana", fix_effect: "repositorio" }), "high");
});
