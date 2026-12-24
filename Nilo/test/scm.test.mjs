import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { scmFor, scmProviderName } from "#core/scm";

// S1 (12.1.0): `scm.provider` de `.Nilo/config.json` es la única fuente de verdad
// del control de versiones del proyecto, y con git sin repositorio nada mide en
// silencio ni devuelve el error crudo de git.

const run = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

async function project(t, provider) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "nilo-scm-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  if (provider !== undefined) {
    await mkdir(join(root, ".Nilo"), { recursive: true });
    await writeFile(join(root, ".Nilo", "config.json"), `${JSON.stringify({ scm: provider === null ? undefined : { provider } })}\n`);
  }
  return root;
}

test("el proveedor sale de la configuración; sin ella, o sin scm, es git", async (t) => {
  assert.equal(scmProviderName(await project(t)), "git");
  assert.equal(scmProviderName(await project(t, null)), "git");
  assert.equal(scmProviderName(await project(t, "git")), "git");
  assert.equal(scmFor(await project(t, "git")).name, "git");
});

test("un proveedor desconocido falla nombrando los válidos", async (t) => {
  const root = await project(t, "svn");
  assert.throws(() => scmFor(root), /SCM-PROVIDER-INVALID: .*svn.*los válidos son git/);
});

test("un cambio de la configuración se ve en la siguiente llamada", async (t) => {
  const root = await project(t, "git");
  assert.equal(scmProviderName(root), "git");
  const path = join(root, ".Nilo", "config.json");
  await writeFile(path, `${JSON.stringify({ scm: { provider: "svn", padding: "cambia el tamaño" } })}\n`);
  assert.equal(scmProviderName(root), "svn");
  assert.match(await readFile(path, "utf8"), /svn/);
});

test("con git y la raíz sin repositorio, todo lo que mide, compara o congela falla con SCM-REPOSITORY-MISSING", async (t) => {
  const root = await project(t, "git");
  await writeFile(join(root, "a.txt"), "a\n");
  const scm = scmFor(root);
  const operations = {
    candidate: () => scm.candidate(),
    changedPaths: () => scm.changedPaths("HEAD~1"),
    changedSince: () => scm.changedSince(null),
    diffStat: () => scm.diffStat(null, ["a.txt"]),
    hashWorkingFile: () => scm.hashWorkingFile("a.txt"),
    isAncestor: () => scm.isAncestor("abc1234", "HEAD"),
    blobAt: () => scm.blobAt("abc1234", "a.txt"),
    contentId: () => scm.contentId("HEAD", "a.txt"),
    revisionDate: () => scm.revisionDate("HEAD"),
    hasRevision: () => scm.hasRevision("abc1234"),
    isIgnored: () => scm.isIgnored("a.txt"),
    isTracked: () => scm.isTracked("a.txt"),
    canCommit: () => scm.canCommit(),
    commitPaths: () => scm.commitPaths(["a.txt"], ["m"]),
    branch: () => scm.branch(),
    publish: () => scm.publish("main"),
  };
  const missing = (error) => /^SCM-REPOSITORY-MISSING: .* no es un repositorio git .*nilo scm:use none/.test(error.message)
    && !/not a git repository/.test(error.message);
  // Lo que se pregunta a varios repos es una promesa (R1, 1.8.0): falla igual, al esperarla.
  for (const [name, operation] of Object.entries(operations)) await assert.rejects(async () => operation(), missing, name);
  await assert.rejects(scm.workingTreePaths(), missing, "workingTreePaths");
  // Lo único que se pregunta sin repositorio: si lo hay, y qué hay en HEAD.
  assert.equal(scm.available(), false);
  assert.equal(await scm.headId(), null);
  assert.deepEqual(await scm.untrackedPaths(), [], "sin base no hay nada sin trackear que proteger (R3, 20.1.0)");
  assert.deepEqual(await scm.log("a", "b"), []);
});

test("con git y repositorio, el proveedor mide lo de siempre", async (t) => {
  const root = await project(t, "git");
  run(root, ["init", "-q"]); run(root, ["config", "user.email", "nilo@example.invalid"]); run(root, ["config", "user.name", "Nilo"]);
  await writeFile(join(root, "a.txt"), "a\n");
  run(root, ["add", "a.txt"]); run(root, ["commit", "-q", "-m", "base"]);
  const scm = scmFor(root);
  assert.equal(scm.available(), true);
  assert.equal(await scm.headId(), run(root, ["rev-parse", "HEAD"]));
  await writeFile(join(root, "b.txt"), "b\n");
  assert.deepEqual((await scm.changedSince(await scm.headId())).sort(), [".Nilo/config.json", "b.txt"]);
});
