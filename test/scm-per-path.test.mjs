import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { sha256 } from "#core/json";
import { scmFor } from "#core/scm";
import { createBaseSnapshot, resolveSnapshot, snapshotBlob, snapshotFiles } from "#core/snapshot";
import { scmCommit, scmStatus } from "#install/scm-provider";

/**
 * U2 (16.0.0): el control de versiones de la instalación es el de cada repo que
 * hay bajo ella. Cada ruta se mide, se compara y se congela en el repo git más
 * cercano que la contiene, o en las instantáneas de la raíz; una revisión es la
 * de cada repo. Un repo anidado no es de la raíz, y una instalación anidada no
 * es de esta.
 */

const run = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

async function write(root, path, content) {
  await mkdir(join(root, path, ".."), { recursive: true });
  await writeFile(join(root, path), content);
}

function gitInit(directory) {
  run(directory, ["init", "-q"]); run(directory, ["config", "user.email", "nilo@example.invalid"]); run(directory, ["config", "user.name", "Nilo"]);
  run(directory, ["config", "core.autocrlf", "false"]);
  run(directory, ["add", "."]); run(directory, ["commit", "-q", "-m", "base"]);
}

async function installation(t, provider) {
  const root = await realpath(await mkdtemp(join(tmpdir(), `nilo-scm-path-${provider}-`)));
  t.after(() => rm(root, { recursive: true, force: true }));
  await write(root, ".Nilo/config.json", `${JSON.stringify({ scm: { provider } })}\n`);
  await write(root, "README.md", "raíz\n");
  await write(root, "servicios/billing/app.py", "billing\n");
  await write(root, "auth/main.go", "auth\n");
  gitInit(join(root, "servicios", "billing"));
  gitInit(join(root, "auth"));
  if (provider === "git") {
    await write(root, ".gitignore", "/.Nilo/\n");
    gitInit(root);
  } else await createBaseSnapshot(root);
  return root;
}

for (const provider of ["git", "none"]) {
  test(`${provider} en la raíz: cada ruta se mide, se compara y se congela en su repo, con una revisión por repo`, async (t) => {
    const root = await installation(t, provider);
    const scm = scmFor(root);
    assert.deepEqual(scm.repositories(), [{ path: ".", provider }, { path: "auth", provider: "git" }, { path: "servicios/billing", provider: "git" }]);
    const base = await scm.headId();
    assert.match(base, /^repos:/);
    assert.deepEqual(await scm.workingTreePaths(), [], "un repo anidado no es un cambio de la raíz");

    await write(root, "README.md", "raíz cambiada\n");
    await write(root, "servicios/billing/app.py", "billing cambiado\n");
    await write(root, "auth/nuevo.go", "nuevo\n");
    assert.deepEqual((await scm.workingTreePaths()).sort(), ["README.md", "auth/nuevo.go", "servicios/billing/app.py"]);
    assert.deepEqual((await scm.changedSince(base)).sort(), ["README.md", "auth/nuevo.go", "servicios/billing/app.py"]);
    assert.equal(scm.isTracked("servicios/billing/app.py"), true);
    assert.equal(scm.isTracked("auth/nuevo.go"), false);
    assert.ok(scm.hashWorkingFile("auth/nuevo.go"));
    assert.match(await scm.diffStat(base, ["auth/nuevo.go"]), /^auth\/:\n.*nuevo\.go/);

    // Congelar dos repos anidados: un commit en cada uno, y la raíz no recibe nada.
    const frozen = await scm.commitPaths(["servicios/billing/app.py", "auth/nuevo.go"], ["feat: dos repos"]);
    assert.equal(frozen.exit_code, 0);
    assert.deepEqual(frozen.commits.map(({ repository, paths }) => [repository, paths]),
      [["auth", ["auth/nuevo.go"]], ["servicios/billing", ["servicios/billing/app.py"]]]);
    assert.equal(run(join(root, "auth"), ["log", "-1", "--format=%s"]), "feat: dos repos");
    assert.equal(run(join(root, "servicios", "billing"), ["log", "-1", "--format=%s"]), "feat: dos repos");
    assert.deepEqual(await scm.workingTreePaths(), ["README.md"]);

    const head = await scm.candidate();
    assert.equal(head.commit_sha, await scm.headId());
    assert.deepEqual(await scm.candidate(head.commit_sha), head);
    assert.equal(await scm.isAncestor(base, "HEAD"), true);
    assert.equal(await scm.isAncestor(head.commit_sha, base), false);
    assert.equal(await scm.hasRevision(head.commit_sha), true);
    assert.equal(String(scm.blobAt(head.commit_sha, "auth/nuevo.go")), "nuevo\n");
    assert.equal(String(scm.blobAt(base, "servicios/billing/app.py")), "billing\n");
    assert.equal(scm.blobAt(base, "auth/nuevo.go"), null);
    assert.deepEqual((await scm.log(base, "HEAD")).map((line) => line.replace(/ \S+ /, " ")).sort(), ["auth: feat: dos repos", "servicios/billing: feat: dos repos"]);
    assert.match(scm.restoreHint("auth/main.go", base), /^en auth: git checkout \S+ -- main\.go$/);
    // Una revisión suelta, de cuando la raíz era el único repo medido, es la de la raíz.
    if (provider === "git") assert.equal(await scm.isAncestor(run(root, ["rev-parse", "HEAD"]), "HEAD"), true);
  });
}

