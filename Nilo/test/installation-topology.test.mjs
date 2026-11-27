import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join, sep } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { installationRepositories, scmFor } from "#core/scm";
import { nextAction } from "#work/next";

/**
 * Los repos de la instalación tienen un dueño por operación (R1, 1.0.24): una
 * decisión de `next` los calcula una vez y los comparte con lo que la lee
 * (lo sin dueño, los bloqueos de identidad). Hasta 1.0.23 cada repo recalculaba
 * la topología con un recorrido completo del árbol: N+3 recorridos por decisión.
 */

const git = (cwd, args) => execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });

async function repo(root, name) {
  const path = join(root, name);
  await mkdir(join(path, "src"), { recursive: true });
  await writeFile(join(path, "src", "base.mjs"), "export const base = 1;\n", "utf8");
  git(path, ["init", "-q"]); git(path, ["config", "core.autocrlf", "false"]);
  git(path, ["-c", "user.name=Base", "-c", "user.email=base@e.invalid", "add", "."]);
  git(path, ["-c", "user.name=Base", "-c", "user.email=base@e.invalid", "commit", "-q", "-m", "base"]);
  return path;
}

/** Una raíz sin git con `count` repos anidados, el primero con otro repo dentro. */
async function raiz(t, count) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-topology-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  process.env.NILO_HOME = join(parent, "home");
  const created = join(parent, "trabajo");
  await mkdir(created);
  for (let index = 0; index < count; index += 1) await repo(created, `app${String(index).padStart(2, "0")}`);
  await repo(join(created, "app00"), "interno");
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Trabajo", scm: "none" }));
  return resolveProject(created);
}

/** Cuántas veces se lista el directorio del primer repo anidado: sólo el recorrido de la topología entra en él. */
async function walksOf(run) {
  const original = fs.readdirSync;
  let walks = 0;
  fs.readdirSync = function counted(path, ...rest) {
    if (String(path).endsWith(`${sep}app00`)) walks += 1;
    return original.call(this, path, ...rest);
  };
  syncBuiltinESMExports();
  try { return { result: await run(), walks }; } finally { fs.readdirSync = original; syncBuiltinESMExports(); }
}

test("installationRepositories da la raíz primero y cada repo anidado, también dentro de otro", async (t) => {
  const root = await raiz(t, 2);
  assert.deepEqual(installationRepositories(root), [
    { prefix: "", path: root }, { prefix: "app00", path: join(root, "app00") },
    { prefix: "app00/interno", path: join(root, "app00", "interno") }, { prefix: "app01", path: join(root, "app01") }]);
  // Quien ya tiene la topología la pasa: el proveedor no vuelve a recorrer.
  const repositories = installationRepositories(root);
  const { result, walks } = await walksOf(() => scmFor(root, { repositories }).repositories());
  assert.equal(walks, 0);
  assert.deepEqual(result.map((entry) => entry.path), [".", "app00", "app00/interno", "app01"]);
});

for (const count of [1, 5, 20]) {
  test(`R1: una decisión de next con ${count} repos anidados recorre el árbol una vez`, async (t) => {
    const root = await raiz(t, count);
    await writeFile(join(root, "app00", "src", "nuevo.mjs"), "export const nuevo = 1;\n", "utf8");
    const { result, walks } = await walksOf(() => nextAction({ project: root }));
    assert.deepEqual(result.unowned?.paths, ["app00/src/nuevo.mjs"], "lo sin dueño sale igual");
    assert.equal(walks, 1, `la topología se recorrió ${walks} veces`);
  });
}
