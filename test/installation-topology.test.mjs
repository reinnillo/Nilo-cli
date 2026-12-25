import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import childProcess, { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join, sep } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { installationRepositories, scmFor } from "#core/scm";
import { nextAction } from "#work/next";
import { openingBase, reservedChanges } from "#work/reservations";
import { autonomyHook } from "#agents/relay";
import { proyectoGrande } from "./support/large-project.mjs";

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

/** Cuántas veces se entra en el primer repo anidado: se cuenta en una carpeta suya, porque para saber que es un repo basta listar la de fuera (CE1, 1.8.0). */
async function walksOf(run, repository = "app00") {
  const original = fs.readdirSync;
  let walks = 0;
  fs.readdirSync = function counted(path, ...rest) {
    if (String(path).endsWith(`${sep}${join(repository, "src")}`)) walks += 1;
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

/** Los procesos de git que lanza `run`, por sus dos primeros argumentos, y cuáles de ellos bloquean. */
async function gitProcessesOf(run) {
  const methods = ["execFileSync", "spawnSync", "execFile", "spawn"];
  const originals = Object.fromEntries(methods.map((name) => [name, childProcess[name]]));
  const launched = [];
  const synchronous = [];
  for (const name of methods) {
    childProcess[name] = function counted(command, args, ...rest) {
      if (command === "git") {
        launched.push(args.slice(0, 2).join(" "));
        if (name.endsWith("Sync")) synchronous.push(args.slice(0, 2).join(" "));
      }
      return originals[name].call(this, command, args, ...rest);
    };
  }
  syncBuiltinESMExports();
  try { return { result: await run(), launched, synchronous }; } finally { Object.assign(childProcess, originals); syncBuiltinESMExports(); }
}

test("N3: con 20 repos anidados, headId lee las cabezas sin bloquear y da la misma revisión", async (t) => {
  const root = await raiz(t, 20);
  const nested = installationRepositories(root).filter(({ prefix }) => prefix);
  const heads = nested.map(({ prefix, path }) => `${encodeURIComponent(prefix)}@${execFileSync("git", ["rev-parse", "HEAD"], { cwd: path, encoding: "utf8" }).trim()}`);
  const { result, launched, synchronous } = await gitProcessesOf(() => scmFor(root).headId());
  assert.deepEqual(synchronous, [], "ningún proceso de git bloquea al leer las cabezas");
  assert.equal(launched.length, nested.length, "un rev-parse por repo anidado (la raíz sin git es su instantánea)");
  // La revisión compuesta: la raíz (su instantánea) primero y cada repo con su HEAD, en el orden de los repos.
  const [own, ...rest] = result.split(";");
  assert.match(own, /^repos:.@/);
  assert.deepEqual(rest, heads);
});

test("N1: con 20 repos anidados, medir lo sin dueño lanza un git por repo y ninguno verifica lo que la topología sabe; decidir no lanza ninguno", async (t) => {
  const root = await raiz(t, 20);
  await writeFile(join(root, "app07", "src", "nuevo.mjs"), "export const nuevo = 1;\n", "utf8");
  // Desde RD2 (1.6.0) la decisión enseña la última medida; la medida en vivo es la de next --detail unowned y el cierre del turno.
  assert.deepEqual((await gitProcessesOf(() => nextAction({ project: root }))).launched.filter((args) => args.startsWith("status")), [], "decidir no lee el estado de ningún repo");
  const { result, launched } = await gitProcessesOf(() => nextAction({ project: root, liveUnowned: true }));
  assert.deepEqual(result.unowned?.paths, ["app07/src/nuevo.mjs"]);
  assert.deepEqual(launched.filter((args) => args.startsWith("rev-parse")), [], "los repos de la topología son raíces conocidas");
  assert.equal(launched.length, 21, `una lectura del estado por repo (20 y el de dentro de app00): ${launched.join(", ")}`);
});

test("M1: con 8 repos anidados, abrir un ciclo, medir, montar y congelar no bloquean con ningún proceso por repo y dan lo mismo en el orden de los repos", async (t) => {
  const root = await raiz(t, 8);
  const names = installationRepositories(root).map(({ prefix }) => prefix).filter(Boolean);
  for (const [index, { prefix, path }] of installationRepositories(root).entries()) {
    if (!prefix) continue;
    git(path, ["config", "user.name", "Base"]); git(path, ["config", "user.email", "base@e.invalid"]);
    await writeFile(join(path, "src", "base.mjs"), `export const base = ${index + 10};\n`, "utf8");
  }
  const changed = names.map((name) => `${name}/src/base.mjs`);
  const reservation = { patterns: ["**"] };
  const base = await scmFor(root).headId();
  const directory = join(root, "..", "montaje");
  const steps = {
    abrir: () => openingBase(root, reservation).then((opened) => opened.open_changes),
    medir: () => reservedChanges(root, reservation, base).then((measured) => measured.paths),
    peso: () => scmFor(root).diffStat(base, changed).then((stat) => stat.split("\n").filter((line) => line.endsWith("/:")).map((line) => `${line.slice(0, -2)}/src/base.mjs`)),
    montar: async () => { await scmFor(root).materialize(base, directory); return changed.filter((path) => fs.readFileSync(join(directory, path), "utf8") === "export const base = 1;\n"); },
    desmontar: async () => { await scmFor(root).dematerialize(directory); return fs.existsSync(directory) ? [] : changed; },
    congelar: async () => (await scmFor(root).commitPaths(changed, ["feat: varios repos"])).commits.flatMap((commit) => commit.paths),
    comparar: async () => (await scmFor(root).changedPaths(base, "HEAD")).map((change) => change.path),
    identidad: async () => ((await scmFor(root).canCommit(changed)).ok ? changed : []),
    ascendencia: async () => (await scmFor(root).isAncestor(base, "HEAD") && await scmFor(root).hasRevision(base) && (await scmFor(root).log(base, "HEAD")).length === names.length ? changed : []),
  };
  for (const [name, step] of Object.entries(steps)) {
    const { result, synchronous } = await gitProcessesOf(step);
    assert.deepEqual(synchronous, [], `${name}: ningún proceso de git bloquea`);
    // Abrir y medir dan sus rutas ordenadas; lo demás, en el orden de los repos.
    assert.deepEqual(result, ["abrir", "medir"].includes(name) ? [...changed].sort() : changed, name);
  }
});

test("N1: el conjunto sucio de un repo sale de un solo proceso y es el mismo en cada familia", async (t) => {
  const root = await raiz(t, 1);
  const app = join(root, "app00");
  await writeFile(join(app, ".gitignore"), "*.log\n", "utf8");
  for (const name of ["borrado", "renombrado", "modificado"]) await writeFile(join(app, "src", `${name}.mjs`), `${name}\n`, "utf8");
  git(app, ["-c", "user.name=Base", "-c", "user.email=base@e.invalid", "add", "."]);
  git(app, ["-c", "user.name=Base", "-c", "user.email=base@e.invalid", "commit", "-q", "-m", "familias"]);
  await writeFile(join(app, "src", "modificado.mjs"), "otro\n", "utf8");
  await rm(join(app, "src", "borrado.mjs"));
  git(app, ["mv", "src/renombrado.mjs", "src/nuevo-nombre.mjs"]);
  await mkdir(join(app, "nueva", "honda"), { recursive: true });
  await writeFile(join(app, "nueva", "honda", "x.mjs"), "x\n", "utf8");
  await writeFile(join(app, "ruido.log"), "ignorado\n", "utf8");
  await writeFile(join(app, "interno", "src", "dentro.mjs"), "dentro\n", "utf8");
  const { result, launched } = await gitProcessesOf(() => scmFor(root).workingTreePaths());
  assert.deepEqual(result.sort(), ["app00/interno/src/dentro.mjs", "app00/nueva/honda/x.mjs", "app00/src/borrado.mjs",
    "app00/src/modificado.mjs", "app00/src/nuevo-nombre.mjs"]);
  assert.deepEqual(launched.filter((args) => !args.startsWith("rev-parse")), ["status --porcelain=v2", "status --porcelain=v2"], "un proceso por repo");
});

test("N3: el hook Stop decide y mide su progreso recorriendo la topología una vez", async (t) => {
  // Con units abiertas, para que el hook siga y mida su progreso.
  const root = await proyectoGrande(t, { units: 2, repos: 5 });
  const { result, walks } = await walksOf(() => autonomyHook({ project: root, input: { hook_event_name: "Stop", session_id: "sesion-topologia" } }), "app-000");
  assert.equal(result.decision, "block", "el hook siguió hasta medir el progreso (progressKey)");
  assert.equal(walks, 1, `la topología se recorrió ${walks} veces`);
});

test("N5: el hook Stop decide y mide su progreso con un proceso de git por repo", async (t) => {
  const root = await proyectoGrande(t, { units: 2, repos: 5 });
  const { result, launched } = await gitProcessesOf(() => autonomyHook({ project: root, input: { hook_event_name: "Stop", session_id: "sesion-procesos" } }));
  assert.equal(result.decision, "block", "el hook siguió hasta medir el progreso (progressKey)");
  assert.deepEqual(launched, Array(5).fill("status --porcelain=v2"), "el estado de cada repo trae su cabeza: ningún rev-parse");
});

for (const count of [1, 5, 20]) {
  test(`R1: una decisión de next con ${count} repos anidados recorre el árbol una vez`, async (t) => {
    const root = await raiz(t, count);
    await writeFile(join(root, "app00", "src", "nuevo.mjs"), "export const nuevo = 1;\n", "utf8");
    const { result, walks } = await walksOf(() => nextAction({ project: root, liveUnowned: true }));
    assert.deepEqual(result.unowned?.paths, ["app00/src/nuevo.mjs"], "lo sin dueño sale igual");
    assert.equal(walks, 1, `la topología se recorrió ${walks} veces`);
  });
}
