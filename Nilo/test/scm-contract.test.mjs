import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { scmFor } from "#core/scm";
import { createBaseSnapshot } from "#core/snapshot";

// S2 (12.1.0): el proveedor `none` responde como git a la misma secuencia de
// cambios. Lo único que no puede dar es el contenido de lo que nunca congeló
// (la base guarda hashes, no ficheros), y eso se prueba aparte.

const run = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

async function write(root, path, content) {
  await mkdir(join(root, path, ".."), { recursive: true });
  await writeFile(join(root, path), content);
}

async function project(t, provider, parent = null) {
  const root = parent ?? await realpath(await mkdtemp(join(tmpdir(), `nilo-scm-${provider}-`)));
  if (!parent) t.after(() => rm(root, { recursive: true, force: true }));
  await write(root, ".Nilo/config.json", `${JSON.stringify({ scm: { provider } })}\n`);
  await write(root, "a.txt", "a\n");
  await write(root, "dir/b.txt", "b\n");
  if (provider === "git") {
    run(root, ["init", "-q"]); run(root, ["config", "user.email", "nilo@example.invalid"]); run(root, ["config", "user.name", "Nilo"]);
    run(root, ["config", "core.autocrlf", "false"]);
    run(root, ["add", "."]); run(root, ["commit", "-q", "-m", "base"]);
  } else await createBaseSnapshot(root);
  return root;
}

for (const provider of ["git", "none"]) {
  test(`${provider}: alta, cambio, borrado, congelar sólo unas rutas, historia y contenido`, async (t) => {
    const root = await project(t, provider);
    const scm = scmFor(root);
    assert.equal(scm.name, provider);
    assert.equal(scm.available(), true);
    const base = await scm.headId();
    assert.ok(base);
    assert.deepEqual(await scm.workingTreePaths(), []);

    await write(root, "a.txt", "a cambiado\n");
    await write(root, "c.txt", "c\n");
    await rm(join(root, "dir", "b.txt"));
    assert.deepEqual((await scm.changedSince(base)).sort(), ["a.txt", "c.txt", "dir/b.txt"]);
    assert.deepEqual((await scm.workingTreePaths()).sort(), ["a.txt", "c.txt", "dir/b.txt"]);
    assert.ok(scm.hashWorkingFile("c.txt"));
    assert.equal(scm.hashWorkingFile("dir/b.txt"), null);
    assert.match(await scm.diffStat(base, ["c.txt"]), /c\.txt/);
    assert.equal(await scm.diffStat(base, []), "");
    assert.equal(scm.isTracked("a.txt"), true);
    assert.equal(scm.isTracked("c.txt"), false);
    assert.equal((await scm.canCommit()).ok, true);

    const first = await scm.commitPaths(["a.txt", "c.txt"], ["feat: primero", "cuerpo"]);
    assert.equal(first.exit_code, 0);
    assert.equal(await scm.headId(), first.sha);
    // Lo que no se congeló sigue sin congelar.
    assert.deepEqual(await scm.workingTreePaths(), ["dir/b.txt"]);
    assert.deepEqual((await scm.changedPaths(base, "HEAD")).map(({ status, path }) => [status[0], path]), [["M", "a.txt"], ["A", "c.txt"]]);
    assert.deepEqual(await scm.changedPaths(base, first.sha), await scm.changedPaths(base, "HEAD"));

    const head = await scm.candidate();
    assert.equal(head.commit_sha, first.sha);
    assert.deepEqual(await scm.candidate(first.sha), head);
    assert.notEqual((await scm.candidate(base)).tree_sha, head.tree_sha);
    assert.equal(await scm.isAncestor(base, "HEAD"), true);
    assert.equal(await scm.isAncestor(first.sha, base), false);
    assert.equal(await scm.isAncestor("0".repeat(40), "HEAD"), false);
    assert.equal(await scm.hasRevision(first.sha), true);
    assert.equal(await scm.hasRevision("0".repeat(40)), false);
    assert.deepEqual((await scm.log(base, first.sha)).map((line) => line.replace(/^\S+ /, "")), ["feat: primero"]);
    assert.ok(scm.contentId(first.sha, "c.txt"));
    assert.equal(scm.contentId(first.sha, "nope.txt"), null);
    assert.equal(String(scm.blobAt(first.sha, "a.txt")), "a cambiado\n");
    assert.equal(scm.blobAt(first.sha, "nope.txt"), null);
    assert.ok(Number.isFinite(Date.parse(await scm.revisionDate(first.sha))));

    // Congelar un borrado lo saca de la cabeza.
    const second = await scm.commitPaths(["dir/b.txt"], ["chore: borrado"]);
    assert.equal(second.exit_code, 0);
    assert.deepEqual(await scm.workingTreePaths(), []);
    assert.equal(scm.isTracked("dir/b.txt"), false);
    assert.equal(await scm.isAncestor(first.sha, "HEAD"), true);
    assert.equal((await scm.log(base, "HEAD")).length, 2);
  });
}

