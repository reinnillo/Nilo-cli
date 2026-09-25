import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { tmpdir } from "node:os";
import { sha256 } from "#core/json";
import { auditRound, openDebuggingTask, readCodeRun, recordDebuggerRound, recordDeveloperRound, startCodeRun } from "#execution/code-run";
import { harnessPaths } from "#core/paths";
import { approveQualityExecution } from "#execution/execution";
import { buildOwnerGrant } from "#execution/owner-grant";
import { buildQualityPlan } from "#quality/quality";
import { createAuditReceipt, verifyAuditReceipt } from "#governance/audit";
import { executeQualityPlan } from "#quality/quality-executor";
import { isolateCandidate, releaseCandidateIsolation } from "#quality/candidate-isolation";
import { initOwnerKey } from "#governance/owner-signature";
import { ownerWaive } from "#governance/quality-waiver";
import { claimWorkItem } from "#work/claims";
import { checkCliCommand } from "#cli/cli";
import { checkedNextAction as nextAction } from "./support/next-contract.mjs";
import { addAuthorizedWorkItem } from "./support/planning.mjs";
import { prepareClose } from "#governance/close";
import { BASES, DIAGNOSIS, PASS_CHECK, UNIT, auditar, claimVivo, commitearSiHaceFalta, delegar, entregar, gitIn, proyecto, reclamar,
  runnerDePrueba, soltar } from "./support/code-cycle.mjs";

/**
 * Matriz del plan del candidato (5.18.0, Q2).
 *
 * El Quality Plan de un candidato lo resolvía cada comando por su lado:
 * `owner:sign` antes de la auditoría, la certificación de `code:run:audit` tras
 * el PASS, `quality:plan` a mano. En cada escenario los tres tienen que medir el
 * mismo candidato —la misma base, el mismo head, los mismos ficheros— o
 * rechazarlo por el mismo motivo. Además, el recibo que sale verifica y cierra.
 */

const PASSPHRASE = "una passphrase larga de prueba";
const relativo = (root, path) => relative(root, path).replaceAll("\\", "/");

/** Lo que identifica al plan: qué mide, no sus bytes (presupuesto y evidencia cambian con cada ejecución). */
function identidad(plan) {
  return { base: plan.base_sha, head: plan.head.commit_sha, changed: plan.changed_files.map((entry) => entry.path).sort() };
}

async function planPersistido(root) {
  return JSON.parse(await readFile(join(root, ".Nilo", "runtime", "quality", "plans", `${UNIT}.json`), "utf8"));
}

/** El plan que cubriría la firma del propietario, con el claim del auditor. */
async function planDeLaFirma(root) {
  if ((await claimVivo(root))?.role !== "auditor") await reclamar(root, "auditor");
  const firma = await buildOwnerGrant({ project: root, id: UNIT });
  return firma.quality_plan_status === "READY"
    ? { status: "READY", plan: identidad(await planPersistido(root)) }
    : { status: firma.quality_plan_status, detail: firma.quality_plan_error ?? null };
}

/** El plan con el que `code:run:audit` certifica el PASS en el mismo comando. */
async function planDeLaCertificacion(root) {
  if ((await claimVivo(root))?.role !== "auditor") await reclamar(root, "auditor");
  const claim = await claimVivo(root);
  const run = await auditRound({ project: root, id: UNIT, agentId: claim.owner, claimId: claim.claim_id,
    delegationId: await delegar(root, claim.owner, "auditor"), checkResults: [PASS_CHECK], runner: runnerDePrueba() });
  const certification = run.rounds.at(-1).audit.certification;
  if (certification.status !== "CERTIFIED") return { status: certification.code, detail: certification.detail };
  return { status: "CERTIFIED", receipt: certification.receipt, plan: identidad(await planPersistido(root)) };
}

async function rondaSinCambios(root) {
  await reclamar(root, "developer");
  const claim = await claimVivo(root);
  await recordDeveloperRound({ project: root, id: UNIT, agentId: claim.owner, claimId: claim.claim_id,
    delegationId: await delegar(root, claim.owner, "developer"),
    response: { summary: "La ronda anterior ya contiene el cambio pedido", files_changed: [], assumptions: [],
      direct_tests: [{ command: "node --version", exit_code: 0, stdout: "v", stderr: "" }] } });
}

