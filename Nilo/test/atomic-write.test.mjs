import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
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

test("en Windows se insiste con todos los códigos de un fichero ocupado, y el que dura sale tal cual", { skip: process.platform !== "win32" }, async (t) => {
  const directory = await scratch(t);
  const path = join(directory, "run.json");
  const real = fs.rename;
  t.after(() => { fs.rename = real; syncBuiltinESMExports(); });
  /** `rename` falla `times` veces con `code`, y después es el de verdad. */
  const failing = (code, times) => {
    let calls = 0;
    fs.rename = async (...args) => { calls += 1; if (calls <= times) throw Object.assign(new Error(`${code}: rename`), { code }); return real(...args); };
    syncBuiltinESMExports();
    return () => calls;
  };
  for (const code of ["EPERM", "EACCES", "EBUSY", "UNKNOWN"]) {
    const calls = failing(code, 2);
    await writeTextAtomic(path, code);
    assert.equal(calls(), 3, code);
    assert.equal(await readFile(path, "utf8"), code);
  }
  failing("UNKNOWN", Infinity);
  await assert.rejects(writeTextAtomic(path, "nunca"), { code: "UNKNOWN" });
  const other = failing("ENOSPC", Infinity);
  await assert.rejects(writeTextAtomic(path, "nunca"), { code: "ENOSPC" });
  assert.equal(other(), 1, "lo que no es un fichero ocupado no se repite");
  assert.equal(await readFile(path, "utf8"), "UNKNOWN");
  assert.deepEqual(await readdir(directory), ["run.json"]);
});

test("si el destino no se puede reemplazar por otra causa, el error sale y no queda el temporal", async (t) => {
  const directory = await scratch(t);
  const target = join(directory, "es-un-directorio");
  await writeFile(join(directory, "otro"), "x", "utf8");
  await mkdir(join(target, "dentro"), { recursive: true });
  await assert.rejects(writeTextAtomic(target, "x"));
  assert.deepEqual((await readdir(directory)).sort(), ["es-un-directorio", "otro"]);
});
