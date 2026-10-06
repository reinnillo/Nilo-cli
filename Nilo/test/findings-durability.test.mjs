import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildInstallPlan, applyInstallPlan } from "#install/install";
import { getWorkItem } from "#work/work-items";
import { claimWorkItem, releaseClaim } from "#work/claims";
import { recordHistory } from "#work/history";
import { validateProject } from "#validation/validate";
import { generateCurrent } from "#work/handoff";
import { acceptFindingLimitation, attestLostEvidence, createFinding, verifyFindings } from "#governance/findings";
import { git } from "#core/git";
import { readJson, sha256, writeJsonAtomic } from "#core/json";
import { addAuthorizedWorkItem } from "./support/planning.mjs";
import { alterarEvidenciaFijada } from "./support/findings.mjs";

async function fixture(name) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-durability-"));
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
  const path = join(root, ".Nilo", "runtime", "findings", id, `${findingId}.json`);
  const finding = await readJson(path);
  const lifecycle = { status: "RESOLVED", resolution };
  await writeJsonAtomic(path, { ...finding, lifecycle, lifecycle_sha256: sha256(lifecycle) });
}

async function seed(root, { risk = "medium" } = {}) {
  await mkdir(join(root, "src"), { recursive: true });
  await writeFile(join(root, "src", "feature.js"), "export const broken = true;\n", "utf8");
  await addAuthorizedWorkItem({ placed: true,
    project: root, id: "WORK-001", goal: "Corregir el comportamiento observado en la unit", risk,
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
  await mkdir(join(root, ".Nilo", "runtime", "evidence"), { recursive: true });
  const evidencePath = join(root, ".Nilo", "runtime", "evidence", "retest.txt");
  await writeFile(evidencePath, "retest exacto PASS\n", "utf8");
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "baseline"]);
  await openDirectFinding(root);
  await markResolved(root, "WORK-001", "DIRECT-001", {
    candidate: candidateAt(root, git(root, ["rev-parse", "HEAD"])),
    resolved_at: new Date().toISOString(),
    resolved_by: "owner",
    evidence: [{ path: ".Nilo/runtime/evidence/retest.txt", sha256: sha256(await readFile(evidencePath)) }],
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

test("--scope integrity sigue bloqueando por integridad rota del propio candidato", async (t) => {
  const { root, cleanup } = await fixture("integrity-blocks");
  t.after(cleanup);
  await seed(root);
  await generateCurrent(root);
  await mkdir(join(root, ".Nilo", "runtime", "evidence"), { recursive: true });
  const evidencePath = join(root, ".Nilo", "runtime", "evidence", "retest.txt");
  await writeFile(evidencePath, "retest exacto PASS\n", "utf8");
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "baseline"]);
  await createFinding({
    project: root, id: "WORK-001", findingId: "DIRECT-001", classification: "DIRECT-CANDIDATE",
    summary: "El comportamiento observado no cumple la aceptacion",
    causality: "La ruta afectada no valida la entrada antes de usarla",
    paths: ["src/feature.js"], evidence: [".Nilo/runtime/evidence/retest.txt"],
  });
  assert.equal((await validateProject(root, { scope: "integrity" })).ok, true);

  // `integrity` sólo deja de bloquear por lo que ningún commit puede reparar.
  // Una firma que no cuadra sí es reparable desde el candidato, así que sigue
  // siendo error: relajar el alcance no es relajar la integridad.
  const path = join(root, ".Nilo", "runtime", "findings", "WORK-001", "DIRECT-001.json");
  const finding = await readJson(path);
  await writeJsonAtomic(path, { ...finding, body_sha256: sha256({ ...finding.body, summary: "otro resumen" }) });
  const tampered = await validateProject(root, { scope: "integrity" });
  assert.equal(tampered.ok, false);
  assert.equal(tampered.scope, "CANDIDATE_INTEGRITY");
  assert.equal(tampered.candidate_effect, "blocking");
  assert.match(tampered.errors.join("\n"), /DIRECT-001: body_sha256 no coincide/);

  // Y la evidencia del propio finding tampoco: si deriva, el hallazgo deja de
  // estar demostrado y eso sí es integridad del candidato.
  await writeJsonAtomic(path, finding);
  assert.equal((await validateProject(root, { scope: "integrity" })).ok, true);
  await alterarEvidenciaFijada(root, evidencePath, "retest reescrito\n");
  const drifted = await validateProject(root, { scope: "integrity" });
  assert.equal(drifted.ok, false);
  assert.match(drifted.errors.join("\n"), /DIRECT-001: evidencia ausente o modificada/);
});

// Sin `close` (9.0.0), la entrega que lleva la unit a DONE es el único gate: un
// DIRECT-CANDIDATE abierto de la propia unit tiene que impedirla por cualquier vía.
test("un DIRECT-CANDIDATE OPEN de la propia unit impide que su entrega la lleve a DONE", async (t) => {
  const { root, cleanup } = await fixture("done-blocks");
  t.after(cleanup);
  await mkdir(join(root, "src"), { recursive: true });
  await writeFile(join(root, "src", "feature.js"), "export const broken = true;\n", "utf8");
  await addAuthorizedWorkItem({ placed: true, project: root, id: "WORK-001", goal: "Planificar el corte de la fase siguiente", risk: "medium",
    readSet: [".Nilo/**"], writeSet: [".Nilo/work/queue"], acceptance: ["El plan queda aprobado"],
    tests: ["npm test"], assignedRole: "planner" });
  await generateCurrent(root);
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "baseline"]);

  await claimWorkItem({ project: root, id: "WORK-001", owner: "plan", role: "planner", ttlSeconds: 60 });
  await openDirectFinding(root);
  await assert.rejects(() => recordHistory({ project: root, id: "WORK-001", role: "planner", outcome: "COMPLETED", runId: "plan-1",
    agentId: "plan", evidence: [] }), /^Error: DONE-OPEN-FINDING: WORK-001 tiene abierto DIRECT-001 .* No se escribió nada.$/);
  assert.notEqual((await getWorkItem(root, "WORK-001")).item.status, "DONE");
});