async function commitAjeno(root, path) {
  await writeFile(join(root, path), "otra unit\n", "utf8");
  gitIn(root, ["add", path]); gitIn(root, ["commit", "-m", "otra unit"]);
}

/** #64: el developer commitea su entrega antes de registrarla, como le pide su prompt. */
async function entregaCommiteada(root) {
  if (!(await readCodeRun(root, UNIT).catch(() => null))) await startCodeRun({ project: root, workItemId: UNIT });
  await reclamar(root, "developer");
  await writeFile(join(root, "src", "commiteada.mjs"), "export const commiteada = 1;\n", "utf8");
  gitIn(root, ["add", "src/commiteada.mjs"]); gitIn(root, ["commit", "-m", "entrega del developer"]);
  const claim = await claimVivo(root);
  await recordDeveloperRound({ project: root, id: UNIT, agentId: claim.owner, claimId: claim.claim_id,
    delegationId: await delegar(root, claim.owner, "developer"),
    response: { summary: "Helper entregado y commiteado antes de registrarlo", files_changed: ["src/commiteada.mjs"], assumptions: [],
      direct_tests: [{ command: "node --version", exit_code: 0, stdout: "v", stderr: "" }] } });
}

/** Un run de 5.20.1 registró esa misma entrega vacía, con la base en el commit del developer. */
async function comoLaRegistraba5201(root) {
  const path = join(harnessPaths(root).codeRuns, `${UNIT}.json`);
  const run = JSON.parse(await readFile(path, "utf8"));
  const developer = run.rounds[0].developer;
  developer.diff = { mode: "working-tree", base: null, head: null, changed_paths: [], excluded_cli_input_paths: [], pre_existing_dirty: [], stat: "" };
  developer.candidate = { mode: "working-tree", base: { commit_sha: gitIn(root, ["rev-parse", "HEAD"]) }, files: [] };
  delete run.baseline.head;
  await writeFile(path, JSON.stringify(run), "utf8");
}

/** #65: un run que termina FAILED sin certificar deja su candidato commiteado; el siguiente lo retoma. */
async function sobreUnRunFallido(root) {
  await entregar(root); commitearSiHaceFalta(root);
  await auditar(root, { result: "FAIL" });
  await entregar(root); commitearSiHaceFalta(root);
  await auditar(root, { result: "FAIL" });
  await reclamar(root, "debugger");
  await openDebuggingTask({ project: root, id: UNIT });
  const claim = await claimVivo(root);
  await recordDebuggerRound({ project: root, id: UNIT, agentId: claim.owner, claimId: claim.claim_id,
    delegationId: await delegar(root, claim.owner, "debugger"), diagnosis: DIAGNOSIS, outcome: "FAILED" });
  await startCodeRun({ project: root, workItemId: UNIT });
  await entregaCommiteada(root);
}

const entregados = (root) => gitIn(root, ["diff", "--name-only", BASES.get(root), "HEAD", "--", "src"]).split(/\r?\n/).filter(Boolean).sort();

const FILAS = [
  { nombre: "#56 una ronda con diff commiteada", construir: async (root) => { await entregar(root); commitearSiHaceFalta(root); } },
  { nombre: "#56 una ronda sin cambios tras otra ya commiteada",
    construir: async (root) => {
      await entregar(root); commitearSiHaceFalta(root);
      await auditar(root, { result: "FAIL" });
      await rondaSinCambios(root);
    } },
  { nombre: "dos rondas, cada una commiteada",
    construir: async (root) => {
      await entregar(root); commitearSiHaceFalta(root);
      await auditar(root, { result: "FAIL" });
      await entregar(root); commitearSiHaceFalta(root);
    } },
  { nombre: "un commit ajeno encima que toca el write_set es parte del candidato",
    construir: async (root) => { await entregar(root); commitearSiHaceFalta(root); await commitAjeno(root, "src/ajeno.mjs"); } },
  { nombre: "#64 la entrega se commitea antes de registrarla", construir: entregaCommiteada },
  { nombre: "#64 run anterior que registró vacía la entrega commiteada",
    construir: async (root) => { await entregaCommiteada(root); await comoLaRegistraba5201(root); } },
  { nombre: "#65 un run nuevo sobre uno FAILED sin certificar mide desde la base de la unit", construir: sobreUnRunFallido },
];