test("una instalación anidada no es un repo de esta, ni lo que hay dentro de node_modules", async (t) => {
  const root = await installation(t, "none");
  await write(root, "otra/.Nilo/config.json", "{}\n");
  await write(root, "otra/x.txt", "x\n");
  gitInit(join(root, "otra"));
  await write(root, "node_modules/paquete/index.js", "x\n");
  gitInit(join(root, "node_modules", "paquete"));
  assert.deepEqual(scmFor(root).repositories().map((entry) => entry.path), [".", "auth", "servicios/billing"]);
  assert.deepEqual(await scmFor(root).workingTreePaths(), []);
});

/**
 * #93 (21.1.0, S1): lo que una instantánea guarda se lee con el límite de repos
 * de ahora. Una carpeta que pasa a ser repo después de la base deja en la cabeza
 * rutas que ya no son de la raíz y cuyo contenido nunca se guardó.
 */
async function folderBecomesRepository(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "nilo-scm-path-convertida-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await write(root, ".Nilo/config.json", `${JSON.stringify({ scm: { provider: "none" } })}\n`);
  await write(root, "README.md", "raíz\n");
  await write(root, "svc/a.js", "a en la base\n");
  await write(root, "svc/lib/b.js", "b en la base\n");
  const base = await createBaseSnapshot(root);
  await write(root, "svc/a.js", "a en su repo\n");
  gitInit(join(root, "svc"));
  return { root, base };
}

test("none: una carpeta que pasa a repo después de la base no es de la raíz al montar, medir ni comparar", async (t) => {
  const { root, base } = await folderBecomesRepository(t);
  const scm = scmFor(root);
  const directory = join(await realpath(await mkdtemp(join(tmpdir(), "nilo-scm-path-montaje-"))), "tree");
  t.after(() => rm(join(directory, ".."), { recursive: true, force: true }));
  await scm.materialize("HEAD", directory);
  assert.equal(await readFile(join(directory, "svc", "a.js"), "utf8"), "a en su repo\n", "se monta desde su repo");
  assert.equal(await readFile(join(directory, "README.md"), "utf8"), "raíz\n");
  await scm.dematerialize(directory);

  const head = resolveSnapshot(root, "HEAD");
  assert.deepEqual(Object.keys(snapshotFiles(root, head)), ["README.md"], "la raíz no guarda lo de otro repo");
  assert.equal(snapshotBlob(root, head, "svc/a.js"), null);
  assert.equal(String(snapshotBlob(root, head, "README.md")), "raíz\n");
  assert.equal(scm.isTracked("svc/lib/b.js"), true, "lo responde su repo");
  assert.deepEqual(await scm.workingTreePaths(), []);
  assert.equal((await scm.candidate()).commit_sha.includes(base.id), true, "leer no reescribe la cabeza");
});

test("none: congelar una ruta de la raíz no arrastra a la cabeza nueva lo que hoy es de un repo anidado", async (t) => {
  const { root, base } = await folderBecomesRepository(t);
  await write(root, "README.md", "raíz cambiada\n");
  const frozen = await scmFor(root).commitPaths(["README.md"], ["docs: raíz"]);
  assert.equal(frozen.exit_code, 0);
  const head = resolveSnapshot(root, "HEAD");
  assert.equal(head.parent, base.id);
  assert.deepEqual(Object.keys(head.files), ["README.md"]);
  assert.equal(head.tree, sha256(head.files));
});

test("none: una raíz sin repos anidados lee su cabeza entera y conserva sus ids", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "nilo-scm-path-sin-anidados-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await write(root, ".Nilo/config.json", `${JSON.stringify({ scm: { provider: "none" } })}\n`);
  await write(root, "svc/a.js", "a\n");
  const base = await createBaseSnapshot(root);
  const scm = scmFor(root);
  assert.deepEqual(await scm.candidate(), { commit_sha: base.id, tree_sha: base.tree });
  assert.equal(scm.contentId("HEAD", "svc/a.js"), base.files["svc/a.js"]);
  assert.equal(scm.isTracked("svc/a.js"), true);
});

