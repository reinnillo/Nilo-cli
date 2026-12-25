import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { dependencyDrift } from "#execution/dependency-drift";

/**
 * Deriva de dependencias (H3, 9.0.0): lo instalado frente a lo que fija el
 * lockfile, con el registro que deja cada gestor. Sin lockfile, o con lo
 * instalado igual, no hay nada que decir.
 */

async function proyecto(t, files = {}) {
  const root = await mkdtemp(join(tmpdir(), "nilo-drift-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), typeof content === "string" ? content : JSON.stringify(content), "utf8");
  }
  return root;
}

const manifiesto = (dependencies = {}, devDependencies = {}) => ({ name: "app", version: "1.0.0", dependencies, devDependencies });

/** Un `package-lock.json` (v3) y su registro de lo instalado con las versiones dadas; `null` no instala ese paquete. */
function npm(locked, installed, { optional = [] } = {}) {
  const entries = (versions) => Object.fromEntries(Object.entries(versions).filter(([, version]) => version !== null)
    .map(([name, version]) => [`node_modules/${name}`, { version, ...(optional.includes(name) ? { optional: true } : {}) }]));
  return {
    "package-lock.json": { name: "app", lockfileVersion: 3, packages: { "": { name: "app" }, ...entries(locked) } },
    ...(installed ? { "node_modules/.package-lock.json": { name: "app", lockfileVersion: 3, packages: entries(installed) } } : {}),
  };
}

test("npm: lo instalado igual al lockfile no produce nada, y sin lockfile tampoco", async (t) => {
  const igual = await proyecto(t, { "package.json": manifiesto({ "left-pad": "^1.3.0" }), ...npm({ "left-pad": "1.3.0" }, { "left-pad": "1.3.0" }) });
  assert.deepEqual(await dependencyDrift(igual), []);
  const sinLockfile = await proyecto(t, { "package.json": manifiesto({ "left-pad": "^1.3.0" }) });
  assert.deepEqual(await dependencyDrift(sinLockfile), []);
});

test("npm: un lockfile más nuevo que lo instalado da el diagnóstico con el comando de instalación", async (t) => {
  const root = await proyecto(t, { "package.json": manifiesto({ "left-pad": "^1.3.0", chalk: "^5.0.0" }),
    ...npm({ "left-pad": "1.3.0", chalk: "5.3.0" }, { "left-pad": "1.1.0", chalk: "5.3.0" }) });
  const [deriva, ...resto] = await dependencyDrift(root);
  assert.deepEqual(resto, []);
  assert.deepEqual([deriva.code, deriva.manager, deriva.directory, deriva.command], ["DEPENDENCY-DRIFT", "npm", ".", "npm install"]);
  assert.deepEqual(deriva.changed, [{ name: "left-pad", locked: "1.3.0", installed: "1.1.0" }]);
  assert.deepEqual(deriva.missing, []);
  assert.match(deriva.detail, /left-pad 1\.1\.0 \(fija 1\.3\.0\).*se instala con npm install/);
});

test("npm: lo que el lockfile fija o package.json declara y no está instalado es deriva; un opcional de otra plataforma no", async (t) => {
  const root = await proyecto(t, { "package.json": manifiesto({ "left-pad": "^1.3.0" }, { vitest: "^2.0.0" }),
    ...npm({ "left-pad": "1.3.0", "@esbuild/linux-x64": "0.21.0", rimraf: "5.0.0" }, { "left-pad": "1.3.0", "@esbuild/linux-x64": null, rimraf: null },
      { optional: ["@esbuild/linux-x64"] }) });
  const [deriva] = await dependencyDrift(root);
  assert.deepEqual(deriva.missing, ["rimraf", "vitest"], "vitest es el caso de origen: declarada y sin instalar");
});

test("npm: sin node_modules es 'sin instalar'; con node_modules y sin registro no se sabe y no se dice", async (t) => {
  const sinInstalar = await proyecto(t, { "package.json": manifiesto({ "left-pad": "^1.3.0" }), ...npm({ "left-pad": "1.3.0" }, null) });
  const [deriva] = await dependencyDrift(sinInstalar);
  assert.equal(deriva.not_installed, true);
  assert.equal(deriva.command, "npm install");
  const sinRegistro = await proyecto(t, { "package.json": manifiesto({ "left-pad": "^1.3.0" }), ...npm({ "left-pad": "1.3.0" }, null),
    "node_modules/left-pad/package.json": { name: "left-pad", version: "1.3.0" } });
  assert.deepEqual(await dependencyDrift(sinRegistro), []);
  const sinDependencias = await proyecto(t, { "package.json": manifiesto(), ...npm({}, null) });
  assert.deepEqual(await dependencyDrift(sinDependencias), [], "un lockfile que no fija nada no tiene nada que instalar");
});

test("el lockfile que cuenta es el más cercano al cwd del comando, y el comando se instala en su directorio", async (t) => {
  const servicio = npm({ "left-pad": "1.3.0" }, { "left-pad": "1.0.0" });
  const root = await proyecto(t, { "package.json": manifiesto(), ...npm({}, {}),
    "svc/api/package.json": manifiesto({ "left-pad": "^1.3.0" }),
    ...Object.fromEntries(Object.entries(servicio).map(([path, content]) => [`svc/api/${path}`, content])) });
  assert.deepEqual(await dependencyDrift(root, "."), [], "la raíz está al día");
  const [deriva] = await dependencyDrift(root, "svc/api/src");
  assert.deepEqual([deriva.directory, deriva.command], ["svc/api", "npm install --prefix svc/api"]);
});

/** Pone `path` en la fecha `seconds` (época), para comparar lockfile y registro sin esperar. */
const fecha = (root, path, seconds) => utimes(join(root, path), seconds, seconds);

for (const { manager, lockfile, record, command } of [
  { manager: "pnpm", lockfile: "pnpm-lock.yaml", record: "node_modules/.pnpm/lock.yaml", command: "pnpm install" },
  { manager: "yarn", lockfile: "yarn.lock", record: "node_modules/.yarn-integrity", command: "yarn install" },
  { manager: "yarn", lockfile: "yarn.lock", record: ".yarn/install-state.gz", command: "yarn install" },
]) {
  test(`${manager} (${record}): un lockfile escrito después de la última instalación es deriva; uno igual o anterior, no`, async (t) => {
    const root = await proyecto(t, { "package.json": manifiesto({ "left-pad": "^1.3.0" }), [lockfile]: "lock\n", [record]: "installed\n" });
    await fecha(root, lockfile, 1_700_000_000);
    await fecha(root, record, 1_700_000_000);
    assert.deepEqual(await dependencyDrift(root), [], "igual");
    await fecha(root, record, 1_700_000_100);
    assert.deepEqual(await dependencyDrift(root), [], "instalado después");
    await fecha(root, lockfile, 1_700_000_200);
    const [deriva] = await dependencyDrift(root);
    assert.deepEqual([deriva.manager, deriva.lockfile, deriva.command], [manager, lockfile, command]);
    assert.match(deriva.detail, new RegExp(`${lockfile.replace(".", "\\.")} cambió después de la última instalación`));
  });
}

test("pnpm y yarn sin registro ni node_modules están sin instalar; bun no deja registro legible y no se dice nada", async (t) => {
  const pnpm = await proyecto(t, { "package.json": manifiesto({ "left-pad": "^1.3.0" }), "pnpm-lock.yaml": "lock\n" });
  assert.equal((await dependencyDrift(pnpm))[0].not_installed, true);
  const yarnPnp = await proyecto(t, { "package.json": manifiesto({ "left-pad": "^1.3.0" }), "yarn.lock": "lock\n", ".pnp.cjs": "pnp\n" });
  assert.deepEqual(await dependencyDrift(yarnPnp), [], "con Plug'n'Play no hay node_modules y no se sabe sin registro");
  const bun = await proyecto(t, { "package.json": manifiesto({ "left-pad": "^1.3.0" }), "bun.lock": "{}\n" });
  assert.deepEqual(await dependencyDrift(bun), []);
});
