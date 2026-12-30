import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mountBaseTree } from "#execution/base-tree";
import { mountBlockTree } from "#execution/block-tree";
import { scmFor } from "#core/scm";
import { commitSnapshot, createBaseSnapshot } from "#core/snapshot";

/**
 * S1 (20.1.0): el árbol donde se juzga un bloque es HEAD más lo reservado por
 * sus units, con el entorno instalado enlazado. Con git y sin él. Quitarlo no
 * toca nunca lo enlazado: son las dependencias del proyecto.
 */

const git = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

async function write(root, path, content) {
  await mkdir(join(root, path, ".."), { recursive: true });
  await writeFile(join(root, path), content);
}

async function project(t, provider) {
  const root = await realpath(await mkdtemp(join(tmpdir(), `nilo-block-tree-${provider}-`)));
  t.after(() => rm(root, { recursive: true, force: true }));
  await write(root, ".Nilo/config.json", `${JSON.stringify({ scm: { provider } })}\n`);
  await write(root, "a.txt", "a en HEAD\n");
  await write(root, "dir/b.txt", "b\n");
  await write(root, ".gitignore", "/.Nilo/\nnode_modules/\n.env\n");
  if (provider === "git") {
    git(root, ["init", "-q"]); git(root, ["config", "user.email", "nilo@example.invalid"]); git(root, ["config", "user.name", "Nilo"]);
    git(root, ["config", "core.autocrlf", "false"]);
    git(root, ["add", "."]); git(root, ["commit", "-q", "-m", "base"]);
  } else await createBaseSnapshot(root);
  // El entorno instalado, que la revisión no guarda.
  await write(root, "node_modules/dep/index.js", "module.exports = 1;\n");
  return root;
}

for (const provider of ["git", "none"]) {
  test(`${provider}: el árbol del bloque es HEAD sin lo ajeno, con el entorno enlazado, y quitarlo no toca el proyecto`, async (t) => {
    const root = await project(t, provider);
    // Trabajo a medias de otra unit, sin reservar por este bloque.
    await write(root, "ajeno.txt", "a medias\n");
    if (provider === "git") await write(root, "a.txt", "a a medias\n");
    const tree = await mountBlockTree(root, { block: "x/P-000/B-000", units: [] });
    assert.equal(await readFile(join(tree.path, "a.txt"), "utf8"), "a en HEAD\n");
    assert.equal(await readFile(join(tree.path, "dir", "b.txt"), "utf8"), "b\n");
    assert.equal(existsSync(join(tree.path, "ajeno.txt")), false, "lo ajeno sin commitear no está");
    assert.equal(await readFile(join(tree.path, "node_modules", "dep", "index.js"), "utf8"), "module.exports = 1;\n");
    assert.equal(existsSync(join(tree.path, ".Nilo")), false, "el árbol no es una instalación");

    await tree.release();
    assert.equal(existsSync(tree.path), false);
    assert.equal(await readFile(join(root, "node_modules", "dep", "index.js"), "utf8"), "module.exports = 1;\n", "lo enlazado sigue en el proyecto");
    assert.equal(await readFile(join(root, "ajeno.txt"), "utf8"), "a medias\n");
    if (provider === "git") assert.equal(git(root, ["worktree", "list"]).split("\n").length, 1, "no queda worktree");
  });
}