test("owner:sign y la certificación de code:run:audit miden el mismo candidato, y su recibo cierra", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-plan-candidato-"));
  process.env.NILO_HOME = join(parent, "home");
  t.after(() => rm(parent, { recursive: true, force: true }));
  let index = 0;
  for (const fila of FILAS) {
    await t.test(fila.nombre, async () => {
      const root = await proyecto(parent, `fila-${index += 1}`);
      await fila.construir(root);
      const esperado = { base: BASES.get(root), head: gitIn(root, ["rev-parse", "HEAD"]), changed: entregados(root) };

      const firma = await planDeLaFirma(root);
      assert.deepEqual(firma, { status: "READY", plan: esperado }, "owner:sign no cubre el plan del candidato entero");
      const certificacion = await planDeLaCertificacion(root);
      assert.equal(certificacion.status, "CERTIFIED", certificacion.detail);
      assert.deepEqual(certificacion.plan, esperado, "code:run:audit certificó otro plan que el que firma el propietario");

      const verificado = await verifyAuditReceipt(root, certificacion.receipt, { id: UNIT });
      assert.equal(verificado.ok, true, verificado.errors.join("; "));
      // El plan que fija el recibo es el que devuelve quality:plan para el mismo candidato (#55).
      const replan = await buildQualityPlan({ project: root, id: UNIT, base: esperado.base });
      assert.equal(replan.pinned_by, certificacion.receipt);
      await soltar(root);
      const orquestador = await reclamar(root, "orchestrator");
      const cierre = await prepareClose({ project: root, id: UNIT, claimId: orquestador.claim_id, owner: orquestador.owner,
        auditReceipt: certificacion.receipt });
      assert.equal(cierre.proposal.body.audit.path, certificacion.receipt);
    });
  }
});

test("con un plan persistido y commits de otras units encima, la firma y la aprobación rechazan medirlos (#56)", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-plan-desplazado-"));
  process.env.NILO_HOME = join(parent, "home");
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, "desplazado");
  await entregar(root); commitearSiHaceFalta(root);
  const { path, plan } = await buildQualityPlan({ project: root, id: UNIT, base: BASES.get(root) });
  await commitAjeno(root, "docs-ajeno.md");
  const bytes = await readFile(path);

  const firma = await planDeLaFirma(root);
  assert.equal(firma.status, "CANDIDATE-NOT-HEAD");
  const claim = await claimVivo(root);
  await assert.rejects(approveQualityExecution({ project: root, qualityPlan: relativo(root, path), approvedBy: "propietario",
    claimId: claim.claim_id, owner: claim.owner }), new RegExp(`QUALITY-HEAD-MISMATCH: el plan audita ${plan.head.commit_sha}`));
  assert.equal(sha256(await readFile(path)), sha256(bytes), "rechazar no reescribe el plan");
});

test("candidate:isolate: la firma y quality:plan miden en el árbol aislado el candidato que quedó debajo (#56)", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-plan-aislado-"));
  process.env.NILO_HOME = join(parent, "home");
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, "aislado");
  await entregar(root); commitearSiHaceFalta(root);
  const candidato = gitIn(root, ["rev-parse", "HEAD"]);
  const esperado = { base: BASES.get(root), head: candidato, changed: entregados(root) };
  await buildQualityPlan({ project: root, id: UNIT, base: esperado.base });
  await commitAjeno(root, "docs-ajeno.md");
  const aislado = await isolateCandidate({ project: root, head: candidato, apply: true });

  if ((await claimVivo(root))?.role !== "auditor") await reclamar(root, "auditor");
  const firma = await buildOwnerGrant({ project: aislado.path, id: UNIT });
  assert.equal(firma.quality_plan_status, "READY", firma.quality_plan_error ?? "");
  assert.deepEqual(identidad(await planPersistido(aislado.path)), esperado);
  const manual = await buildQualityPlan({ project: aislado.path, id: UNIT, base: esperado.base });
  assert.deepEqual(identidad(manual.plan), esperado);
  const claim = await claimVivo(root);
  const aprobado = await approveQualityExecution({ project: aislado.path, qualityPlan: relativo(aislado.path, manual.path),
    approvedBy: "propietario", claimId: claim.claim_id, owner: claim.owner });
  assert.equal(aprobado.approval.quality_plan_sha256, sha256(await readFile(manual.path)));
  await releaseCandidateIsolation({ project: root, head: candidato, apply: true, force: true });
});

