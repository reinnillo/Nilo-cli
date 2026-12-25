import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { UI_VENDOR } from "#view/bundle";
import { exportView } from "#view/export";
import { answerHumanGate } from "#work/human-gate";
import { FIXTURE_PLACEMENT, declareHumanGateAsPlanner, withClosedSibling } from "./support/planning.mjs";
import { UNIT, entregar, proyecto } from "./support/code-cycle.mjs";

/**
 * La copia para compartir (S3, 18.1.0): un solo HTML sin nada que pedir fuera,
 * con el modelo, la actividad y los ficheros dentro, y un texto que intenta
 * cerrar el `<script>` no lo cierra.
 */

const bin = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
const TRAP = "¿Vale </script><script>alert(1)</script> como respuesta?";

async function exported(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-copia-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, "copia");
  await withClosedSibling(root, UNIT);
  await entregar(root);
  await declareHumanGateAsPlanner({ project: root, initiative: FIXTURE_PLACEMENT.initiativeId, questions: [{ header: "Trampa", question: TRAP,
    options: [{ label: "Sí", description: "Vale" }, { label: "No", description: "No vale" }], affects: [UNIT] }] });
  return { root, out: join(parent, "salida", "vista.html") };
}

/** El JSON incrustado tal como lo leerá la página. */
const embedded = (html) => JSON.parse(/<script id="nilo-data" type="application\/json">([\s\S]*?)<\/script>/.exec(html)[1]);

test("un solo HTML con el modelo, la actividad y los ficheros dentro, sin pedir nada fuera", async (t) => {
  const { root, out } = await exported(t);
  const result = await exportView({ project: root, out });
  assert.equal(result.file, out);
  const html = await readFile(out, "utf8");
  assert.equal(result.bytes, Buffer.byteLength(html));
  assert.doesNotMatch(html, /<(link|script|img|iframe)\b[^>]*\b(src|href)=/, "nada que cargar de fuera");
  const data = embedded(html);
  assert.equal(data.view.project.name, "Hasta DONE");
  assert.ok(data.activity.length > 0);
  assert.ok(data.files.length >= result.embedded && result.embedded > 0);
  assert.ok(data.contents[".Nilo/config.json"].data.project);
  assert.equal(data.view.gate.initiatives[0].questions[0].question, TRAP, "el texto llega entero");
});

test("un texto con </script> no cierra el script de los datos", async (t) => {
  const { root, out } = await exported(t);
  await exportView({ project: root, out });
  const html = await readFile(out, "utf8");
  const scripts = html.match(/<script[\s>]/g) ?? [];
  // El de datos, uno por librería de terceros (R1, 22.3.0) y el de la página, ninguno más.
  assert.equal(scripts.length, 2 + UI_VENDOR.length);
  assert.equal(html.match(/<\/script>/g).length, 2 + UI_VENDOR.length);
});

test("la respuesta literal se muestra en vivo, pero la copia oculta secretos reconocibles", async (t) => {
  const { root, out } = await exported(t);
  await answerHumanGate({ project: root, initiative: FIXTURE_PLACEMENT.initiativeId, questionId: "Q-001", other: "token=secreto123456" });
  await exportView({ project: root, out });
  const html = await readFile(out, "utf8");
  assert.doesNotMatch(html, /secreto123456/);
  const data = embedded(html);
  assert.equal(data.view.work.parts[0].decisions[0].answer.choice.other, "token=[REDACTADO]");
});

test("nilo view --export escribe la copia y dice dónde", async (t) => {
  const { root, out } = await exported(t);
  const run = spawnSync(process.execPath, [bin, "view", "--export", out, "--project", root], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout).file, out);
  assert.match(await readFile(out, "utf8"), /^<!doctype html>/);
});

test("guardar la copia cuesta en proporción a los ficheros: el inventario se recorre una vez, no una por fichero (IW3, 1.8.0)", async (t) => {
  const { root, out } = await exported(t);
  const reads = new URL("./support/fs-reads.mjs", import.meta.url).href;
  const cost = async (files) => {
    const directory = join(root, ".Nilo", "exploration", "relleno");
    await mkdir(directory, { recursive: true });
    for (let index = 0; index < files; index += 1) await writeFile(join(directory, `${index}.json`), `{"n":${index}}`);
    const run = spawnSync(process.execPath, ["--import", reads, bin, "view", "--project", root, "--export", out], { encoding: "utf8", timeout: 120_000 });
    assert.equal(run.status, 0, run.stderr);
    const data = embedded(await readFile(out, "utf8"));
    assert.equal(Object.keys(data.contents).filter((path) => path.includes("/relleno/")).length, files, "van todos los ficheros");
    return Number(/NILO_FS_READS=(\d+)/.exec(run.stderr)[1]);
  };
  const [few, many] = [await cost(10), await cost(60)];
  assert.ok((many - few) / 50 <= 5, `cada fichero de más cuesta ${(many - few) / 50} lecturas`);
});

test("la copia que saca un agente va en el idioma del propietario", async (t) => {
  const { root, out } = await exported(t);
  const run = spawnSync(process.execPath, [bin, "view", "--export", out, "--project", root], { encoding: "utf8", env: { ...process.env, CLAUDECODE: "1", NILO_LANG: "es", NILO_AGENT_LANG: "en" } });
  assert.equal(run.status, 0, run.stderr);
  const html = await readFile(out, "utf8");
  assert.match(html, /<html lang="es"/);
  const { activity } = embedded(html);
  assert.ok(activity.length && activity.every(({ title }) => !/\b(?:the|was|for|is)\b/i.test(title)), JSON.stringify(activity.map(({ title }) => title)));
});
