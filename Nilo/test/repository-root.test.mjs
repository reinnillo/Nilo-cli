import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { blobAt, changedPaths, git, hashWorkingFile, isAncestor, workingTreePaths } from "#core/git";
import { reservedChanges } from "#work/reservations";

// Invariante de 6.0.2 (#74): un proyecto Nilo es la raiz de su repositorio.
// Desde un subdirectorio, la capa git falla cerrado en vez de medir el
// repositorio entero con rutas que ningun write-set nombra.

const run = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function initRepository(root) {
  run(root, ["init", "-q"]);
  run(root, ["config", "user.email", "nilo@example.invalid"]);
  run(root, ["config", "user.name", "Nilo Test"]);
  run(root, ["config", "core.autocrlf", "false"]);
}

async function write(root, path, content) {
  await mkdir(join(root, path, ".."), { recursive: true });
  await writeFile(join(root, path), content);
}

// El proyecto `finance` con su propio fichero, y un Harness antiguo al lado.
async function layout(parent, { ownRepository }) {
  const top = join(parent, "ITResolve");
  const project = join(top, "finance");
  await mkdir(project, { recursive: true });
  await write(top, ".harness/config.json", "{}\n");
  await write(top, ".harness/prompts/a.md", "# a\n");
  await write(project, "apps/x/index.css", "body {}\n");
  await applyInstallPlan(await buildInstallPlan({ project, name: "Finance" }));
  if (ownRepository) {
    initRepository(project);
    run(project, ["add", "."]); run(project, ["commit", "-q", "-m", "baseline"]);
  }
  initRepository(top);
  run(top, ["add", "."]); run(top, ["commit", "-q", "-m", "baseline"]);
  const base = run(ownRepository ? project : top, ["rev-parse", "HEAD"]);
  // El Harness del padre sigue vivo: modifica y crea ficheros propios.
  await write(top, ".harness/config.json", "{\"touched\":true}\n");
  await write(top, ".harness/sessions/s.json", "{}\n");
  await write(project, "apps/x/index.css", "body { color: red; }\n");
  return { top: await realpath(top), project: await realpath(project), base };
}

const NESTED = /NILO_REPOSITORY_ROOT_REQUIRED: .* no es la raíz de su repositorio Git: está en finance\/ dentro de .*ITResolve/;

test("un proyecto en un subdirectorio del repositorio falla cerrado en toda operación git", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-repository-root-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const { project, base } = await layout(parent, { ownRepository: false });
  const reservation = { patterns: ["apps/**"] };
  const operations = {
    git: () => git(project, ["status", "--porcelain"]),
    optional: () => git(project, ["status", "--porcelain"], { optional: true }),
    changedPaths: () => changedPaths(project, base),
    hashWorkingFile: () => hashWorkingFile(project, "apps/x/index.css"),
    blobAt: () => blobAt(project, base, "apps/x/index.css"),
    isAncestor: () => isAncestor(project, base, "HEAD"),
  };
  // Lo que se pregunta a varios repos es una promesa (M1, 1.8.0): falla igual, al esperarla.
  for (const [name, operation] of Object.entries(operations)) await assert.rejects(async () => operation(), NESTED, name);
  await assert.rejects(workingTreePaths(project), NESTED, "workingTreePaths");
  await assert.rejects(reservedChanges(project, reservation, base), NESTED, "reservedChanges");
});

test("el mismo proyecto como raíz de su repositorio mide sólo lo suyo", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-repository-root-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const { project, base } = await layout(parent, { ownRepository: true });
  assert.deepEqual(await workingTreePaths(project), ["apps/x/index.css"]);
  assert.deepEqual(await changedPaths(project, base, "HEAD"), []);
  assert.equal(blobAt(project, base, "apps/x/index.css").toString(), "body {}\n");
  assert.equal(await isAncestor(project, base, "HEAD"), true);
  const reservation = { patterns: ["apps/**"] };
  assert.deepEqual((await reservedChanges(project, reservation, base)).paths, ["apps/x/index.css"]);
});

test("un worktree vinculado es la raíz de su propio árbol y sigue operando", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-repository-root-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const { project, base } = await layout(parent, { ownRepository: true });
  const linked = join(parent, "linked");
  git(project, ["worktree", "add", "--detach", linked, base]);
  assert.deepEqual(await workingTreePaths(await realpath(linked)), []);
  assert.equal(await isAncestor(await realpath(linked), base, "HEAD"), true);
});

test("fuera de un repositorio la operación falla o devuelve null como siempre", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-repository-root-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  assert.equal(git(parent, ["status", "--porcelain"], { optional: true }), null);
  assert.throws(() => git(parent, ["status", "--porcelain"]), (error) => !/NILO_REPOSITORY_ROOT_REQUIRED/.test(error.message));
});