/**
 * #93 (21.1.0, S3): congelar una ruta la congela en el repo que la contiene. La
 * salida de `scm:status` y `scm:commit` dice en qué repo cae cada ruta y qué
 * commit hizo cada uno, en vez de ocultar que se tocaron otros repos.
 */
test("none con repos anidados: scm:status agrupa lo sin congelar por repo y scm:commit dice el commit de cada uno", async (t) => {
  const root = await installation(t, "none");
  await write(root, "README.md", "raíz cambiada\n");
  await write(root, "auth/nuevo.go", "nuevo\n");
  await write(root, "servicios/billing/app.py", "billing cambiado\n");
  const status = await scmStatus({ project: root });
  assert.deepEqual(status.changed, ["README.md", "auth/nuevo.go", "servicios/billing/app.py"]);
  assert.deepEqual(status.repositories, [
    { path: ".", provider: "none", changed: ["README.md"] },
    { path: "auth", provider: "git", changed: ["auth/nuevo.go"] },
    { path: "servicios/billing", provider: "git", changed: ["servicios/billing/app.py"] },
  ]);

  const frozen = await scmCommit({ project: root, paths: ["servicios/billing/app.py", "README.md", "auth/nuevo.go"], summary: "feat: tres repos" });
  assert.deepEqual(frozen.commits.map(({ repository, paths }) => [repository, paths]),
    [[".", ["README.md"]], ["auth", ["auth/nuevo.go"]], ["servicios/billing", ["servicios/billing/app.py"]]]);
  assert.equal(frozen.commits[0].sha, resolveSnapshot(root, "HEAD").id);
  assert.equal(frozen.commits[1].sha, run(join(root, "auth"), ["rev-parse", "HEAD"]));
  assert.equal(frozen.commits[2].sha, run(join(root, "servicios", "billing"), ["rev-parse", "HEAD"]));
  assert.equal(frozen.head, await scmFor(root).headId());

  await write(root, "auth/otro.go", "otro\n");
  assert.deepEqual((await scmStatus({ project: root })).repositories, [{ path: "auth", provider: "git", changed: ["auth/otro.go"] }],
    "sólo los repos con algo sin congelar");
});

test("scm:commit que un repo rechaza dice cuál y lo que ya quedó congelado en los anteriores", async (t) => {
  const root = await installation(t, "none");
  await write(root, "auth/nuevo.go", "nuevo\n");
  await write(root, "servicios/billing/app.py", "billing cambiado\n");
  await write(root, "servicios/billing/.git/hooks/pre-commit", "#!/bin/sh\necho rechazado por billing >&2\nexit 1\n");
  run(join(root, "servicios", "billing"), ["config", "core.hooksPath", ".git/hooks"]);
  await chmod(join(root, "servicios", "billing", ".git", "hooks", "pre-commit"), 0o755);
  await assert.rejects(scmCommit({ project: root, paths: ["auth/nuevo.go", "servicios/billing/app.py"], summary: "feat: dos" }),
    /SCM-COMMIT-REJECTED: servicios\/billing: git commit: .*rechazado por billing.*ya congelado: auth [0-9a-f]{12} \(auth\/nuevo\.go\)/s);
});

test("un solo repo: scm:status y scm:commit conservan su forma", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "nilo-scm-path-forma-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await write(root, ".Nilo/config.json", `${JSON.stringify({ scm: { provider: "none" } })}\n`);
  await write(root, "a.js", "a\n");
  await createBaseSnapshot(root);
  await write(root, "a.js", "a cambiado\n");
  const status = await scmStatus({ project: root });
  assert.deepEqual(Object.keys(status).sort(), ["changed", "head", "provider"]);
  const frozen = await scmCommit({ project: root, paths: ["a.js"], summary: "feat: a" });
  assert.deepEqual(Object.keys(frozen).sort(), ["head", "paths", "provider"]);
});

test("sin repos anidados, la revisión es la del repo de la raíz, como siempre", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "nilo-scm-path-solo-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await write(root, ".Nilo/config.json", `${JSON.stringify({ scm: { provider: "git" } })}\n`);
  await write(root, "a.txt", "a\n");
  gitInit(root);
  assert.equal(await scmFor(root).headId(), run(root, ["rev-parse", "HEAD"]));
  assert.deepEqual(scmFor(root).repositories(), [{ path: ".", provider: "git" }]);
});
