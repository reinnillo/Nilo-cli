import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { structureCheck } from "#quality/structure";
import { PROJECT_GATE, answerHumanGate, readHumanGate } from "#work/human-gate";
import { STRUCTURE_QUESTION_KEY, STRUCTURE_YES, applyArchitecture, proposeArchitecture } from "#work/architecture-gate";
import { initRepository } from "./support/git-repo.mjs";
import { planningSession } from "./support/planning.mjs";

// E1 (22.8.0): límite de tamaño con trinquete como validación del proyecto
// (structure:check), y enforce_existing_debt decide si lo existente bloquea.

const CLI = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
const lines = (count) => Array.from({ length: count }, (_, index) => `const v${index} = ${index};`).join("\n") + "\n";

async function project(t, { install = true } = {}) {
  const parent = await realpath(await mkdtemp(join(tmpdir(), "nilo-structure-")));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, "proyecto");
  await mkdir(join(root, "src"), { recursive: true });
  if (install) await applyInstallPlan(await buildInstallPlan({ project: root, name: "Tamaño" }));
  const git = initRepository(root);
  await writeFile(join(root, ".gitignore"), "dist/\n.Nilo/runtime/\n");
  await writeFile(join(root, "src", "corto.js"), lines(50));
  await writeFile(join(root, "src", "grande.js"), lines(600));
  await writeFile(join(root, "package-lock.json"), lines(900));
  git("add", "-A"); git("commit", "-q", "-m", "base");
  return { root: install ? await resolveProject(root) : root, git };
}

async function setConfig(root, change) {
  const path = join(root, ".Nilo", "config.json");
  await writeFile(path, JSON.stringify(change(JSON.parse(await readFile(path, "utf8")))));
}

test("bajo el umbral y lo que ya era grande sin crecer pasan; crecer por encima y nacer por encima fallan", async (t) => {
  const { root } = await project(t);
  let report = await structureCheck(root);
  assert.deepEqual([report.ok, report.existing_over_threshold, report.max_file_lines], [true, 1, 400], "lo existente no bloquea: trinquete");
  await writeFile(join(root, "src", "corto.js"), lines(300));
  assert.equal((await structureCheck(root)).ok, true, "crecer bajo el umbral no es asunto del límite");
  await writeFile(join(root, "src", "grande.js"), lines(650));
  await writeFile(join(root, "src", "nuevo.js"), lines(420));
  report = await structureCheck(root);
  assert.equal(report.ok, false);
  assert.deepEqual(report.violations.map((entry) => [entry.path, entry.lines_before, entry.reason]),
    [["src/grande.js", 600, "creció por encima del umbral"], ["src/nuevo.js", null, "nace por encima del umbral"]]);
});

test("enforce_existing_debt decide si lo que ya estaba por encima bloquea", async (t) => {
  const { root } = await project(t);
  await setConfig(root, (config) => ({ ...config, adoption: { ...config.adoption, enforce_existing_debt: true } }));
  const report = await structureCheck(root);
  assert.equal(report.ok, false);
  assert.deepEqual(report.violations.map((entry) => [entry.path, entry.reason]), [["src/grande.js", "ya estaba por encima del umbral (enforce_existing_debt)"]]);
});

test("lo excluido, lo ignorado y los bloqueos de dependencias no cuentan; el umbral sale de quality.structure", async (t) => {
  const { root } = await project(t);
  await mkdir(join(root, "dist"), { recursive: true });
  await writeFile(join(root, "dist", "bundle.js"), lines(5000));
  await writeFile(join(root, "package-lock.json"), lines(1200));
  await setConfig(root, (config) => ({ ...config, quality: { ...config.quality, structure: { max_file_lines: 100, exclude: ["src/grande.js"] } } }));
  await writeFile(join(root, "src", "grande.js"), lines(900));
  const report = await structureCheck(root);
  assert.deepEqual([report.ok, report.max_file_lines], [true, 100]);
});

test("la CLI corre sin instalación (el árbol aislado de un bloque) y sale con 1 cuando falla", async (t) => {
  const { root } = await project(t, { install: false });
  await writeFile(join(root, "src", "grande.js"), lines(700));
  const run = spawnSync(process.execPath, [CLI, "structure:check"], { cwd: root, encoding: "utf8" });
  assert.equal(run.status, 1, run.stderr);
  assert.equal(JSON.parse(run.stdout).violations[0].path, "src/grande.js");
});

test("architecture:propose propone el límite en el mismo lote; aceptado, queda como validación lint del proyecto", async (t) => {
  const { root } = await project(t);
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "app" }));
  const sessionId = await planningSession(root);
  await proposeArchitecture({ project: root, sessionId });
  const question = (await readHumanGate(root, PROJECT_GATE)).questions.find((entry) => entry.key === STRUCTURE_QUESTION_KEY);
  assert.match(question.question, /archivos de más de 400 líneas sigan creciendo/);
  await answerHumanGate({ project: root, initiative: PROJECT_GATE, questionId: question.id, choice: STRUCTURE_YES });
  const result = await applyArchitecture({ project: root, sessionId });
  assert.ok(result.applied.some((entry) => entry.validation === "structure"));
  const config = JSON.parse(await readFile(join(root, ".Nilo", "config.json"), "utf8"));
  assert.deepEqual(config.quality.validations.find((entry) => entry.id === "structure"), { id: "structure", category: "lint", scope: ".", command: "nilo structure:check" });
  // No se vuelve a preguntar ni a añadir.
  await proposeArchitecture({ project: root, sessionId });
  assert.equal((await readHumanGate(root, PROJECT_GATE)).questions.filter((entry) => entry.key === STRUCTURE_QUESTION_KEY).length, 1);
});
