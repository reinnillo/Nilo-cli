import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { access, mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { resolveInstallTarget } from "#core/paths";
import { applyInstallPlan, buildInstallPlan, instructionBlockHash } from "#install/install";
import { applyUpgrade, rollbackUpgrade } from "#install/migrations";
import { scmFor } from "#core/scm";
import { createBaseSnapshot } from "#core/snapshot";
import { sha256 } from "#core/json";
import { claimWorkItem } from "#work/claims";
import { CODE_UNIT } from "./support/code-cycle.mjs";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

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

/** Un proyecto sin git instalado por una versión con otro texto en AGENTS.md, que el propietario completó con el suyo. */
async function olderProject(t) {
  const root = await directory(t, "nilo-scm-upgrade-");
  await writeFile(join(root, "app.js"), "console.log(1)\n");
  await writeFile(join(root, "AGENTS.md"), "Mis reglas.\n");
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Raiz", scm: "none" }), { baseline: false });
  const old = (await readFile(join(root, "AGENTS.md"), "utf8")).replace("<!-- NILO:START -->\n", "<!-- NILO:START -->\nTexto de una versión anterior.\n");
  await writeFile(join(root, "AGENTS.md"), old);
  const path = join(root, ".Nilo", "manifest.json");
  const manifest = JSON.parse(await readFile(path, "utf8"));
  manifest.managed = manifest.managed.map((entry) => (entry.path === "AGENTS.md" ? { ...entry, sha256: sha256(old), block_sha256: instructionBlockHash(old) } : entry));
  await writeFile(path, JSON.stringify(manifest, null, 2));
  return { root, old, base: (await createBaseSnapshot(root)).id };
}
const mounted = async (t, root, revision) => {
  const target = await directory(t, "nilo-scm-mount-");
  await scmFor(root).materialize(revision, target);
  return readFile(join(target, "AGENTS.md"), "utf8");
};
const unfrozen = async (root) => (await scmFor(root).workingTreePaths()).filter((path) => !path.startsWith(".Nilo/")).sort();

test("sin git, lo que upgrade reescribe fuera de .Nilo queda congelado: la cabeza y la base anterior se montan", async (t) => {
  const { root, old, base } = await olderProject(t);
  const result = await applyUpgrade({ project: root, apply: true });
  const now = await readFile(join(root, "AGENTS.md"), "utf8");
  assert.notEqual(now, old);
  assert.match(now, /^Mis reglas\.\n/);
  assert.deepEqual(result.frozen.paths, ["AGENTS.md"]);
  assert.deepEqual(await unfrozen(root), []);
  assert.equal(await mounted(t, root, "HEAD"), now);
  assert.equal(await mounted(t, root, base), old);

  // Deshacerlo devuelve el fichero, y el almacén sigue íntegro y montable.
  await rollbackUpgrade({ project: root, backup: result.backup, apply: true });
  assert.equal(await readFile(join(root, "AGENTS.md"), "utf8"), old);
  await scmFor(root).verify();
  assert.equal(await mounted(t, root, "HEAD"), now);
});

test("sin git, upgrade repara un proyecto que ya se quedó así, una vez, y no congela nada del propietario", async (t) => {
  const { root } = await olderProject(t);
  const { frozen, backup } = await applyUpgrade({ project: root, apply: true });
  assert.ok(frozen && backup);
  // Como lo dejaba hasta 1.8.1: al día, con la cabeza en un texto que ya nadie tiene.
  await rm(join(root, ".Nilo", "scm"), { recursive: true, force: true });
  const now = await readFile(join(root, "AGENTS.md"), "utf8");
  await writeFile(join(root, "AGENTS.md"), "perdido\n");
  await createBaseSnapshot(root);
  await writeFile(join(root, "AGENTS.md"), now);
  await assert.rejects(mounted(t, root, "HEAD"), /SCM-REVISION-CONTENT-MISSING/);
  const again = await applyUpgrade({ project: root, apply: true });
  assert.equal(again.idempotent, true);
  assert.deepEqual(again.frozen.paths, ["AGENTS.md"]);
  assert.equal(await mounted(t, root, "HEAD"), now);

  await writeFile(join(root, "app.js"), "console.log(2)\n");
  assert.equal((await applyUpgrade({ project: root, apply: true })).frozen, undefined);
  assert.deepEqual(await unfrozen(root), ["app.js"]);
});

test("sin git, upgrade no congela las instrucciones que una unit en marcha tiene reservadas", async (t) => {
  const { root } = await olderProject(t);
  const unit = { ...CODE_UNIT, scope: { ...CODE_UNIT.scope, read_paths: ["AGENTS.md"], write_paths: ["AGENTS.md"] } };
  const item = await addAuthorizedWorkItem({ project: root, initiativeId: "raiz", goal: "Cambiar las reglas del propietario",
    kind: "code", risk: "medium", readSet: ["AGENTS.md"], writeSet: ["AGENTS.md"], acceptance: unit.acceptance.checks,
    tests: [unit.acceptance.test_command], codeUnit: unit, assignedRole: "developer", phaseTitle: "Construcción", phaseKind: "desarrollo",
    phaseDeliverable: "Las reglas", phaseExitCriteria: "Su unit está en DONE", blockTitle: "Reglas", blockScope: ["AGENTS.md"] });
  await claimWorkItem({ project: root, id: item.id, owner: "dev-a", role: "developer", ttlSeconds: 900 });
  assert.equal((await applyUpgrade({ project: root, apply: true })).frozen, undefined);
  assert.deepEqual(await unfrozen(root), ["AGENTS.md"]);
});
