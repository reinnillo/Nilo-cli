import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { cliEntry, temporaryCopy } from "#core/cli-entry";
import { VERSION } from "#core/version";
import { installTimer } from "#autonomy/timer";

/** Lo que Nilo deja escrito para después no puede apuntar a la copia de npx, que se borra (1.8.0). */
const windows = process.platform === "win32";

/** Una carpeta del PATH con la orden `nilo` como la deja npm. */
async function prefix(root, { version = VERSION, name = "nilo-cli" } = {}) {
  const packages = windows ? join(root, "node_modules") : join(root, "lib", "node_modules");
  const entry = join(packages, "nilo-cli", "bin", "nilo.mjs");
  await mkdir(join(entry, ".."), { recursive: true });
  await writeFile(entry, "");
  await writeFile(join(packages, "nilo-cli", "package.json"), JSON.stringify({ name, version }));
  const directory = windows ? root : join(root, "bin");
  await mkdir(directory, { recursive: true });
  if (!windows) await symlink(entry, join(directory, "nilo"));
  return { directory, entry: await realpath(entry) };
}

test("desde npx se guarda la ruta de la orden instalada; las demás copias guardan la suya", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "nilo-entrada-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const npx = await prefix(join(root, "_npx", "0a1b"));
  const current = await prefix(join(root, "actual"));
  const old = await prefix(join(root, "vieja"), { version: "1.0.22" });
  const other = await prefix(join(root, "otra"), { name: "nilo-de-otro" });
  const path = (...entries) => ({ PATH: entries.map((entry) => entry.directory).join(delimiter) });
  assert.ok(temporaryCopy(npx.entry));
  assert.equal(cliEntry({ own: npx.entry, env: path(npx, other, old, current) }), current.entry);
  assert.equal(cliEntry({ own: npx.entry, env: path(npx, other, old) }), npx.entry, "sin una que sirva, la suya: en ese momento funciona");
  assert.equal(cliEntry({ own: old.entry, env: path(current) }), old.entry, "una instalada se guarda a sí misma");
  assert.equal(temporaryCopy(cliEntry()), false);
});

test("un temporizador no se pone si arrancaría la copia temporal", async () => {
  await assert.rejects(installTimer({ files: [], enable: [] }, { cli: "/home/a/.npm/_npx/0a/node_modules/nilo-cli/bin/nilo.mjs", run: () => assert.fail("no se llega a poner") }), /TEMPORARY.*npm install -g nilo-cli/);
  assert.deepEqual(await installTimer({ files: [], enable: [] }, { run: () => ({ code: 0 }) }), []);
});
