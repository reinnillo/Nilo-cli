import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { harnessPaths } from "#core/paths";
import { captureCandidate, failedContent, listFailedCandidates, storeFailedCandidate } from "#execution/failed-candidates";
import { readBlockRecord } from "#work/block-record";
import { blockOf } from "#work/blocks";
import { listFailures } from "#quality/failure-checks";
import { FAIL_CHECK, UNIT, auditarBloque, entregar, gitIn, proyecto } from "./support/code-cycle.mjs";

/** RF1, 1.6.1: lo que reprobó un bloque se puede recuperar tal cual después de corregirlo. */

process.env.NILO_HOME = join(tmpdir(), `nilo-home-failed-${process.pid}`);

async function carpeta(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-reprobado-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  return parent;
}

test("lo reprobado se recupera byte a byte tras corregirlo, con su base, sus fallos y su causa; un PASS no guarda nada (RF1)", async (t) => {
  const root = await proyecto(await carpeta(t), "reprobado");
  const binary = Buffer.from([0, 255, 13, 10, 7]);
  await entregar(root);
  await writeFile(join(root, "src", "nuevo.bin"), binary);
  await writeFile(join(root, "src", "base.mjs"), "export const base = 'mal';\r\n");
  const base = gitIn(root, ["rev-parse", "HEAD"]);
  await auditarBloque(root, { checks: [FAIL_CHECK] });
  // El developer lo corrige.
  await writeFile(join(root, "src", "base.mjs"), "export const base = 2;\n");
  await rm(join(root, "src", "nuevo.bin"));

  const [record, ...rest] = await listFailedCandidates(root);
  assert.equal(rest.length, 0);
  assert.equal(record.base, base);
  const contents = Object.fromEntries(await Promise.all(record.files.map(async (file) => [file.path, await failedContent(root, file)])));
  assert.deepEqual(contents["src/nuevo.bin"], binary);
  assert.equal(contents["src/base.mjs"].toString(), "export const base = 'mal';\r\n");
  assert.deepEqual([record.units[0].unit, record.units[0].round, record.units[0].failures[0].check], [UNIT, 1, FAIL_CHECK.check]);
  assert.ok(record.units[0].failures.every((failure) => failure.cause));
  const blocks = await readBlockRecord(root, (await blockOf(root, UNIT)).ref);
  assert.equal(blocks.entries.at(-1).failed_candidate.id, record.id);

  assert.deepEqual((await listFailures({ project: root })).failures.map((entry) => [entry.unit, entry.provable]), [[UNIT, false]], "sin una entrega aprobada no hay con qué comparar");
  await entregar(root);
  await auditarBloque(root);
  assert.equal((await listFailures({ project: root })).failures[0].provable, true);
  assert.equal((await listFailedCandidates(root)).length, 1, "el PASS no guarda nada");
});

test("un fichero borrado consta como borrado; credenciales y ficheros grandes quedan fuera y se dice (RF1)", async (t) => {
  const tree = await carpeta(t);
  await writeFile(join(tree, "a.mjs"), "1");
  await writeFile(join(tree, ".env.local"), "CLAVE=1");
  await writeFile(join(tree, "grande.sql"), Buffer.alloc(1024 * 1024 + 1));
  const { files, omitted } = await captureCandidate(tree, ["a.mjs", "borrado.mjs", ".env.local", "grande.sql"]);
  // Un ejemplo de configuración se guarda, salvo con una clave dentro (AM2, 1.8.2).
  await writeFile(join(tree, ".env.example"), "TOKEN=\nHOST=interno.local\n");
  await writeFile(join(tree, ".env.sample"), "TOKEN=q8Zr71LmPw0x\n");
  const examples = await captureCandidate(tree, [".env.example", ".env.sample"]);
  assert.deepEqual([examples.files.map((file) => file.path), examples.omitted], [[".env.example"], [{ path: ".env.sample", reason: "credential" }]]);
  assert.deepEqual(files.map((file) => [file.path, file.bytes?.toString() ?? null]), [["a.mjs", "1"], ["borrado.mjs", null]]);
  assert.deepEqual(omitted, [{ path: ".env.local", reason: "credential" }, { path: "grande.sql", reason: "too-large" }]);
});

test("lo vencido se borra con el contenido que ya nadie nombra, y un contenido alterado no se da por bueno (RF1)", async (t) => {
  const parent = await carpeta(t);
  await mkdir(join(parent, ".Nilo", "runtime"), { recursive: true });
  const keep = async (at, entries) => {
    const tree = await mkdtemp(join(parent, "arbol-"));
    for (const [path, text] of Object.entries(entries)) await writeFile(join(tree, path), text);
    return storeFailedCandidate(parent, { block: "x/B-000", base: "abc", captured: await captureCandidate(tree, Object.keys(entries)), units: [], at });
  };
  await keep("2026-01-01T00:00:00.000Z", { "a.mjs": "vieja", "b.mjs": "compartida" });
  const current = await keep("2026-06-01T00:00:00.000Z", { "a.mjs": "nueva", "b.mjs": "compartida" });
  assert.deepEqual((await listFailedCandidates(parent)).map((record) => record.id), [current.id]);
  const objects = join(harnessPaths(parent).failures, "objects");
  assert.deepEqual(await Promise.all((await readdir(objects)).map((name) => readFile(join(objects, name), "utf8"))).then((all) => all.sort()), ["compartida", "nueva"]);
  await writeFile(join(objects, current.files[0].sha256), "otra");
  await assert.rejects(failedContent(parent, current.files[0]), /FAILED-CANDIDATE-CORRUPT/);
});
