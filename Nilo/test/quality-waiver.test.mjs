import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { buildQualityPlan } from "#quality/quality";
import { executeQualityPlan } from "#quality/quality-executor";
import { approveQualityExecution } from "#execution/execution";
import { createAuditReceipt } from "#governance/audit";
import { claimWorkItem, releaseClaim } from "#work/claims";
import { recordHistory } from "#work/history";
import { configurationRequiredError } from "#core/errors";
import { verifyAuthorityGrant } from "#governance/approval-authority";
import { currentOwnerGrant, initOwnerKey, ownerAuthority, revokeOwnerGrant } from "#governance/owner-signature";
import { ownerWaive, waiversDirectory } from "#governance/quality-waiver";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

const PASSPHRASE = "una passphrase larga de prueba";
const ID = "UNIT-EXCEPCION";
const MOTIVO = "El módulo no hace ninguna llamada de red ni integra servicios";

function git(root, args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** La validación integration que el entorno no deja pasar (#59). */
const INTEGRATION_ROTA = { id: "integration-1", category: "integration", scope: ".", command: 'node -e "process.exit(1)"' };

/**
 * Unit high con sólo la validación unit registrada: el plan exige además
 * integration por el riesgo y queda en CONFIGURATION_REQUIRED, como en #57.
 * Con `extra`, las validaciones que se registran además de unit.
 */
async function fixture({ extra = [] } = {}) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-excepcion-"));
  const created = join(parent, "project");
  await mkdir(join(created, "src"), { recursive: true });
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Excepcion" }));
  const configPath = join(created, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.quality.validations = [{ id: "unit-1", category: "unit", scope: ".", command: 'node -e "process.exit(0)"' }, ...extra];
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  process.env.NILO_HOME = join(parent, "home");
  const root = await resolveProject(created);
  await addAuthorizedWorkItem({ project: root, id: ID, goal: "Anadir el helper de permisos", risk: "high",
    readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["El helper responde"], tests: ['node -e "process.exit(0)"'] });
  git(root, ["init", "--initial-branch=main"]); git(root, ["config", "user.email", "h@e.invalid"]); git(root, ["config", "user.name", "H"]);
  git(root, ["add", "-A"]); git(root, ["commit", "-m", "base"]);
  const base = git(root, ["rev-parse", "HEAD"]);
  await writeFile(join(root, "src", "helper.mjs"), "export const helper = () => 1;\n", "utf8");
  git(root, ["add", "."]); git(root, ["commit", "-m", "helper"]);
  await initOwnerKey({ project: root, apply: true, askPassphrase: async () => PASSPHRASE });
  return { parent, root, base, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

test("owner:waive firma con la passphrase que una categoría que falta no aplica al candidato (#57)", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const pedir = { project: data.root, id: ID, category: "integration", reason: MOTIVO, askPassphrase: async () => PASSPHRASE };
  await assert.rejects(ownerWaive(pedir), /WAIVER-PLAN-REQUIRED/);

  const { plan } = await buildQualityPlan({ project: data.root, id: ID, base: data.base });
  assert.equal(plan.status, "CONFIGURATION_REQUIRED");
  assert.deepEqual(plan.missing_required_categories, ["integration"]);

  await assert.rejects(ownerWaive({ ...pedir, reason: "no aplica" }), /reason necesita al menos 12/);
  await assert.rejects(ownerWaive({ ...pedir, category: "e2e" }), /WAIVER-CATEGORY-NOT-REQUIRED: .*exige: integration, unit/);
  await assert.rejects(ownerWaive({ ...pedir, expiresInSeconds: 31 * 86_400 }), /OWNER-WAIVE-EXPIRES-INVALID/);
  await assert.rejects(ownerWaive({ ...pedir, askPassphrase: async () => "otra passphrase cualquiera" }), /OWNER-SIGN-PASSPHRASE-INVALID/);

  // Quien firma ve qué firma antes de dar la passphrase.
  let pregunta = "";
  const firmada = await ownerWaive({ ...pedir, askPassphrase: async (prompt) => { pregunta = prompt; return PASSPHRASE; } });
  assert.match(pregunta, /Eximir integration del Quality Plan de UNIT-EXCEPCION/);
  assert.equal(firmada.status, "signed");
  assert.equal(firmada.candidate, plan.head.commit_sha);
  assert.match(firmada.next, new RegExp(`nilo quality:plan --id ${ID} --base ${data.base} --head ${plan.head.commit_sha}$`));
  assert.match(firmada.revoke_with, /owner:revoke --grant-id/);

  const envelope = JSON.parse(await readFile(join(data.root, firmada.path), "utf8"));
  const grant = verifyAuthorityGrant(envelope, await ownerAuthority(data.root));
  assert.equal(grant.issuer, "nilo-owner-waiver");
  assert.equal(grant.category, "integration");
  assert.equal(grant.reason, MOTIVO);
  assert.ok(grant.required_by.length, "la excepción guarda qué regla exigía la categoría");
  assert.deepEqual(grant.validations, [], "a una categoría que falta no se le quita ninguna validación");
  assert.deepEqual(await readdir(waiversDirectory(data.root)), [`${firmada.waiver_id}.json`]);
  // No es un permiso de ejecución: el lector de grants no la ve.
  assert.equal((await currentOwnerGrant(data.root, ID)).envelope, undefined);
});

test("owner:waive exime una categoría que sí tiene validación y la firma nombra las validaciones que deja de exigir (#59)", async (t) => {
  const data = await fixture({ extra: [INTEGRATION_ROTA] }); t.after(data.cleanup);
  const { plan } = await buildQualityPlan({ project: data.root, id: ID, base: data.base });
  assert.equal(plan.status, "READY");
  assert.ok(plan.required.some((entry) => entry.id === "integration-1"));

  let pregunta = "";
  const firmada = await ownerWaive({ project: data.root, id: ID, category: "integration", reason: MOTIVO,
    askPassphrase: async (prompt) => { pregunta = prompt; return PASSPHRASE; } });
  assert.match(pregunta, /Eximir integration del Quality Plan de UNIT-EXCEPCION .* Deja de exigir integration-1 para este candidato/);
  const grant = verifyAuthorityGrant(JSON.parse(await readFile(join(data.root, firmada.path), "utf8")), await ownerAuthority(data.root));
  assert.equal(grant.category, "integration");
  assert.deepEqual(grant.validations, ["integration-1"]);
  await assert.rejects(ownerWaive({ project: data.root, id: ID, category: "e2e", reason: MOTIVO, askPassphrase: async () => PASSPHRASE }),
    /WAIVER-CATEGORY-NOT-REQUIRED/);
});

test("owner:waive rechaza un Quality Plan persistido que no conserva su hash (#57)", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const { path } = await buildQualityPlan({ project: data.root, id: ID, base: data.base });
  const plan = JSON.parse(await readFile(path, "utf8"));
  plan.missing_required_categories = ["integration", "security"];
  await writeFile(path, JSON.stringify(plan), "utf8");
  await assert.rejects(ownerWaive({ project: data.root, id: ID, category: "security", reason: MOTIVO, askPassphrase: async () => PASSPHRASE }),
    /WAIVER-PLAN-INVALID/);
});

test("quality:plan descuenta la categoría eximida con firma válida y la declara en waived_categories (#57)", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const antes = await buildQualityPlan({ project: data.root, id: ID, base: data.base });
  // Sin excepciones el plan no gana campos: sus bytes son los de siempre.
  assert.equal(Object.hasOwn(antes.plan, "waived_categories"), false);

  const firmada = await ownerWaive({ project: data.root, id: ID, category: "integration", reason: MOTIVO, askPassphrase: async () => PASSPHRASE });
  const { plan } = await buildQualityPlan({ project: data.root, id: ID, base: data.base });
  assert.equal(plan.status, "READY");
  assert.deepEqual(plan.missing_required_categories, []);
  assert.deepEqual(plan.required_categories, ["integration", "unit"], "la categoría sigue siendo obligatoria: sólo deja de faltar");
  assert.equal(plan.waived_categories.length, 1);
  assert.equal(plan.waived_categories[0].category, "integration");
  assert.equal(plan.waived_categories[0].waiver_id, firmada.waiver_id);
  assert.equal(plan.waived_categories[0].reason, MOTIVO);
  assert.equal(plan.remediation, null);

  // Revocada, deja de contar.
  await revokeOwnerGrant({ grantId: firmada.waiver_id, apply: true });
  const revocada = await buildQualityPlan({ project: data.root, id: ID, base: data.base });
  assert.equal(revocada.plan.status, "CONFIGURATION_REQUIRED");
  assert.deepEqual(revocada.plan.missing_required_categories, ["integration"]);
});

test("quality:plan saca de required las validaciones de una categoría eximida y las declara en waived_categories (#59)", async (t) => {
  const data = await fixture({ extra: [INTEGRATION_ROTA] }); t.after(data.cleanup);
  const antes = await buildQualityPlan({ project: data.root, id: ID, base: data.base });
  assert.equal(Object.hasOwn(antes.plan, "waived_categories"), false);
  const firmada = await ownerWaive({ project: data.root, id: ID, category: "integration", reason: MOTIVO, askPassphrase: async () => PASSPHRASE });

  const { plan } = await buildQualityPlan({ project: data.root, id: ID, base: data.base });
  assert.equal(plan.status, "READY");
  assert.deepEqual(plan.required.map((entry) => entry.id), ["unit-1"]);
  const eximida = plan.recommended.find((entry) => entry.id === "integration-1");
  assert.equal(eximida.selection_bucket, "recommended");
  assert.equal(eximida.trigger, "owner-waiver");
  assert.match(eximida.reason, new RegExp(firmada.waiver_id));
  assert.deepEqual(plan.waived_categories.map(({ category, validations }) => ({ category, validations })),
    [{ category: "integration", validations: ["integration-1"] }]);
  assert.deepEqual(plan.required_categories, ["integration", "unit"], "la categoría sigue siendo obligatoria");
  assert.deepEqual(plan.commands, ['node -e "process.exit(0)"']);
  assert.equal(plan.revalidation.must_execute.includes("integration-1"), false);

  // Firmar otra vez sobre el plan ya eximido sigue nombrando la validación que se deja de exigir.
  const otraVez = await ownerWaive({ project: data.root, id: ID, category: "integration", reason: MOTIVO, askPassphrase: async () => PASSPHRASE });
  const envelope = JSON.parse(await readFile(join(data.root, otraVez.path), "utf8"));
  assert.deepEqual(envelope.grant.validations, ["integration-1"]);

  // Con todas las requeridas eximidas no queda nada que ejecutar: el plan no está listo.
  await ownerWaive({ project: data.root, id: ID, category: "unit", reason: MOTIVO, askPassphrase: async () => PASSPHRASE });
  const vacio = await buildQualityPlan({ project: data.root, id: ID, base: data.base });
  assert.deepEqual(vacio.plan.required, []);
  assert.equal(vacio.plan.status, "CONFIGURATION_REQUIRED");
  assert.match(vacio.plan.remediation.alternatives.join("\n"), /no sustituyen a una validación/);

  // Revocadas, las validaciones vuelven a exigirse.
  for (const waiver of [firmada, otraVez]) await revokeOwnerGrant({ grantId: waiver.waiver_id, apply: true });
  const revocada = await buildQualityPlan({ project: data.root, id: ID, base: data.base });
  assert.deepEqual(revocada.plan.waived_categories.map((entry) => entry.category), ["unit"]);
  assert.ok(revocada.plan.required.some((entry) => entry.id === "integration-1"));

  // Otro candidato no hereda la excepción.
  await writeFile(join(data.root, "src", "otro.mjs"), "export const otro = 2;\n", "utf8");
  git(data.root, ["add", "."]); git(data.root, ["commit", "-m", "otra ronda"]);
  const otro = await buildQualityPlan({ project: data.root, id: ID, base: data.base });
  assert.equal(Object.hasOwn(otro.plan, "waived_categories"), false);
  assert.deepEqual(otro.plan.required.map((entry) => entry.id), ["integration-1", "unit-1"]);
});

/** Un runner del host que ejecuta de verdad: el único que concede el carril local sin firma. */
const RUNNER_DEL_HOST = {
  enforces_network: true, isolates_credentials: true, confines_workspace: true,
  run(operation, root) {
    return new Promise((resolve) => {
      const started_at = new Date().toISOString(); let stdout = ""; let stderr = "";
      const child = spawn(operation.executable, operation.args, { cwd: join(root, operation.cwd), shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      child.stdout.on("data", (chunk) => { stdout += chunk; });
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      const settle = (exit_code) => resolve({ exit_code, stdout, stderr, started_at, finished_at: new Date().toISOString(), enforcement: { network_enforced: true } });
      child.on("error", () => settle(-1));
      child.on("close", (code) => settle(code ?? -1));
    });
  },
};

async function corridaDelAuditor(root, qualityPlan, claim, runId) {
  const approval = await approveQualityExecution({ project: root, qualityPlan, approvedBy: "human-test-owner", allowUnrestrictedNetwork: true,
    apply: true, claimId: claim.claim_id, owner: claim.owner });
  return executeQualityPlan({ project: root, qualityPlan, role: "auditor", runId, executionRunner: RUNNER_DEL_HOST,
    executionApproval: approval.path, claimId: claim.claim_id, owner: claim.owner });
}

test("audit:create PASS sobre una Quality Run fallida nombra lo que falló y la salida firmada; tras owner:waive certifica (#59)", async (t) => {
  const data = await fixture({ extra: [INTEGRATION_ROTA] }); t.after(data.cleanup);
  const { root, base } = data;
  const developer = await claimWorkItem({ project: root, id: ID, owner: "dev", role: "developer", ttlSeconds: 60 });
  await recordHistory({ project: root, id: ID, role: "developer", outcome: "COMPLETED", runId: "run-dev", agentId: "dev" });
  await releaseClaim({ project: root, id: ID, claimId: developer.claim_id, owner: "dev" });
  const { path } = await buildQualityPlan({ project: root, id: ID, base });
  const qualityPlan = relative(root, path).replaceAll("\\", "/");
  const auditor = await claimWorkItem({ project: root, id: ID, owner: "audit", role: "auditor", ttlSeconds: 300 });
  const rota = await corridaDelAuditor(root, qualityPlan, auditor, "audit-rota");
  assert.equal(rota.ok, false);

  const certificar = (runId) => createAuditReceipt({ project: root, id: ID, auditorAgent: "audit", verdict: "PASS", runId, qualityPlan });
  await assert.rejects(certificar("audit-rota"), (error) => {
    assert.match(error.message, /PASS requiere Quality Run auditor exitoso/);
    assert.match(error.message, /integration-1 \(integration\): FAIL, exit 1/);
    assert.doesNotMatch(error.message, /unit-1 \(unit\)/, "sólo nombra lo que no pasó");
    assert.match(error.message, /! nilo owner:waive --id UNIT-EXCEPCION --category integration --reason TEXT/);
    assert.match(error.message, new RegExp(`nilo quality:plan --id UNIT-EXCEPCION --base ${base}`));
    assert.match(error.message, /--verdict BLOCKED/);
    assert.match(error.message, /finding:accept-limitation no exime/);
    return true;
  });

  await ownerWaive({ project: root, id: ID, category: "integration", reason: MOTIVO, askPassphrase: async () => PASSPHRASE });
  await buildQualityPlan({ project: root, id: ID, base });
  const eximida = await corridaDelAuditor(root, qualityPlan, auditor, "audit-eximida");
  assert.equal(eximida.ok, true);
  assert.deepEqual(eximida.results.map((entry) => entry.id), ["unit-1"]);
  const recibo = await certificar("audit-eximida");
  assert.equal(recibo.receipt.body.verdict, "PASS");
});

test("una excepción de otro candidato o vencida no exime (#57)", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  await buildQualityPlan({ project: data.root, id: ID, base: data.base });
  await ownerWaive({ project: data.root, id: ID, category: "integration", reason: MOTIVO, expiresInSeconds: 120, askPassphrase: async () => PASSPHRASE });

  // Vencida: el mismo candidato, dos minutos después.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 10 * 60_000 });
  const vencida = await buildQualityPlan({ project: data.root, id: ID, base: data.base });
  t.mock.timers.reset();
  assert.deepEqual(vencida.plan.missing_required_categories, ["integration"]);

  // Otro candidato: la ronda siguiente no hereda la excepción.
  await writeFile(join(data.root, "src", "helper.mjs"), "export const helper = () => fetch('https://example.invalid');\n", "utf8");
  git(data.root, ["add", "."]); git(data.root, ["commit", "-m", "llamada de red"]);
  const otro = await buildQualityPlan({ project: data.root, id: ID, base: data.base });
  assert.equal(otro.plan.status, "CONFIGURATION_REQUIRED");
  assert.deepEqual(otro.plan.missing_required_categories, ["integration"]);
  assert.equal(Object.hasOwn(otro.plan, "waived_categories"), false);
});

test("la remediación y el error ofrecen owner:waive y dicen por qué una excepción no se aplicó (#57)", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const { plan } = await buildQualityPlan({ project: data.root, id: ID, base: data.base });
  const integration = plan.remediation.missing_categories.find((entry) => entry.category === "integration");
  assert.equal(integration.waive_with, `! nilo owner:waive --id ${ID} --category integration --reason TEXT`);
  assert.equal(Object.hasOwn(integration, "waiver_rejected"), false);
  const error = configurationRequiredError(plan).message;
  assert.match(error, /! nilo owner:waive --id UNIT-EXCEPCION --category integration/);
  assert.match(error, /finding:accept-limitation no exime categorias/);

  const firmada = await ownerWaive({ project: data.root, id: ID, category: "integration", reason: MOTIVO, askPassphrase: async () => PASSPHRASE });
  await writeFile(join(data.root, "src", "otro.mjs"), "export const otro = 2;\n", "utf8");
  git(data.root, ["add", "."]); git(data.root, ["commit", "-m", "otra ronda"]);
  const otro = await buildQualityPlan({ project: data.root, id: ID, base: data.base });
  const rechazada = otro.plan.remediation.missing_categories.find((entry) => entry.category === "integration");
  assert.deepEqual(rechazada.waiver_rejected, [{ waiver_id: firmada.waiver_id, reason: "WAIVER-CANDIDATE-MISMATCH" }]);
  assert.match(configurationRequiredError(otro.plan).message, new RegExp(`Excepcion ${firmada.waiver_id} no aplicada: WAIVER-CANDIDATE-MISMATCH`));
});