const RESERVA = { patterns: ["**"] };
for (const provider of ["git", "none"]) {
  test(`${provider}: la base de una entrega es el proyecto entero como era, con lo que estaba suelto al abrirse, y si algo falta se dice (RO1)`, async (t) => {
    const root = await project(t, provider);
    const base = await scmFor(root).headId();
    await write(root, "nuevo.txt", "de otra tarea\n");
    await write(root, "dir/b.txt", "b de otra tarea\n");
    if (provider === "git") { git(root, ["add", "."]); git(root, ["commit", "-q", "-m", "otra tarea"]); }
    else await commitSnapshot(root, ["nuevo.txt", "dir/b.txt"], "otra tarea");
    await write(root, "a.txt", "a entregado\n");
    if (provider === "git") await write(root, "suelto.txt", "ya estaba\n");
    const untracked = provider === "git" ? { "suelto.txt": scmFor(root).hashWorkingFile("suelto.txt") } : {};
    const mounted = await mountBaseTree({ root, base, paths: ["a.txt"], untracked, reservation: RESERVA });
    if (provider === "none") {
      // La base de un proyecto sin git sólo tiene hashes: lo cambiado antes de congelarse no se puede reconstruir, y no se mezcla.
      assert.match(mounted.gap, /a\.txt|dir\/b\.txt/);
      return;
    }
    assert.equal(await readFile(join(mounted.path, "a.txt"), "utf8"), "a en HEAD\n");
    assert.equal(await readFile(join(mounted.path, "dir", "b.txt"), "utf8"), "b\n", "lo de la otra tarea también vuelve a como era");
    assert.equal(existsSync(join(mounted.path, "nuevo.txt")), false);
    assert.equal(await readFile(join(mounted.path, "suelto.txt"), "utf8"), "ya estaba\n");
    assert.equal(await readFile(join(mounted.path, "node_modules", "dep", "index.js"), "utf8"), "module.exports = 1;\n");
    await mounted.release();
    assert.equal(existsSync(mounted.path), false);
    // Lo suelto cambió después: su contenido de entonces ya no está en ningún sitio.
    await write(root, "suelto.txt", "cambiado\n");
    assert.match((await mountBaseTree({ root, base, paths: ["a.txt"], untracked, reservation: RESERVA })).gap, /suelto\.txt/);
    assert.match((await mountBaseTree({ root, base: null, paths: ["a.txt"], untracked: {}, reservation: RESERVA })).gap, /de qué revisión/);
  });
}

test("none: la base con todo su contenido guardado se monta entera (RO1)", async (t) => {
  const root = await project(t, "none");
  await write(root, "a.txt", "a congelada\n");
  await commitSnapshot(root, ["a.txt"], "con contenido");
  const base = await scmFor(root).headId();
  await write(root, "a.txt", "a entregado\n");
  const mounted = await mountBaseTree({ root, base, paths: ["a.txt"], untracked: {}, reservation: RESERVA });
  assert.equal(mounted.gap, undefined);
  assert.equal(await readFile(join(mounted.path, "a.txt"), "utf8"), "a congelada\n");
  await mounted.release();
});

test("git: con varios repos, cada uno vuelve a la revisión de la base (RO1)", async (t) => {
  const root = await project(t, "git");
  await write(root, "svc/a.js", "a en su repo\n");
  nestedRepository(root, "svc", { commit: true });
  const base = await scmFor(root).headId();
  await write(root, "svc/a.js", "a de otra tarea\n");
  git(join(root, "svc"), ["commit", "-qam", "otra tarea"]);
  await write(root, "a.txt", "a entregado\n");
  const mounted = await mountBaseTree({ root, base, paths: ["a.txt"], untracked: {}, reservation: RESERVA });
  assert.equal(mounted.gap, undefined);
  assert.equal(await readFile(join(mounted.path, "svc", "a.js"), "utf8"), "a en su repo\n");
  assert.equal(await readFile(join(mounted.path, "a.txt"), "utf8"), "a en HEAD\n");
  await mounted.release();
});

test("none: si la base no guarda el contenido de algo cambiado y ajeno, el bloque para y lo dice", async (t) => {
  const root = await project(t, "none");
  await write(root, "a.txt", "a a medias\n");
  await assert.rejects(mountBlockTree(root, { block: "x/P-000/B-000", units: [] }),
    /BLOCK-TREE-UNAVAILABLE: .*SCM-REVISION-CONTENT-MISSING: .*a\.txt.*no se juzga sobre el árbol compartido/s);
  assert.equal(await readFile(join(root, "node_modules", "dep", "index.js"), "utf8"), "module.exports = 1;\n");
});

