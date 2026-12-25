import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { applyGitIdentity, checkGitIdentity, gitIdentityBlockers, guardGitIdentity, installGitHooks, showGitIdentity } from "#install/git-identity";
import { doctor } from "#validation/doctor";
import { initRepository } from "./support/git-repo.mjs";

// S5 (12.1.0): lo que sólo existe con git responde por su nombre con
// `scm.provider: none`, sin preguntar a git: dentro de un repo padre, git
// contestaría por ese repo (o fallaría con NILO_REPOSITORY_ROOT_REQUIRED).

async function sinGit(t) {
  const parent = await realpath(await mkdtemp(join(tmpdir(), "nilo-scm-surface-")));
  t.after(() => rm(parent, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: parent });
  const root = join(parent, "raiz");
  await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Raiz", scm: "none" }));
  return root;
}

test("sin git, la identidad de git no bloquea next ni el hook, y sus comandos dicen SCM-NOT-GIT", async (t) => {
  const root = await sinGit(t);
  assert.deepEqual(await gitIdentityBlockers(root), []);
  const shown = await showGitIdentity({ project: root });
  assert.equal(shown.status, "no-git");
  assert.match(shown.reason, /scm.provider none/);
  for (const command of [() => applyGitIdentity({ project: root, apply: true }), () => checkGitIdentity({ project: root }),
    () => installGitHooks({ project: root, apply: true })]) {
    await assert.rejects(command(), /^Error: SCM-NOT-GIT: .*no hay commits ni pushes que firmar/);
  }
  const guard = await guardGitIdentity({ project: root, hook: "claude", command: "git commit -m x && git push" });
  assert.equal(guard.ok, true);
  assert.equal(guard.status, "no-git");
});

test("doctor dice el control de versiones: none con su cabeza, y git sin repositorio con la salida", async (t) => {
  const root = await sinGit(t);
  const none = (await doctor(root)).checks.find((check) => check.id === "git");
  assert.equal(none.status, "PASS");
  assert.match(none.detail, /sin git \(scm.provider none\).*cabeza [0-9a-f]{12}/);

  const plain = await realpath(await mkdtemp(join(tmpdir(), "nilo-scm-surface-git-")));
  t.after(() => rm(plain, { recursive: true, force: true }));
  await applyInstallPlan(await buildInstallPlan({ project: plain, name: "Git", scm: "git" }));
  const missing = (await doctor(plain)).checks.find((check) => check.id === "git");
  assert.equal(missing.status, "WARN");
  assert.match(missing.detail, /la raíz no es un repositorio.*git init, o nilo scm:use --provider none/);
  // Con el repositorio recién creado todavía no se puede entregar nada (PC1, 1.8.0): hasta el primer commit, avisa.
  execFileSync("git", ["init", "-q"], { cwd: plain });
  const empty = (await doctor(plain)).checks.find((check) => check.id === "git");
  assert.equal(empty.status, "WARN");
  assert.match(empty.command, /git commit/);
  initRepository(plain);
  assert.equal((await doctor(plain)).checks.find((check) => check.id === "git").status, "PASS");
});