test("la cardinalidad y un DIRECT-CANDIDATE ajeno dejan de bloquear al candidato", async (t) => {
  const { root, cleanup } = await fixture("circularity");
  t.after(cleanup);
  await seed(root, { risk: "high" });
  // Riesgo high: WORK-001 queda AWAITING_AUDIT y WORK-002 IN_PROGRESS, dos units activas.
  const first = await readJson(join(root, ".Nilo", "runtime", "claims", "WORK-001.json"));
  await recordHistory({ project: root, id: "WORK-001", role: "developer", outcome: "COMPLETED", runId: "dev-1", agentId: "dev", evidence: [] });
  await releaseClaim({ project: root, id: "WORK-001", claimId: first.claim_id, owner: "dev" });
  // Disjunta de la primera: WORK-001 entregó y su reserva sigue viva hasta cerrarse (L1, 9.0.0).
  await addAuthorizedWorkItem({ placed: true, project: root, id: "WORK-002", goal: "Segunda unit activa en paralelo a la primera", risk: "medium",
    readSet: ["lib/**"], writeSet: ["lib/**"], acceptance: ["El comportamiento queda cubierto"], tests: ["npm test"] });
  await claimWorkItem({ project: root, id: "WORK-002", owner: "dev2", role: "developer", ttlSeconds: 60 });
  await generateCurrent(root);
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "baseline"]);
  await openDirectFinding(root);

  // Salud global: dos units activas y un DIRECT-CANDIDATE abierto de otra unit
  // hacen fallar la validación completa del arnés.
  const global = await validateProject(root);
  assert.equal(global.ok, false);
  assert.equal(global.scope, "GLOBAL_HEALTH");
  assert.equal(global.candidate_effect, "none");
  assert.match(global.errors.join("\n"), /current-cardinality: hay 2 work-items activos/);
  assert.match(global.errors.join("\n"), /DIRECT-CANDIDATE permanece OPEN/);

  // Integridad del candidato: ninguno de esos dos hechos es propiedad del diff,
  // así que el gate deja de ser circular sin perder el dato.
  const integrity = await validateProject(root, { scope: "integrity" });
  assert.equal(integrity.ok, true, integrity.errors.join("\n"));
  assert.equal(integrity.scope, "CANDIDATE_INTEGRITY");
  assert.equal(integrity.candidate_effect, "blocking");
  assert.match(integrity.warnings.join("\n"), /current-cardinality: hay 2 work-items activos/);
  assert.equal(integrity.errors.join("\n").includes("DIRECT-CANDIDATE permanece OPEN"), false);
});

