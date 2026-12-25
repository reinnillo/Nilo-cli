import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FIRST_COMMIT, scmFor } from "#core/scm";
import { startCodeRun } from "#execution/code-run";
import { doctor } from "#validation/doctor";
import { nextAction } from "#work/next";
import { addCodeUnit } from "./support/planning.mjs";

// PC1 (1.8.0): en un proyecto recién creado el ciclo se abría, el trabajo se hacía, y sólo la entrega
// descubría que no había commit contra el que medir o nombre con que guardarlo.
const CLI = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));

async function recien(t, { empty = false } = {}) {
  const parent = await realpath(await mkdtemp(join(tmpdir(), "nilo-first-commit-")));
  t.after(() => rm(parent, { recursive: true, force: true, maxRetries: 5 }));
  // Sin la identidad de esta máquina: como un servidor nuevo. useConfigOnly evita que git se invente una.
  const global = join(parent, "gitconfig");
  await writeFile(global, "[user]\n\tuseConfigOnly = true\n");
  const before = { global: process.env.GIT_CONFIG_GLOBAL, system: process.env.GIT_CONFIG_NOSYSTEM };
  Object.assign(process.env, { GIT_CONFIG_GLOBAL: global, GIT_CONFIG_NOSYSTEM: "1" });
  t.after(() => { for (const [name, value] of [["GIT_CONFIG_GLOBAL", before.global], ["GIT_CONFIG_NOSYSTEM", before.system]]) { if (value === undefined) delete process.env[name]; else process.env[name] = value; } });
  const root = join(parent, "proyecto");
  await mkdir(join(root, "src"), { recursive: true });
  if (!empty) await writeFile(join(root, "src", "base.mjs"), "export const base = 1;\n");
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
  const init = spawnSync(process.execPath, [CLI, "init", "--project", root], { encoding: "utf8", env: process.env });
  assert.equal(init.status, 0, init.stderr);
  return { root, init: init.stdout, git: (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim() };
}
const scmCode = (blockers) => blockers.filter((entry) => entry.code.startsWith("SCM-")).map((entry) => [entry.code, entry.detail.split(". La orden: ")[1]]);

test("recién creado: init, doctor y next lo dicen con la orden, y ningún ciclo se abre hasta que se puede entregar", async (t) => {
  const { root, init, git } = await recien(t);
  assert.ok(init.includes("ANTES DE TRABAJAR") && init.includes(FIRST_COMMIT), init);
  const check = async () => (await doctor(root)).checks.find((entry) => entry.id === "git");
  assert.deepEqual([(await check()).status, (await check()).command], ["WARN", FIRST_COMMIT]);
  assert.deepEqual(scmCode((await nextAction({ project: root })).blockers), [["SCM-FIRST-COMMIT-MISSING", FIRST_COMMIT]]);
  await addCodeUnit({ project: root, id: "UNIT-A", command: "node --version" });
  await assert.rejects(startCodeRun({ project: root, workItemId: "UNIT-A" }), (error) => error.code === "SCM-FIRST-COMMIT-MISSING" && error.message.includes(FIRST_COMMIT));

  // Con historia y sin nombre tampoco se puede guardar: se pide al propietario.
  git("-c", "user.name=Otra", "-c", "user.email=otra@example.invalid", "commit", "-q", "--allow-empty", "-m", "de otra persona");
  await assert.rejects(startCodeRun({ project: root, workItemId: "UNIT-A" }), { code: "SCM-IDENTITY-MISSING" });
  const [blocker] = (await nextAction({ project: root })).blockers.filter((entry) => entry.code === "SCM-IDENTITY-MISSING");
  assert.equal(blocker.owner_decision, true);
  git("config", "user.name", "Prueba"); git("config", "user.email", "prueba@example.invalid");
  assert.equal((await check()).status, "PASS");
  assert.deepEqual(scmCode((await nextAction({ project: root })).blockers), []);
  assert.equal((await startCodeRun({ project: root, workItemId: "UNIT-A" })).unit_id, "UNIT-A");
});

test("la orden que se da sirve también en una carpeta vacía", async (t) => {
  const { root, git } = await recien(t, { empty: true });
  git("config", "user.name", "Prueba"); git("config", "user.email", "prueba@example.invalid");
  execFileSync(FIRST_COMMIT, { cwd: root, shell: true, stdio: "ignore" });
  assert.deepEqual(await scmFor(root).readiness(), { ok: true });
});

test("un repo anidado sin commits no lo impide, y su identidad sólo cuenta donde se escribe", async (t) => {
  const { root, git } = await recien(t);
  git("config", "user.name", "Prueba"); git("config", "user.email", "prueba@example.invalid");
  git("commit", "-q", "--allow-empty", "-m", "inicio");
  const nested = join(root, "apps", "web");
  await mkdir(nested, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: nested });
  assert.deepEqual(await scmFor(root).readiness(["src/a.mjs"]), { ok: true });
  assert.equal((await scmFor(root).readiness(["apps/web/a.mjs"])).code, "SCM-IDENTITY-MISSING");
  execFileSync("git", ["config", "user.name", "Prueba"], { cwd: nested }); execFileSync("git", ["config", "user.email", "p@example.invalid"], { cwd: nested });
  assert.deepEqual(await scmFor(root).readiness(["apps/web/a.mjs"]), { ok: true });
});