test("cada proveedor dice cómo se recupera y cómo se congela, sin nombrar git cuando no lo hay", async (t) => {
  const withGit = scmFor(await project(t, "git"));
  assert.equal(withGit.restoreHint("a.txt", "abc1234"), "git checkout abc1234 -- a.txt");
  assert.equal(withGit.restoreHint(".Nilo/work/x.json"), "git checkout -- .Nilo/work/x.json");
  assert.match(withGit.freezeHint, /haz commit/);
  const without = scmFor(await project(t, "none"));
  assert.doesNotMatch(without.restoreHint("a.txt", "abc1234"), /git checkout/);
  assert.match(without.restoreHint("a.txt"), /sin git, .*a\.txt a mano o desde una copia/);
  assert.match(without.freezeHint, /nilo scm:commit --path RUTA --summary TEXTO/);
});

test("none: se mide sin repositorio, y un repo padre no cuenta ni falla", async (t) => {
  const parent = await realpath(await mkdtemp(join(tmpdir(), "nilo-scm-parent-")));
  t.after(() => rm(parent, { recursive: true, force: true }));
  run(parent, ["init", "-q"]);
  await write(parent, "fuera.txt", "del padre\n");
  const root = join(parent, "proyecto");
  await mkdir(root);
  await project(t, "none", root);
  const scm = scmFor(root);
  await write(root, "a.txt", "otro\n");
  await write(parent, "fuera.txt", "cambiado\n");
  assert.deepEqual(await scm.workingTreePaths(), ["a.txt"]);
});

test("none: no mide directorios generados ni repos anidados, y no los congela", async (t) => {
  const root = await project(t, "none");
  const scm = scmFor(root);
  await write(root, "node_modules/m/index.js", "x\n");
  await write(root, "servicio/.git/HEAD", "ref: refs/heads/main\n");
  await write(root, "servicio/main.py", "print()\n");
  await write(root, "otro/.Nilo/config.json", "{}\n");
  await write(root, "otro/x.txt", "x\n");
  assert.deepEqual(await scm.workingTreePaths(), []);
  assert.equal(scm.isIgnored("node_modules/m/index.js"), true);
  assert.equal(scm.isIgnored("servicio/main.py"), true);
  assert.equal(scm.isIgnored("a.txt"), false);
  await assert.rejects(scm.commitPaths(["node_modules/m/index.js", "servicio/main.py"], ["m"]),
    /SCM-PATH-EXCLUDED: node_modules\/m\/index\.js, servicio\/main\.py no se miden/);
});

test("none: una revisión es HEAD, un id o un prefijo único; lo demás se dice", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "nilo-scm-none-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await write(root, ".Nilo/config.json", `${JSON.stringify({ scm: { provider: "none" } })}\n`);
  await write(root, "a.txt", "a\n");
  const scm = scmFor(root);
  // Sin base todavía: como un repositorio sin historia.
  assert.equal(await scm.headId(), null);
  assert.deepEqual(await scm.workingTreePaths(), ["a.txt"]);
  await assert.rejects(scm.candidate(), /SCM-REVISION-UNKNOWN: HEAD no es una instantánea .*nilo scm:use none la crea/);
  const base = await createBaseSnapshot(root);
  assert.equal((await scm.candidate(base.id.slice(0, 8))).commit_sha, base.id);
  await assert.rejects(scm.candidate("abc"), /SCM-REVISION-UNKNOWN: abc/);
  await assert.rejects(scm.changedPaths("deadbeef0", "HEAD"), /SCM-REVISION-UNKNOWN: deadbeef0/);
  // Crear la base otra vez no la cambia.
  assert.equal((await createBaseSnapshot(root)).id, base.id);
});

test("none: la base deja fuera lo pendiente, que cuenta como cambio; el contenido sólo se recupera si se guardó o sigue igual", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "nilo-scm-none-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await write(root, ".Nilo/config.json", `${JSON.stringify({ scm: { provider: "none" } })}\n`);
  await write(root, "src/escrito.js", "sin medir\n");
  await write(root, "README.md", "r\n");
  const base = await createBaseSnapshot(root, { pending: (path) => path.startsWith("src/") });
  const scm = scmFor(root);
  assert.deepEqual(await scm.workingTreePaths(), ["src/escrito.js"]);
  // README.md sigue igual: su contenido en la base es el del disco.
  assert.equal(String(scm.blobAt(base.id, "README.md")), "r\n");
  await write(root, "README.md", "cambiado\n");
  assert.equal(scm.blobAt(base.id, "README.md"), null);
  // Lo congelado sí se guarda.
  const frozen = await scm.commitPaths(["README.md"], ["docs"]);
  await write(root, "README.md", "otra vez\n");
  assert.equal(String(scm.blobAt(frozen.sha, "README.md")), "cambiado\n");
  assert.equal(JSON.parse(await readFile(join(root, ".Nilo", "scm", "snapshots", `${frozen.sha}.json`), "utf8")).parent, base.id);
});
