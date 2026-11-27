import test from "node:test";
import assert from "node:assert/strict";
import fsPromises from "node:fs/promises";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { writeTextAtomic } from "#core/json";
import { scopedText, withReadScope } from "#core/read-scope";
import { nextAction } from "#work/next";
import { proyectoGrande } from "./support/large-project.mjs";

/**
 * El ámbito de lectura de una decisión (N2, 1.0.24): dentro, cada árbol, cada
 * unit y cada run se lee una vez; fuera, cada lectura va al disco. Con 200 units
 * una decisión de `next` leía 4 veces el árbol de cada unit, 4 su run y 5 su
 * documento: 9.290 operaciones de fichero.
 */

process.env.NILO_HOME = join(tmpdir(), `nilo-home-read-scope-${process.pid}`);

async function folder(t) {
  const path = await mkdtemp(join(tmpdir(), "nilo-read-scope-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

test("fuera de un ámbito cada lectura ve el disco; dentro, la primera vale para todas", async (t) => {
  const path = join(await folder(t), "doc.json");
  await writeFile(path, "uno", "utf8");
  assert.equal(await scopedText(path), "uno");
  await writeFile(path, "dos", "utf8");
  assert.equal(await scopedText(path), "dos", "sin ámbito no se guarda nada");
  await withReadScope(async () => {
    assert.equal(await scopedText(path), "dos");
    await writeFile(path, "tres", "utf8");
    assert.equal(await scopedText(path), "dos", "dentro del ámbito, la primera lectura");
  });
  assert.equal(await scopedText(join(await folder(t), "falta.json")), null, "lo que no existe es null");
});

test("dentro de un ámbito, lo escrito con writeTextAtomic se vuelve a leer; dos ámbitos no se ven", async (t) => {
  const path = join(await folder(t), "doc.json");
  await writeFile(path, "uno", "utf8");
  await withReadScope(async () => {
    assert.equal(await scopedText(path), "uno");
    await writeTextAtomic(path, "dos");
    assert.equal(await scopedText(path), "dos");
  });
  const seen = await Promise.all([withReadScope(() => scopedText(path)), withReadScope(async () => {
    await writeTextAtomic(path, "tres");
    return scopedText(path);
  })]);
  assert.deepEqual(seen, ["dos", "tres"]);
});

test("un ámbito abierto dentro de otro es el mismo: lo leído fuera vale dentro", async (t) => {
  const path = join(await folder(t), "doc.json");
  await writeFile(path, "uno", "utf8");
  await withReadScope(async () => {
    assert.equal(await scopedText(path), "uno");
    await writeFile(path, "dos", "utf8");
    assert.equal(await withReadScope(() => scopedText(path)), "uno");
  });
});

test("N2: una decisión de next con 20 units en curso lee cada árbol, cada unit y cada run una vez", async (t) => {
  const root = await proyectoGrande(t, { units: 20 });
  const original = fsPromises.readFile;
  const reads = new Map();
  fsPromises.readFile = function counted(path, ...rest) {
    const key = String(path);
    if (/initiative\.json$|[\\/]units[\\/]|[\\/]code-runs[\\/]|[\\/]reservations[\\/]|OWNER\.md$/.test(key)) reads.set(key, (reads.get(key) ?? 0) + 1);
    return original.call(this, path, ...rest);
  };
  syncBuiltinESMExports();
  let payload;
  try { payload = await nextAction({ project: root }); } finally { fsPromises.readFile = original; syncBuiltinESMExports(); }
  assert.equal(payload.in_flight.length, 19, "la decisión es la de siempre: las units en curso");
  assert.ok(reads.size >= 40, `se leyeron el árbol, las units y los runs: ${reads.size}`);
  // El diario mide cada documento del almacén (`.Nilo/work/`) por sus bytes, no por su texto: una lectura suya más.
  const allowed = (path) => (/[\\/]\.Nilo[\\/]work[\\/]/.test(path) ? 2 : 1);
  const repeated = [...reads].filter(([path, count]) => count > allowed(path)).map(([path, count]) => `${count} ${path}`);
  assert.deepEqual(repeated, [], "nada se lee más de una vez en la decisión");
});