test("un recibo de una versión anterior, con el plan de la última ronda, sigue verificando y nadie reescribe su plan (#55)", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-plan-anterior-"));
  process.env.NILO_HOME = join(parent, "home");
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, "anterior");
  await entregar(root); commitearSiHaceFalta(root);
  await auditar(root, { result: "FAIL" });
  const baseDeLaRonda = gitIn(root, ["rev-parse", "HEAD"]);
  await entregar(root); commitearSiHaceFalta(root);
  // Sin runner en la auditoría la certificación queda pendiente y el auditor la
  // firma a mano, con el plan que medía sólo la última ronda, como antes de 5.18.0.
  await auditar(root);
  const claim = await claimVivo(root);
  const antiguo = await buildQualityPlan({ project: root, id: UNIT, base: baseDeLaRonda });
  const planPath = relativo(root, antiguo.path);
  const aprobacion = await approveQualityExecution({ project: root, qualityPlan: planPath, approvedBy: "propietario",
    allowUnrestrictedNetwork: true, apply: true, claimId: claim.claim_id, owner: claim.owner });
  await executeQualityPlan({ project: root, qualityPlan: planPath, role: "auditor", runId: "certificado-anterior",
    executionApproval: aprobacion.path, executionRunner: runnerDePrueba(), claimId: claim.claim_id, owner: claim.owner });
  const recibo = await createAuditReceipt({ project: root, id: UNIT, auditorAgent: claim.owner, verdict: "PASS",
    runId: "certificado-anterior", qualityPlan: planPath });
  const receiptPath = relativo(root, recibo.path);
  const bytes = await readFile(antiguo.path);

  assert.equal((await verifyAuditReceipt(root, receiptPath, { id: UNIT })).ok, true);
  // La base del candidato entero es otra: quality:plan no reescribe el plan fijado, lo rechaza.
  await assert.rejects(buildQualityPlan({ project: root, id: UNIT, base: BASES.get(root) }), /QUALITY-PLAN-PINNED/);
  assert.equal((await buildQualityPlan({ project: root, id: UNIT, base: baseDeLaRonda })).pinned_by, receiptPath);
  assert.equal(sha256(await readFile(antiguo.path)), sha256(bytes), "nadie reescribe el plan que fija el recibo");
  await soltar(root);
  const orquestador = await reclamar(root, "orchestrator");
  const cierre = await prepareClose({ project: root, id: UNIT, claimId: orquestador.claim_id, owner: orquestador.owner, auditReceipt: receiptPath });
  assert.equal(cierre.proposal.body.audit.path, receiptPath);
});

/** Unit high con sólo la validación unit: el plan exige además integration y queda en CONFIGURATION_REQUIRED. */
async function sinIntegration(parent, name) {
  const root = await proyecto(parent, name, { risk: "high" });
  const configPath = join(root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.quality.validations = config.quality.validations.filter((entry) => entry.category === "unit");
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  await entregar(root); commitearSiHaceFalta(root);
  return root;
}

test("sin la categoría obligatoria, la firma, la aprobación y la certificación rechazan el mismo plan, y next da el paso (#39)", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-plan-falta-"));
  process.env.NILO_HOME = join(parent, "home");
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await sinIntegration(parent, "falta");
  const firma = await planDeLaFirma(root);
  assert.equal(firma.status, "CONFIGURATION_REQUIRED");
  const plan = await planPersistido(root);
  assert.deepEqual(plan.missing_required_categories, ["integration"]);
  const claim = await claimVivo(root);
  await assert.rejects(approveQualityExecution({ project: root, qualityPlan: `.Nilo/runtime/quality/plans/${UNIT}.json`,
    approvedBy: "propietario", claimId: claim.claim_id, owner: claim.owner }), /QUALITY-CONFIGURATION-REQUIRED/);
  const certificacion = await planDeLaCertificacion(root);
  assert.equal(certificacion.status, "QUALITY-CONFIGURATION-REQUIRED");
  assert.deepEqual(identidad(await planPersistido(root)), identidad(plan), "la certificación rechazó otro plan que la firma");
  await soltar(root);
  const payload = await nextAction({ project: root });
  assert.ok(payload.blockers.some((entry) => entry.code === "QUALITY-VALIDATION-REQUIRED"), JSON.stringify(payload.blockers));
});

