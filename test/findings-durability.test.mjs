import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildInstallPlan, applyInstallPlan } from "../src/install.mjs";
import { addWorkItem } from "../src/work-items.mjs";
import { claimWorkItem } from "../src/claims.mjs";
import { generateCurrent } from "../src/handoff.mjs";
import { createFinding, verifyFindings } from "../src/findings.mjs";
import { git } from "../src/git.mjs";
import { readJson, sha256, writeJsonAtomic } from "../src/json.mjs";

async function fixture(name) {
  const parent = await mkdtemp(join(tmpdir(), "project-harness-durability-"));
  const root = join(parent, name);
  await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Durability" }));
  git(root, ["init"]);
  git(root, ["config", "user.email", "harness@example.invalid"]);
  git(root, ["config", "user.name", "Harness Test"]);
  return { root, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

/** Signs a RESOLVED lifecycle directly so these tests exercise verification, not the resolve ceremony. */
async function markResolved(root, id, findingId, resolution) {
  const path = join(root, ".harness", "runtime", "findings", id, `${findingId}.json`);
  const finding = await readJson(path);
  const lifecycle = { status: "RESOLVED", resolution };
  await writeJsonAtomic(path, { ...finding, lifecycle, lifecycle_sha256: sha256(lifecycle) });
}

async function seed(root) {
  await mkdir(join(root, "src"), { recursive: true });
  await writeFile(join(root, "src", "feature.js"), "export const broken = true;\n", "utf8");
  await addWorkItem({
    project: root, id: "WORK-001", goal: "Corregir el comportamiento observado en la unit", risk: "medium",
    readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["El comportamiento queda cubierto"], tests: ["npm test"],
  });
  await generateCurrent(root);
  await claimWorkItem({ project: root, id: "WORK-001", owner: "dev", role: "developer", ttlSeconds: 60 });
}

async function openDirectFinding(root) {
  await createFinding({
    project: root, id: "WORK-001", findingId: "DIRECT-001", classification: "DIRECT-CANDIDATE",
    summary: "El comportamiento observado no cumple la aceptacion",
    causality: "La ruta afectada no valida la entrada antes de usarla",
    paths: ["src/feature.js"], evidence: ["src/feature.js"],
  });
}

function candidateAt(root, commit) {
  return { commit_sha: commit, tree_sha: git(root, ["rev-parse", `${commit}^{tree}`]) };
}

test("una resolucion sobrevive a commits posteriores que reescriben su propia evidencia", async (t) => {
  const { root, cleanup } = await fixture("reachable");
  t.after(cleanup);
  await seed(root);
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "baseline"]);
  await openDirectFinding(root);
  await writeFile(join(root, "src", "feature.js"), "export const broken = false;\n", "utf8");
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "fix"]);
  await markResolved(root, "WORK-001", "DIRECT-001", {
    candidate: candidateAt(root, git(root, ["rev-parse", "HEAD"])),
    resolved_at: new Date().toISOString(),
    resolved_by: "owner",
    evidence: [{ path: "src/feature.js", sha256: sha256(await readFile(join(root, "src", "feature.js"))) }],
    manual_override: true,
    approved_by: "owner",
    reason: "Retest automatico inalcanzable por el candado circular documentado",
  });
  assert.equal((await verifyFindings(root, "WORK-001")).ok, true);

  for (let index = 0; index < 10; index += 1) {
    await writeFile(join(root, "src", "feature.js"), `export const broken = false; // iteracion ${index}\n`, "utf8");
    git(root, ["add", "."]);
    git(root, ["commit", "-m", `chore: iteracion ${index}`]);
    const report = await verifyFindings(root, "WORK-001");
    assert.equal(report.ok, true, `iteracion ${index}: ${report.errors.join("\n")}`);
  }
});

