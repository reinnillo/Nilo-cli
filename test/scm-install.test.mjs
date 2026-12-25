import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { access, mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { resolveInstallTarget } from "#core/paths";
import { applyInstallPlan, buildInstallPlan } from "#install/install";

// S3 (12.1.0): init decide el control de versiones una vez y lo escribe; sin
// repositorio instala con `none` y su base, y scm:use/status/commit lo manejan.

const cli = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
const nilo = (args) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", env: { ...process.env, NILO_AGENT: "" } });
const git = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const config = async (root) => JSON.parse(await readFile(join(root, ".Nilo", "config.json"), "utf8"));

async function directory(t, name = "nilo-scm-install-") {
  const root = await realpath(await mkdtemp(join(tmpdir(), name)));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("el control de versiones de la instalación: el que hay, el que se pide, o el error que dice la salida", async (t) => {
  const plain = await directory(t);
  assert.deepEqual(await resolveInstallTarget(plain), { root: plain, scm: "none" });
  assert.deepEqual(await resolveInstallTarget(plain, "none"), { root: plain, scm: "none" });
  await assert.rejects(resolveInstallTarget(plain, "git"), /NILO_REPOSITORY_REQUIRED: .*git init, o instala con --scm none/);
  await assert.rejects(resolveInstallTarget(plain, "svn"), /--scm debe ser git o none/);

  const repository = await directory(t);
  git(repository, ["init", "-q"]);
  await mkdir(join(repository, "apps", "web"), { recursive: true });
  assert.deepEqual(await resolveInstallTarget(repository), { root: repository, scm: "git" });
  const nested = join(repository, "apps", "web");
  await assert.rejects(resolveInstallTarget(nested), /NILO_REPOSITORY_ROOT_REQUIRED: .*Prepara para Nilo .*--scm none/);
  assert.deepEqual(await resolveInstallTarget(nested, "none"), { root: nested, scm: "none" });

  // Un proyecto instalado conserva el suyo: cambiarlo es scm:use.
  await applyInstallPlan(await buildInstallPlan({ project: plain, scm: "none" }));
  await assert.rejects(resolveInstallTarget(plain, "git"), /SCM-PROVIDER-CHANGE: .*nilo scm:use --provider git/);
  assert.deepEqual(await resolveInstallTarget(plain), { root: plain, scm: "none" });
});

test("nilo init sin repositorio instala con none, toma la base y lo dice; con repositorio, git como siempre", async (t) => {
  const root = await directory(t);
  await writeFile(join(root, "app.js"), "console.log(1)\n");
  const result = nilo(["init", "--project", root, "--name", "Raiz"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Control de versiones: ninguno \(scm.provider none\).*base [0-9a-f]{12} con \d+ ficheros/);
  assert.equal((await config(root)).scm.provider, "none");
  await access(join(root, ".Nilo", "scm", "HEAD"));
  // Lo que init escribió fuera de .Nilo está en la base: nada queda sin congelar.
  const status = JSON.parse(nilo(["scm:status", "--project", root]).stdout);
  assert.equal(status.provider, "none");
  assert.deepEqual(status.changed, []);

  const repository = await directory(t);
  git(repository, ["init", "-q"]);
  const installed = nilo(["init", "--project", repository, "--name", "Repo"]);
  assert.equal(installed.status, 0, installed.stderr);
  assert.doesNotMatch(installed.stdout, /Control de versiones: ninguno/);
  assert.equal((await config(repository)).scm.provider, "git");
  await assert.rejects(access(join(repository, ".Nilo", "scm")));
});

test("scm:status y scm:commit sin git: lo que cambió, y congelar sólo lo pedido", async (t) => {
  const root = await directory(t);
  assert.equal(nilo(["init", "--project", root, "--name", "Raiz"]).status, 0);
  await writeFile(join(root, "a.js"), "a\n");
  await writeFile(join(root, "b.js"), "b\n");
  assert.deepEqual(JSON.parse(nilo(["scm:status", "--project", root]).stdout).changed, ["a.js", "b.js"]);
  const committed = nilo(["scm:commit", "--project", root, "--path", "a.js", "--summary", "feat: a"]);
  assert.equal(committed.status, 0, committed.stderr);
  const frozen = JSON.parse(committed.stdout);
  assert.equal(frozen.provider, "none");
  assert.match(frozen.head, /^[0-9a-f]{64}$/);
  const status = JSON.parse(nilo(["scm:status", "--project", root]).stdout);
  assert.equal(status.head, frozen.head);
  assert.deepEqual(status.changed, ["b.js"]);
  assert.match(nilo(["scm:commit", "--project", root, "--path", "b.js"]).stderr, /--summary/);
  assert.match(nilo(["scm:commit", "--project", root, "--summary", "x"]).stderr, /al menos un --path/);
});

test("scm:use: un proyecto con git sin repositorio pasa a none con su base, y vuelve a git sólo con repositorio", async (t) => {
  const root = await directory(t);
  await applyInstallPlan(await buildInstallPlan({ project: root, scm: "git" }));
  await writeFile(join(root, "app.js"), "x\n");
  const switched = nilo(["scm:use", "--project", root, "--provider", "none"]);
  assert.equal(switched.status, 0, switched.stderr);
  const report = JSON.parse(switched.stdout);
  assert.equal(report.previous, "git");
  assert.equal(report.provider, "none");
  assert.match(report.base.head, /^[0-9a-f]{64}$/);
  assert.deepEqual(report.base.pending, []);
  assert.equal((await config(root)).scm.provider, "none");
  assert.deepEqual(JSON.parse(nilo(["scm:status", "--project", root]).stdout).changed, []);
  // Repetirlo no cambia la base.
  assert.equal(JSON.parse(nilo(["scm:use", "--project", root, "--provider", "none"]).stdout).base.head, report.base.head);

  assert.match(nilo(["scm:use", "--project", root, "--provider", "git"]).stderr, /NILO_REPOSITORY_REQUIRED: .*git init/);
  git(root, ["init", "-q"]);
  const back = JSON.parse(nilo(["scm:use", "--project", root, "--provider", "git"]).stdout);
  assert.deepEqual(back, { provider: "git", previous: "none" });
  assert.equal((await config(root)).scm.provider, "git");
  assert.match(nilo(["scm:use", "--project", root, "--provider", "svn"]).stderr, /--provider git o none/);
});