test("con la categoría eximida por el propietario, la firma y la certificación ven el mismo plan READY (#57)", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-plan-eximido-"));
  process.env.NILO_HOME = join(parent, "home");
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await sinIntegration(parent, "eximido");
  assert.equal((await planDeLaFirma(root)).status, "CONFIGURATION_REQUIRED");
  await initOwnerKey({ project: root, apply: true, askPassphrase: async () => PASSPHRASE });
  await ownerWaive({ project: root, id: UNIT, category: "integration", reason: "La unit no integra ningún servicio externo",
    askPassphrase: async () => PASSPHRASE });
  const esperado = { base: BASES.get(root), head: gitIn(root, ["rev-parse", "HEAD"]), changed: entregados(root) };

  const firma = await planDeLaFirma(root);
  assert.deepEqual(firma, { status: "READY", plan: esperado });
  assert.equal((await planPersistido(root)).waived_categories[0].category, "integration");
  const certificacion = await planDeLaCertificacion(root);
  assert.equal(certificacion.status, "CERTIFIED", certificacion.detail);
  assert.deepEqual(certificacion.plan, esperado);
  assert.equal((await verifyAuditReceipt(root, certificacion.receipt, { id: UNIT })).ok, true);
});

test("con el diff en un repo hermano, quality:plan, la aprobación y la ejecución usan el mismo plan (#30, #32, #33)", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-plan-hermano-"));
  process.env.NILO_HOME = join(parent, "home");
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, "gobierno", { kind: "general" });
  const service = join(parent, "service");
  await mkdir(service);
  gitIn(service, ["init"]); gitIn(service, ["config", "user.email", "h@e.invalid"]); gitIn(service, ["config", "user.name", "H"]);
  await writeFile(join(service, "service.mjs"), "export const value = 0;\n", "utf8");
  gitIn(service, ["add", "."]); gitIn(service, ["commit", "-m", "base"]);
  const serviceBase = gitIn(service, ["rev-parse", "HEAD"]);
  await writeFile(join(service, "service.mjs"), "export const value = 1;\n", "utf8");
  gitIn(service, ["add", "."]); gitIn(service, ["commit", "-m", "candidato"]);
  const knowledgePath = join(root, ".Nilo", "knowledge", "config.json");
  const knowledge = JSON.parse(await readFile(knowledgePath, "utf8"));
  Object.assign(knowledge, { mode: "ecosystem", ecosystem_root: "..", authority_root: "." });
  await writeFile(knowledgePath, `${JSON.stringify(knowledge, null, 2)}\n`, "utf8");
  await addAuthorizedWorkItem({ project: root, id: "UNIT-HERMANO", goal: "Cambiar el servicio hermano", risk: "low",
    readSet: ["../service/**"], writeSet: ["../service/**"], acceptance: ["El servicio queda validado"], tests: ["node --version"] });

  // #32: la CLI publicada acepta --diff-project.
  assert.equal(checkCliCommand(`nilo quality:plan --id UNIT-HERMANO --base ${serviceBase} --diff-project ../service`).ok, true);
  const claim = await claimWorkItem({ project: root, id: "UNIT-HERMANO", owner: "dev-h", role: "developer", ttlSeconds: 900 });
  const { plan, path } = await buildQualityPlan({ project: root, diffProject: service, id: "UNIT-HERMANO", base: serviceBase });
  assert.deepEqual(plan.changed_files.map((entry) => entry.path), ["service.mjs"]);
  const planPath = relativo(root, path);
  const aprobacion = await approveQualityExecution({ project: root, qualityPlan: planPath, approvedBy: "propietario",
    allowUnrestrictedNetwork: true, apply: true, claimId: claim.claim_id, owner: claim.owner });
  const ejecucion = await executeQualityPlan({ project: root, qualityPlan: planPath, role: "developer", runId: "hermano",
    executionApproval: aprobacion.path, executionRunner: runnerDePrueba(), claimId: claim.claim_id, owner: claim.owner });
  const huella = sha256(await readFile(path));
  assert.equal(aprobacion.quality_plan_sha256, huella);
  assert.equal(ejecucion.quality_plan_sha256, huella);
  assert.equal(ejecucion.ok, true, JSON.stringify(ejecucion.results));
  assert.deepEqual(ejecucion.candidate, plan.head, "la ejecución midió el candidato del repo hermano (#33)");
});