test("una resolucion deja de valer si su candidato deja de ser alcanzable", async (t) => {
  const { root, cleanup } = await fixture("unreachable");
  t.after(cleanup);
  await seed(root);
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "baseline"]);
  await openDirectFinding(root);
  await markResolved(root, "WORK-001", "DIRECT-001", {
    candidate: { commit_sha: "0".repeat(40), tree_sha: "0".repeat(40) },
    resolved_at: new Date().toISOString(),
    resolved_by: "owner",
    evidence: [{ path: "src/feature.js", sha256: sha256(await readFile(join(root, "src", "feature.js"))) }],
    manual_override: true,
    approved_by: "owner",
    reason: "Override con candidato inexistente en esta historia",
  });
  const report = await verifyFindings(root, "WORK-001");
  assert.equal(report.ok, false);
  assert.match(report.errors.join("\n"), /candidato de resoluci.n ya no es alcanzable/);
});

test("el override manual exige aprobador y razon, y queda declarado como warning", async (t) => {
  const { root, cleanup } = await fixture("override");
  t.after(cleanup);
  await seed(root);
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "baseline"]);
  await openDirectFinding(root);
  const base = {
    candidate: candidateAt(root, git(root, ["rev-parse", "HEAD"])),
    resolved_at: new Date().toISOString(),
    resolved_by: "owner",
    evidence: [{ path: "src/feature.js", sha256: sha256(await readFile(join(root, "src", "feature.js"))) }],
  };
  await markResolved(root, "WORK-001", "DIRECT-001", { ...base, manual_override: true, approved_by: "", reason: "corto" });
  const rejected = await verifyFindings(root, "WORK-001");
  assert.equal(rejected.ok, false);
  assert.match(rejected.errors.join("\n"), /override manual sin aprobador o raz.n suficientes/);

  await markResolved(root, "WORK-001", "DIRECT-001", {
    ...base, manual_override: true, approved_by: "owner",
    reason: "Decision explicita del propietario documentada en la sesion",
  });
  const accepted = await verifyFindings(root, "WORK-001");
  assert.equal(accepted.ok, true, accepted.errors.join("\n"));
  assert.match(accepted.warnings.join("\n"), /override manual de owner sin retest autom.tico/);
});

test("sin override, la resolucion sigue exigiendo el retest auditor", async (t) => {
  const { root, cleanup } = await fixture("retest-required");
  t.after(cleanup);
  await seed(root);
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "baseline"]);
  await openDirectFinding(root);
  await markResolved(root, "WORK-001", "DIRECT-001", {
    candidate: candidateAt(root, git(root, ["rev-parse", "HEAD"])),
    resolved_at: new Date().toISOString(),
    resolved_by: "owner",
    evidence: [{ path: "src/feature.js", sha256: sha256(await readFile(join(root, "src", "feature.js"))) }],
  });
  const report = await verifyFindings(root, "WORK-001");
  assert.equal(report.ok, false);
  assert.match(report.errors.join("\n"), /retest de resoluci.n ausente o inv.lido/);
});

test("la evidencia de resolucion perdida sigue bloqueando", async (t) => {
  const { root, cleanup } = await fixture("missing-evidence");
  t.after(cleanup);
  await seed(root);
  await mkdir(join(root, ".harness", "runtime", "evidence"), { recursive: true });
  const evidencePath = join(root, ".harness", "runtime", "evidence", "retest.txt");
  await writeFile(evidencePath, "retest exacto PASS\n", "utf8");
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "baseline"]);
  await openDirectFinding(root);
  await markResolved(root, "WORK-001", "DIRECT-001", {
    candidate: candidateAt(root, git(root, ["rev-parse", "HEAD"])),
    resolved_at: new Date().toISOString(),
    resolved_by: "owner",
    evidence: [{ path: ".harness/runtime/evidence/retest.txt", sha256: sha256(await readFile(evidencePath)) }],
    manual_override: true,
    approved_by: "owner",
    reason: "Decision explicita del propietario documentada en la sesion",
  });
  assert.equal((await verifyFindings(root, "WORK-001")).ok, true);
  await rm(evidencePath);
  const report = await verifyFindings(root, "WORK-001");
  assert.equal(report.ok, false);
  assert.match(report.errors.join("\n"), /evidencia de resoluci.n ausente/);
});
