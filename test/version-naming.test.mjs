import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { olderNumbering, releaseName } from "#core/release-order";
import { VERSION } from "#core/version";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { applyUpgrade, planUpgrade, rollbackUpgrade, verifyBackup } from "#install/migrations";

/** MT2 (1.8.0): lo que se lee de Nilo sólo usa su numeración de ahora; la anterior sale con su nombre. */

process.env.NILO_HOME = join(tmpdir(), `nilo-home-version-naming-${process.pid}`);
const PACKAGE = fileURLToPath(new URL("..", import.meta.url));

async function filesOf(folder) {
  const entries = await readdir(join(PACKAGE, folder), { recursive: true, withFileTypes: true });
  return entries.filter((entry) => entry.isFile() && /\.(mjs|md|json)$/.test(entry.name)).map((entry) => join(entry.parentPath, entry.name));
}

/** Los comentarios del código son historia para quien lo mantiene: nadie de fuera los lee. */
const withoutComments = (code) => code.replace(/(^|\s)\/\*[\s\S]*?\*\//g, "$1").replace(/(^|\s)\/\/[^\n]*/g, "$1");
// El nombre de un fichero (`UPGRADE-2.0.1-…`) no es una mención. Una versión de la 2 a la 22 no puede ser de la numeración de ahora, que va por la 1.
const OLDER = /(?<![\w.-])(?:[2-9]|1\d|2[0-2])\.(?:\d+\.\d+|x\b)/g;

/** Las menciones de una versión anterior que no dicen que lo es. */
function unnamed(text) {
  return [...text.matchAll(OLDER)].filter(({ 0: version, index }) => {
    const before = text.slice(Math.max(0, index - 40), index); const after = text.slice(index + version.length, index + version.length + 40);
    // Un valor suelto (el formato de un fichero) no es un texto; ni la versión de otro programa.
    if (/["'`]$/.test(before) && /^["'`]/.test(after)) return false;
    return !/((?:numeración anterior|earlier numbering) \(|schema |urn:nilo:schema:[a-z-]+|Claude Code )$/.test(before) && !/^,\s(?:de la numeración anterior|(?:from|in)\sthe\s+earlier\snumbering)/.test(after);
  }).map(({ index, 0: version }) => text.slice(Math.max(0, index - 60), index + version.length + 20).replace(/\s+/g, " "));
}

test("ningún texto del código ni de las plantillas nombra una versión anterior sin decir que lo es", async () => {
  assert.equal(unnamed("se retiró en 16.0.0: usa otra").length, 1);
  assert.equal(unnamed("desde 7.x").length, 1);
  assert.deepEqual(unnamed(`lo ${olderNumbering("16.0.0")}; "2.1.0"; schema 3.0.0; Nilo 1.8.0`), []);
  const found = [];
  for (const path of [...await filesOf("src"), ...await filesOf("templates")]) {
    const text = await readFile(path, "utf8");
    for (const mention of unnamed(path.endsWith(".mjs") ? withoutComments(text) : text)) found.push(`${path.slice(PACKAGE.length)}: …${mention}…`);
  }
  assert.deepEqual(found, []);
  assert.equal(releaseName({ version: "1.7.5", line: "1" }), "1.7.5");
  assert.equal(releaseName({ version: "22.8.0", line: null }), "una versión de la numeración anterior (22.8.0)");
});

test("el plan dice de qué Nilo a cuál va; la copia lleva la versión que la hizo, y una de 1.7.5 se verifica y se restaura", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "nilo-version-naming-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Copias" }));
  const manifestPath = join(root, ".Nilo", "manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  await writeFile(manifestPath, JSON.stringify({ ...manifest, product: { ...manifest.product, version: "1.7.5" } }));
  const guide = join(root, ".Nilo", "guides", "planning.md");
  await writeFile(guide, "la guía de 1.7.5\n");

  const plan = await planUpgrade({ project: root });
  assert.deepEqual([plan.from, plan.to], ["1.7.5", VERSION]);
  assert.deepEqual(plan.config_schema, { from: "3.0.0", to: "3.0.0" });
  const { backup } = await applyUpgrade({ project: root, apply: true });
  assert.equal(basename(dirname(backup)), VERSION);
  assert.notEqual(await readFile(guide, "utf8"), "la guía de 1.7.5\n");

  // Hasta 1.7.5 todas iban a `upgrades/2.1.0`, con el mismo formato.
  const upgrades = dirname(dirname(backup));
  await mkdir(join(upgrades, "2.1.0"), { recursive: true });
  const older = join(upgrades, "2.1.0", basename(backup));
  await rename(backup, older);
  assert.ok(await verifyBackup(older, { project: root }));
  // Fuera de su sitio, o la carpeta de una versión entera, no es una copia.
  for (const path of [join(upgrades, "2.1.0"), upgrades, join(root, ".Nilo"), join(older, "raw"), join(upgrades, "otra", basename(backup))]) {
    await assert.rejects(rollbackUpgrade({ project: root, backup: path }), /backup fuera de/);
  }
  assert.equal((await rollbackUpgrade({ project: root, backup: older, apply: true })).applied, true);
  assert.equal(await readFile(guide, "utf8"), "la guía de 1.7.5\n");
});
