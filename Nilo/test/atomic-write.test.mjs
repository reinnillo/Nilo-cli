import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, open, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { writeJsonAtomic, writeTextAtomic } from "#core/json";

/**
 * Una escritura atómica no falla porque otro proceso esté leyendo el fichero
 * (21.5.0). En Windows, el rename que la hace atómica no reemplaza un destino
 * abierto: el supervisor de un run moría al escribir su final mientras quien
 * lo espera releía run.json.
 */
async function scratch(t) {
  const directory = await mkdtemp(join(tmpdir(), "nilo atomic "));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

for (const [name, write, expected] of [
  ["writeJsonAtomic", (path) => writeJsonAtomic(path, { status: "COMPLETED" }), `{\n  "status": "COMPLETED"\n}\n`],
  ["writeTextAtomic", (path) => writeTextAtomic(path, "final\n"), "final\n"],
]) {
  test(`${name} reemplaza un fichero que otro lector tiene abierto y no deja temporales`, async (t) => {
    const directory = await scratch(t);
    const path = join(directory, "run.json");
    await writeFile(path, "{}\n", "utf8");
    const reader = await open(path, "r");
    const closing = new Promise((done) => setTimeout(() => reader.close().then(done), 100));
    await write(path);
    await closing;
    assert.equal(await readFile(path, "utf8"), expected);
    assert.deepEqual(await readdir(directory), ["run.json"]);
  });
}

test("si el destino no se puede reemplazar por otra causa, el error sale y no queda el temporal", async (t) => {
  const directory = await scratch(t);
  const target = join(directory, "es-un-directorio");
  await writeFile(join(directory, "otro"), "x", "utf8");
  await mkdir(join(target, "dentro"), { recursive: true });
  await assert.rejects(writeTextAtomic(target, "x"));
  assert.deepEqual((await readdir(directory)).sort(), ["es-un-directorio", "otro"]);
});