test("--scope solo admite global-health o integrity", async (t) => {
  const { root, cleanup } = await fixture("scope-values");
  t.after(cleanup);
  await assert.rejects(() => validateProject(root, { scope: "candidate" }),
    /validate --scope acepta global-health o integrity/);
  assert.equal((await validateProject(root, { scope: "global-health" })).scope, "GLOBAL_HEALTH");
});

// #63: la evidencia de validaciones se nombra por su identidad de entrada, no por
// su contenido, y otra corrida la reescribe en la misma ruta. Lo que un finding
// fija tiene que seguir recuperable con el hash con que se fijó.
test("la evidencia de runtime que fija un finding sigue verificable aunque se reescriba en su ruta (#63)", async (t) => {
  const { root, cleanup } = await fixture("runtime-evidence");
  t.after(cleanup);
  await seed(root);
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "baseline"]);
  const evidence = join(root, ".Nilo", "runtime", "quality", "evidence");
  await mkdir(evidence, { recursive: true });
  await writeFile(join(evidence, "finding.json"), JSON.stringify({ result_status: "FAIL", stdout: "a11y roto" }), "utf8");
  await writeFile(join(evidence, "acceptance.json"), JSON.stringify({ result_status: "FAIL", stdout: "docker anidado" }), "utf8");
  await createFinding({ project: root, id: "WORK-001", findingId: "DIRECT-001", classification: "DIRECT-CANDIDATE",
    summary: "La validacion a11y no puede pasar en este entorno", causality: "El runner no admite Docker anidado sin red",
    paths: ["src/feature.js"], evidence: [".Nilo/runtime/quality/evidence/finding.json"] });
  await acceptFindingLimitation({ project: root, id: "WORK-001", findingId: "DIRECT-001", approvedBy: "owner",
    reason: "El propietario acepta la limitacion del entorno", evidence: [".Nilo/runtime/quality/evidence/acceptance.json"], apply: true });
  assert.equal((await verifyFindings(root, "WORK-001")).ok, true);

  // Otra corrida de quality:run reescribe las dos en la misma ruta; luego una se borra.
  await writeFile(join(evidence, "finding.json"), JSON.stringify({ result_status: "PASS", stdout: "otra corrida" }), "utf8");
  await writeFile(join(evidence, "acceptance.json"), JSON.stringify({ result_status: "PASS", stdout: "otra corrida" }), "utf8");
  const rewritten = await verifyFindings(root, "WORK-001");
  assert.equal(rewritten.ok, true, rewritten.errors.join("\n"));
  assert.doesNotMatch(rewritten.warnings.join("\n"), /modificada/);
  await rm(join(evidence, "finding.json"));
  assert.equal((await verifyFindings(root, "WORK-001")).ok, true, "la copia conserva lo que se fijó");

  // La copia es la prueba: alterarla sí invalida el finding.
  const finding = await readJson(join(root, ".Nilo", "runtime", "findings", "WORK-001", "DIRECT-001.json"));
  const pinned = finding.lifecycle.acceptance.evidence[0].sha256;
  await writeFile(join(root, ".Nilo", "runtime", "finding-evidence", pinned), "alterada", "utf8");
  const tampered = await verifyFindings(root, "WORK-001");
  assert.equal(tampered.ok, false);
  assert.match(tampered.errors.join("\n"), /evidencia de aceptación ausente o modificada/);
});

/**
 * Proyecto donde el developer ya entregó WORK-001 y el auditor "aud" tiene su
 * claim: la atestación la registra el auditor independiente (S2, 8.0.0).
 */
