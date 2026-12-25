import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { scmFor } from "#core/scm";
import { nextAction } from "#work/next";

/**
 * Las rutas de git llegan enteras (G1, 1.0.24). Sin `-z`, git cita una ruta con
 * tildes, comillas o tabuladores (`core.quotePath`, activo por defecto) y Nilo
 * la tomaba literal: `src/a/canción.js` llegaba a `next` como
 * `"src/a/canci\303\263n.js"`, y ninguna reserva la cubría.
 */

process.env.NILO_HOME = join(tmpdir(), `nilo-home-git-paths-${process.pid}`);

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=G", "-c", "user.email=g@e.invalid", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
// NTFS no admite comillas ni tabuladores en un nombre: esas dos familias sólo se crean fuera de Windows.
const TRACKED = ["src/a/canción.js", "src/ñandú.js", "src/con espacio.js", "src/it's.js",
  ...(process.platform === "win32" ? [] : ['src/con"comillas.js', "src/con\ttab.js"])];
const RENAMED = { from: "src/viejo.js", to: "src/renombrado-á.js" };
const CREATED = "src/nuevo-é.js";
const NESTED = "repo-ñ/src/x-ó.js";

async function write(root, path, text) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), text, "utf8");
}

/** Un proyecto git con las familias commiteadas y después cambiadas, renombradas, creadas y en un repo anidado. */
async function proyecto(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-git-paths-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "rutas");
  await mkdir(created);
  git(created, "init", "-q"); git(created, "config", "core.autocrlf", "false");
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Rutas" }));
  const root = await resolveProject(created);
  for (const path of [...TRACKED, RENAMED.from]) await write(root, path, "base\n");
  git(root, "add", "."); git(root, "commit", "-q", "-m", "base");
  const base = git(root, "rev-parse", "HEAD").trim();
  for (const path of TRACKED) await write(root, path, "cambiado\n");
  git(root, "mv", RENAMED.from, RENAMED.to);
  await write(root, CREATED, "nuevo\n");
  const nested = join(root, "repo-ñ");
  await write(root, NESTED, "base\n");
  git(nested, "init", "-q"); git(nested, "add", "."); git(nested, "commit", "-q", "-m", "base");
  await write(root, NESTED, "cambiado\n");
  return { root, base };
}

const sorted = (paths) => [...paths].sort();

test("G1: las rutas con tildes, eñes, espacios y comillas llegan enteras a cada lista de git", async (t) => {
  const { root, base } = await proyecto(t);
  const scm = scmFor(root);
  const dirty = sorted([...TRACKED, RENAMED.to, CREATED, NESTED]);
  assert.deepEqual(sorted((await scm.workingTreePaths()).filter((path) => !path.startsWith(".Nilo/"))), dirty, "lo sucio, con la ruta nueva del renombrado");
  assert.deepEqual(sorted((await scm.changedSince("HEAD")).filter((path) => !path.startsWith(".Nilo/") && !path.startsWith("repo-ñ/"))),
    sorted([...TRACKED, RENAMED.from, RENAMED.to, CREATED]), "frente a HEAD, sin renombrados: lo que se fue y lo que llegó");
  assert.deepEqual((await scm.untrackedPaths()).filter((path) => !path.startsWith(".Nilo/")), [CREATED], "un repo anidado no es un fichero nuevo de la raíz");
  for (const path of TRACKED) assert.ok((await scm.trackedPaths()).includes(path), `${path} está versionada`);
  // Lo sin dueño se mide al pedirlo (RD2, 1.6.0): next --detail unowned o el cierre del turno.
  const payload = await nextAction({ project: root, liveUnowned: true });
  assert.equal(payload.unowned?.total, dirty.length, "lo sin dueño cuenta cada ruta una vez");
  for (const path of payload.unowned.paths) assert.ok(dirty.includes(path), `${JSON.stringify(path)} es una ruta del árbol`);
  git(root, "add", "-A"); git(root, "commit", "-q", "-m", "cambios");
  const changes = await scm.changedPaths(base, "HEAD");
  assert.deepEqual(sorted(changes.map((change) => change.path).filter((path) => !path.startsWith(".Nilo/"))), sorted([...TRACKED, RENAMED.to, CREATED]));
  assert.match(changes.find((change) => change.path === RENAMED.to).status, /^R/, "el renombrado se ve como tal, con su ruta nueva");
});
