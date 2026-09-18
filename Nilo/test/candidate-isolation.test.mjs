import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { candidate } from "#core/git";
import { isolateCandidate, listCandidateIsolations, releaseCandidateIsolation } from "#quality/candidate-isolation";

function git(root, args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/**
 * Repositorio con el candidato enterrado bajo commits posteriores: exactamente
 * la forma en la que el carril se bloqueaba. `candidate` es el commit a
 * auditar; encima quedan dos commits ajenos que nadie quiere meter en el plan.
 */
async function fixture() {
  const parent = await mkdtemp(join(tmpdir(), "nilo-candidate-"));
  const root = join(parent, "project");
  await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Candidate Isolation" }));
  git(root, ["init", "--initial-branch=main"]);
  git(root, ["config", "user.email", "harness@example.invalid"]);
  git(root, ["config", "user.name", "Harness Test"]);
  const commit = async (path, content, message) => {
    await mkdir(join(root, path, ".."), { recursive: true }).catch(() => {});
    await writeFile(join(root, path), content);
    git(root, ["add", "-A"]);
    git(root, ["commit", "-m", message]);
    return git(root, ["rev-parse", "HEAD"]);
  };
  const base = await commit("README.md", "# base\n", "base");
  const target = await commit("brand.txt", "heron\n", "brand assets");
  const noise = await commit("docs.txt", "metadata\n", "metadata y limpieza de docs");
  return { parent, root, base, target, noise };
}

test("candidate:isolate aísla un candidato enterrado sin mover HEAD ni la rama", async (t) => {
  const { parent, root, target, noise } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));

  const dryRun = await isolateCandidate({ project: root, head: target });
  assert.equal(dryRun.applied, false, "sin --apply no se materializa nada");
  assert.equal(candidate(root).commit_sha, noise);

  const isolated = await isolateCandidate({ project: root, head: target, apply: true });
  assert.equal(isolated.applied, true);
  assert.equal(isolated.created, true);
  assert.equal(isolated.head_moved, false);
  assert.equal(isolated.candidate.commit_sha, target);

  // Lo que el bloqueo exigía y esto evita: el repositorio de trabajo del owner
  // sigue exactamente donde estaba, en su rama y en su HEAD.
  assert.equal(candidate(root).commit_sha, noise, "el HEAD del repositorio principal no se movió");
  assert.equal(git(root, ["rev-parse", "--abbrev-ref", "HEAD"]), "main", "la rama actual no cambió");

  // Y dentro del árbol aislado, `candidate()` -la comparación que hace todo el
  // carril- devuelve el candidato, así que quality:run y audit:create pasan sin
  // ninguna excepción ni flag de bypass.
  assert.equal(candidate(isolated.path).commit_sha, target);
  assert.equal((await readFile(join(isolated.path, "brand.txt"), "utf8")).trim(), "heron");
  assert.equal(git(isolated.path, ["rev-parse", "--abbrev-ref", "HEAD"]), "HEAD", "el árbol aislado queda desacoplado");
});

test("el árbol aislado comparte el estado de gobierno vivo del repositorio principal", async (t) => {
  const { parent, root, target } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));
  const isolated = await isolateCandidate({ project: root, head: target, apply: true });

  assert.equal((await lstat(join(isolated.path, ".Nilo"))).isSymbolicLink(), true);

  // Un claim escrito en el repositorio principal tiene que ser legible desde el
  // árbol aislado: si no, la corrida de calidad no encontraría la autoridad que
  // la habilita y el aislamiento sería inútil.
  await mkdir(join(root, ".Nilo", "runtime", "claims"), { recursive: true });
  await writeFile(join(root, ".Nilo", "runtime", "claims", "WORK-001.json"), '{"claim_id":"vivo"}');
  assert.match(await readFile(join(isolated.path, ".Nilo", "runtime", "claims", "WORK-001.json"), "utf8"), /vivo/);

  // Y al revés: lo que el carril escriba desde el árbol aislado -recibos,
  // history, el status de la unit- aterriza en el estado único, no en una copia.
  await writeFile(join(isolated.path, ".Nilo", "runtime", "claims", "WORK-002.json"), '{"claim_id":"desde-aislamiento"}');
  assert.match(await readFile(join(root, ".Nilo", "runtime", "claims", "WORK-002.json"), "utf8"), /desde-aislamiento/);
});

test("candidate:release destruye el árbol aislado sin tocar el estado de gobierno", async (t) => {
  const { parent, root, target } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));
  const isolated = await isolateCandidate({ project: root, head: target, apply: true });
  await mkdir(join(root, ".Nilo", "runtime", "claims"), { recursive: true });
  await writeFile(join(root, ".Nilo", "runtime", "claims", "WORK-001.json"), '{"claim_id":"vivo"}');

  assert.equal((await listCandidateIsolations({ project: root })).isolations.length, 1);

  const released = await releaseCandidateIsolation({ project: root, head: target, apply: true });
  assert.equal(released.applied, true);
  assert.equal(released.harness_unlinked, true);
  assert.equal((await listCandidateIsolations({ project: root })).isolations.length, 0);
  await assert.rejects(lstat(isolated.path), /ENOENT/);

  // La regresión que este test existe para impedir: borrar el árbol a través de
  // la junction se llevaría por delante claims, history y recibos reales.
  assert.match(await readFile(join(root, ".Nilo", "runtime", "claims", "WORK-001.json"), "utf8"), /vivo/);
  assert.equal(candidate(root).commit_sha, git(root, ["rev-parse", "HEAD"]));
});

test("el aislamiento rechaza un commit ajeno a la historia y el anidamiento", async (t) => {
  const { parent, root, target } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));

  // Una línea de trabajo paralela no es "el candidato enterrado": auditarla
  // produciría un recibo que no describe nada de lo que esta rama va a cerrar.
  git(root, ["checkout", "--detach", target]);
  await writeFile(join(root, "otra.txt"), "paralelo\n");
  git(root, ["add", "-A"]);
  git(root, ["commit", "-m", "linea paralela"]);
  const foreign = git(root, ["rev-parse", "HEAD"]);
  git(root, ["checkout", "main"]);
  await assert.rejects(isolateCandidate({ project: root, head: foreign, apply: true }), /CANDIDATE-NOT-IN-HISTORY/);

  const isolated = await isolateCandidate({ project: root, head: target, apply: true });
  await assert.rejects(isolateCandidate({ project: isolated.path, head: target, apply: true }), /CANDIDATE-ISOLATION-NESTED/);
  await assert.rejects(listCandidateIsolations({ project: isolated.path }), /CANDIDATE-ISOLATION-NESTED/);
  await assert.rejects(releaseCandidateIsolation({ project: root, head: "HEAD", apply: true }), /CANDIDATE-ISOLATION-ABSENT/);
});

test("candidate:isolate es idempotente y repara un enlace de gobierno ausente", async (t) => {
  const { parent, root, target } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));
  const first = await isolateCandidate({ project: root, head: target, apply: true });
  await rm(join(first.path, ".Nilo"), { recursive: false, force: true });

  const second = await isolateCandidate({ project: root, head: target, apply: true });
  assert.equal(second.created, false);
  assert.equal(second.path, first.path);
  assert.equal((await lstat(join(second.path, ".Nilo"))).isSymbolicLink(), true);
});