test("none: una carpeta que pasó a repo después de la base se monta desde su repo y el bloque se juzga (#93)", async (t) => {
  const root = await project(t, "none");
  await write(root, "svc/a.js", "a sin medir\n");
  await write(root, "svc/b.js", "b\n");
  // Una cabeza vieja que lista rutas de svc/ sin su contenido, como la base del caso.
  await commitSnapshot(root, ["svc/a.js", "svc/b.js"], "svc todavía era de la raíz");
  await write(root, "svc/a.js", "a en su repo\n");
  await rm(join(root, ".Nilo", "scm", "objects"), { recursive: true, force: true });
  git(join(root, "svc"), ["init", "-q"]); git(join(root, "svc"), ["config", "user.email", "nilo@example.invalid"]);
  git(join(root, "svc"), ["config", "user.name", "Nilo"]); git(join(root, "svc"), ["config", "core.autocrlf", "false"]);
  git(join(root, "svc"), ["add", "."]); git(join(root, "svc"), ["commit", "-q", "-m", "base"]);
  const tree = await mountBlockTree(root, { block: "svc/P-000/B-000", units: [] });
  t.after(() => tree.release());
  assert.equal(await readFile(join(tree.path, "svc", "a.js"), "utf8"), "a en su repo\n");
  assert.equal(await readFile(join(tree.path, "a.txt"), "utf8"), "a en HEAD\n");
});

function nestedRepository(root, prefix, { commit }) {
  const at = join(root, prefix);
  git(at, ["init", "-q"]); git(at, ["config", "user.email", "nilo@example.invalid"]); git(at, ["config", "user.name", "Nilo"]);
  git(at, ["config", "core.autocrlf", "false"]);
  if (commit) { git(at, ["add", "."]); git(at, ["commit", "-q", "-m", "base"]); }
}

for (const provider of ["git", "none"]) {
  test(`${provider}: un repo anidado sin commits no tiene revisión que montar: su carpeta queda vacía y el resto se monta (#96)`, async (t) => {
    const root = await project(t, provider);
    await write(root, "svc/a.js", "a en su repo\n");
    nestedRepository(root, "svc", { commit: true });
    // Datos que nadie congela, en un repo iniciado y sin historia, como `storage/` del caso.
    await write(root, "storage/datos.bin", "datos\n");
    nestedRepository(root, "storage", { commit: false });
    const tree = await mountBlockTree(root, { block: "svc/P-000/B-000", units: [] });
    assert.equal(await readFile(join(tree.path, "a.txt"), "utf8"), "a en HEAD\n");
    assert.equal(await readFile(join(tree.path, "svc", "a.js"), "utf8"), "a en su repo\n");
    assert.equal(existsSync(join(tree.path, "storage")), true, "la carpeta del repo sin historia está");
    assert.equal(existsSync(join(tree.path, "storage", "datos.bin")), false, "sin revisión no hay contenido que montar");

    await tree.release();
    assert.equal(existsSync(tree.path), false);
    assert.equal(await readFile(join(root, "storage", "datos.bin"), "utf8"), "datos\n", "quitar el árbol no toca el repo");
    assert.throws(() => git(join(root, "storage"), ["rev-parse", "--verify", "HEAD"]), "el repo sigue sin historia");
    for (const repo of ["svc", "storage"]) assert.equal(git(join(root, repo), ["worktree", "list"]).split("\n").length, 1, `${repo}: no queda worktree`);
  });
}

test("git sin repositorio: el árbol no se monta y el bloque para con el error", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "nilo-block-tree-sin-repo-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await write(root, ".Nilo/config.json", `${JSON.stringify({ scm: { provider: "git" } })}\n`);
  await assert.rejects(mountBlockTree(root, { block: "x/P-000/B-000", units: [] }), /BLOCK-TREE-UNAVAILABLE: .*SCM-REPOSITORY-MISSING/s);
});