async function conAuditor(t, name) {
  const data = await fixture(name);
  t.after(data.cleanup);
  await seed(data.root, { risk: "high" });
  git(data.root, ["add", "."]);
  git(data.root, ["commit", "-m", "baseline"]);
  const developer = await readJson(join(data.root, ".Nilo", "runtime", "claims", "WORK-001.json"));
  await recordHistory({ project: data.root, id: "WORK-001", role: "developer", outcome: "COMPLETED", runId: "run-dev", agentId: "dev" });
  await releaseClaim({ project: data.root, id: "WORK-001", claimId: developer.claim_id, owner: "dev" });
  const auditor = await claimWorkItem({ project: data.root, id: "WORK-001", owner: "aud", role: "auditor", ttlSeconds: 600 });
  return { root: data.root, auditor };
}

const RUNTIME = ".Nilo/runtime/quality/evidence";
async function fijar(root, name, content) {
  await mkdir(join(root, RUNTIME), { recursive: true });
  await writeFile(join(root, RUNTIME, name), content, "utf8");
  return `${RUNTIME}/${name}`;
}

async function aceptada(root, findingId, evidence) {
  await createFinding({ project: root, id: "WORK-001", findingId, classification: "DIRECT-CANDIDATE",
    summary: "La validacion a11y no puede pasar en este entorno", causality: "El runner no admite Docker anidado sin red",
    paths: ["src/feature.js"], evidence: [evidence] });
  await acceptFindingLimitation({ project: root, id: "WORK-001", findingId, approvedBy: "owner",
    reason: "El propietario acepta la limitacion del entorno", evidence: [await fijar(root, `aceptacion-${findingId}.json`, "docker anidado")], apply: true });
}

/** Como quedó lo fijado antes de 5.20.1: sin copia, y su ruta reescrita por otra corrida. */
async function perderSinCopia(root, paths) {
  await rm(join(root, ".Nilo", "runtime", "finding-evidence"), { recursive: true, force: true });
  for (const path of paths) await writeFile(join(root, path), `reescrita por otra corrida ${path}`, "utf8");
}

const deFinding = (report, findingId) => report.errors.filter((error) => error.startsWith(`${findingId}:`));

test("#66: el auditor independiente atesta la evidencia fijada que se perdió, en cada campo que la fija", async (t) => {
  const { root, auditor } = await conAuditor(t, "atestacion-campos");
  const evidencia = await fijar(root, "a11y.json", JSON.stringify({ result_status: "FAIL" }));
  await aceptada(root, "DIRECT-001", evidencia);

  // Un finding resuelto con retest automático, fijado a mano como lo dejaba una versión sin copia.
  await createFinding({ project: root, id: "WORK-001", findingId: "DIRECT-002", classification: "DIRECT-CANDIDATE",
    summary: "El helper devuelve rutas con separador invertido", causality: "normalizar no reemplaza la barra invertida",
    paths: ["src/feature.js"], evidence: [await fijar(root, "helper.json", "separador")] });
  const head = candidateAt(root, git(root, ["rev-parse", "HEAD"]));
  const plan = await fijar(root, "plan.json", JSON.stringify({ head, work_item_id: "WORK-001", status: "READY" }));
  const planSha = sha256(await readFile(join(root, plan)));
  const run = await fijar(root, "run.json", JSON.stringify({ run_id: "retest-1", work_item_id: "WORK-001", role: "auditor", ok: true,
    quality_plan: plan, quality_plan_sha256: planSha, results: [] }));
  const retest = await fijar(root, "retest.txt", "retest exacto PASS");
  const ref = async (path) => ({ path, sha256: sha256(await readFile(join(root, path))) });
  await markResolved(root, "WORK-001", "DIRECT-002", { candidate: head, resolved_at: new Date().toISOString(), resolved_by: "aud",
    evidence: [await ref(retest)], retest: { quality_plan: await ref(plan), quality_run: { ...(await ref(run)), run_id: "retest-1" } } });
  const antes = await verifyFindings(root, "WORK-001");
  assert.equal(antes.ok, true, antes.errors.join("\n"));

  await perderSinCopia(root, [evidencia, `${RUNTIME}/aceptacion-DIRECT-001.json`, retest, plan, run, `${RUNTIME}/helper.json`]);
  const perdido = await verifyFindings(root, "WORK-001");
  assert.equal(perdido.ok, false);
  assert.ok(deFinding(perdido, "DIRECT-001").length >= 2 && deFinding(perdido, "DIRECT-002").length >= 2, perdido.errors.join("\n"));
  assert.match(perdido.errors.join("\n"), /nilo finding:attest-evidence --id WORK-001 --finding-id DIRECT-001 --reason TEXT --claim-id UUID --owner AUDITOR/,
    "el error nombra la salida");

  const registrada = await attestLostEvidence({ project: root, id: "WORK-001", findingId: "DIRECT-001",
    reason: "Evidencia fijada antes de 5.20.1 y reescrita; se da por perdida", claimId: auditor.claim_id, owner: "aud" });
  assert.equal(registrada.status, "recorded");
  assert.deepEqual(registrada.lost.map((entry) => entry.field), ["evidence", "acceptance.evidence"]);
  assert.deepEqual(deFinding(await verifyFindings(root, "WORK-001"), "DIRECT-001"), []);

  const resuelto = await attestLostEvidence({ project: root, id: "WORK-001", findingId: "DIRECT-002",
    reason: "El retest y su evidencia se reescribieron antes de guardar copia", claimId: auditor.claim_id, owner: "aud" });
  assert.deepEqual(resuelto.lost.map((entry) => entry.field),
    ["evidence", "resolution.evidence", "resolution.retest.quality_plan", "resolution.retest.quality_run"]);
  const despues = await verifyFindings(root, "WORK-001");
  assert.equal(despues.ok, true, despues.errors.join("\n"));
  assert.match(despues.warnings.join("\n"), /DIRECT-001: evidencia de aceptación .* se perdió; el auditor aud atestó la pérdida .*su contenido original no se verificó/);
  assert.match(despues.warnings.join("\n"), /DIRECT-002: plan del retest .* se perdió/);
});

test("#66: sin pérdida, con la copia alterada o sin ser el auditor independiente no se atesta, y una atestación alterada, ajena o de otro cuerpo no vale", async (t) => {
  const { root, auditor } = await conAuditor(t, "atestacion-limites");
  const evidencia = await fijar(root, "a11y.json", JSON.stringify({ result_status: "FAIL" }));
  await aceptada(root, "DIRECT-001", evidencia);
  await aceptada(root, "DIRECT-002", evidencia);
  const atestar = (findingId, who = { claimId: auditor.claim_id, owner: "aud" }) => attestLostEvidence({ project: root, id: "WORK-001", findingId,
    reason: "Evidencia fijada antes de 5.20.1 y reescrita después", ...who });
  await assert.rejects(atestar("DIRECT-001"), /ATTEST-NOTHING-LOST/);
  // Sólo el titular del claim de auditor decide, y nunca quien entregó el candidato.
  await assert.rejects(atestar("DIRECT-001", { claimId: auditor.claim_id, owner: "dev" }), /AUDITOR-CLAIM-MISMATCH/);
  await assert.rejects(atestar("DIRECT-001", { claimId: "otro", owner: "aud" }), /AUDITOR-CLAIM-MISMATCH/);

  // Una copia que existe con otro contenido es una alteración, no una pérdida.
  const copia = join(root, ".Nilo", "runtime", "finding-evidence", sha256(await readFile(join(root, evidencia))));
  await writeFile(join(root, evidencia), "reescrita", "utf8");
  await writeFile(copia, "alterada", "utf8");
  await assert.rejects(atestar("DIRECT-001"), /ATTEST-COPY-ALTERED/);

  await perderSinCopia(root, [evidencia, `${RUNTIME}/aceptacion-DIRECT-001.json`, `${RUNTIME}/aceptacion-DIRECT-002.json`]);
  const registrada = await atestar("DIRECT-001");
  assert.deepEqual(deFinding(await verifyFindings(root, "WORK-001"), "DIRECT-001"), []);

  // La misma atestación copiada a otro finding con la misma evidencia no lo atesta.
  const directorio = join(root, ".Nilo", "runtime", "findings", "WORK-001", "attestations");
  await writeFile(join(directorio, "DIRECT-002.copiada.json"), await readFile(join(root, registrada.path)));
  const ajena = await verifyFindings(root, "WORK-001");
  assert.ok(deFinding(ajena, "DIRECT-002").length > 0);
  assert.match(ajena.warnings.join("\n"), /DIRECT-002: la atestación .* no vale \(ATTESTATION-FINDING-MISMATCH\)/);

  // Un finding con otro cuerpo bajo el mismo id no hereda la atestación.
  const findingPath = join(root, ".Nilo", "runtime", "findings", "WORK-001", "DIRECT-001.json");
  const finding = await readJson(findingPath);
  const body = { ...finding.body, summary: "Otro defecto con el mismo identificador" };
  await writeJsonAtomic(findingPath, { ...finding, body, body_sha256: sha256(body) });
  const otroCuerpo = await verifyFindings(root, "WORK-001");
  assert.ok(deFinding(otroCuerpo, "DIRECT-001").length > 0);
  assert.match(otroCuerpo.warnings.join("\n"), /DIRECT-001: la atestación .* no vale \(ATTESTATION-BODY-MISMATCH\)/);
  await writeJsonAtomic(findingPath, finding);

  // Un registro editado después no conserva su hash y deja de valer.
  const record = await readJson(join(root, registrada.path));
  await writeJsonAtomic(join(root, registrada.path), { ...record, attestation: { ...record.attestation, reason: "otro motivo cualquiera" } });
  const alterada = await verifyFindings(root, "WORK-001");
  assert.ok(deFinding(alterada, "DIRECT-001").length > 0, "alterada, la pérdida vuelve a bloquear");
  assert.match(alterada.warnings.join("\n"), /DIRECT-001: la atestación .* no vale \(ATTESTATION-INTEGRITY\)/);

  // Una atestación firmada por el propietario en 7.x no vale hasta que upgrade la convierte, y se dice.
  await writeJsonAtomic(join(root, registrada.path), { grant: { id: "legada", issuer: "nilo-owner-evidence-attestation" }, signature: "x" });
  assert.match((await verifyFindings(root, "WORK-001")).warnings.join("\n"), /DIRECT-001: la atestación legada no vale \(ATTESTATION-LEGACY-SIGNED/);
});

// U3 (9.0.0): sin retest. La auditoría del bloque es la prueba de una unit de código; el auditor con su claim, la de una general.
test("una resolución por la auditoría del bloque o del auditor vale sin retest, y sin su prueba no", async (t) => {
  const { root, cleanup } = await fixture("resolucion-9");
  t.after(cleanup);
  await seed(root);
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "baseline"]);
  await openDirectFinding(root);
  const base = { candidate: candidateAt(root, git(root, ["rev-parse", "HEAD"])), resolved_at: new Date().toISOString(), resolved_by: "aud-1" };
  const evidence = [{ path: "src/feature.js", sha256: sha256(await readFile(join(root, "src", "feature.js"))) }];
  const casos = [
    [{ ...base, evidence: [], block_audit: { block: "iniciativa/B-000", observed: "la entrada se valida antes de usarla", evidence: "src/feature.js:1" } }, null],
    [{ ...base, evidence: [], block_audit: { block: "", observed: "", evidence: "" } }, /resolución por la auditoría del bloque sin bloque, observado o evidencia/],
    [{ ...base, evidence, audit: { claim_id: "claim-auditor" } }, null],
    [{ ...base, evidence, audit: {} }, /resolución del auditor sin el claim/],
    [{ ...base, evidence: [], audit: { claim_id: "claim-auditor" } }, /resolución sin evidencia nueva/],
  ];
  for (const [resolution, error] of casos) {
    await markResolved(root, "WORK-001", "DIRECT-001", resolution);
    const report = await verifyFindings(root, "WORK-001");
    if (error) assert.match(report.errors.join("\n"), error, JSON.stringify(resolution));
    else assert.equal(report.ok, true, `${JSON.stringify(resolution)}: ${report.errors.join("\n")}`);
  }
});
