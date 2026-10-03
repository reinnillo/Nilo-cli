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
import { sha256 } from "#core/json";
import { auditorWaive, waiversDirectory } from "#governance/quality-waiver";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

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
 * Con `extra`, las validaciones que se registran además de unit. El developer
 * "dev" ya entregó y el auditor "audit" tiene el claim: él decide las excepciones
 * (S2, 8.0.0).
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
  const developer = await claimWorkItem({ project: root, id: ID, owner: "dev", role: "developer", ttlSeconds: 60 });
  await recordHistory({ project: root, id: ID, role: "developer", outcome: "COMPLETED", runId: "run-dev", agentId: "dev" });
  await releaseClaim({ project: root, id: ID, claimId: developer.claim_id, owner: "dev" });
  const auditor = await claimWorkItem({ project: root, id: ID, owner: "audit", role: "auditor", ttlSeconds: 600 });
  return { parent, root, base, auditor, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

/** La excepción que decide el auditor del fixture. */
const eximir = (data, category, extra = {}) => auditorWaive({ project: data.root, id: ID, category, reason: MOTIVO,
  claimId: data.auditor.claim_id, owner: "audit", ...extra });

test("quality:waive: el auditor independiente exime una categoría que falta y no aplica al candidato (#57, S2)", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  await assert.rejects(eximir(data, "integration"), /WAIVER-PLAN-REQUIRED/);

  const { plan } = await buildQualityPlan({ project: data.root, id: ID, base: data.base });
  assert.equal(plan.status, "CONFIGURATION_REQUIRED");
  assert.deepEqual(plan.missing_required_categories, ["integration"]);

  await assert.rejects(eximir(data, "integration", { reason: "no aplica" }), /reason necesita al menos 12/);
  await assert.rejects(eximir(data, "e2e"), /WAIVER-CATEGORY-NOT-REQUIRED: .*exige: integration, unit/);
  await assert.rejects(eximir(data, "integration", { expiresInSeconds: 31 * 86_400 }), /QUALITY-WAIVE-EXPIRES-INVALID/);
  // Decide sólo el titular del claim vivo de auditor.
  await assert.rejects(eximir(data, "integration", { owner: "dev" }), /AUDITOR-CLAIM-MISMATCH/);
  await assert.rejects(eximir(data, "integration", { claimId: "otro" }), /AUDITOR-CLAIM-MISMATCH/);

  const registrada = await eximir(data, "integration");
  assert.equal(registrada.status, "recorded");
  assert.equal(registrada.candidate, plan.head.commit_sha);
  assert.match(registrada.next, new RegExp(`nilo quality:plan --id ${ID} --base ${data.base} --head ${plan.head.commit_sha}$`));

  const record = JSON.parse(await readFile(join(data.root, registrada.path), "utf8"));
  assert.equal(record.waiver_sha256, sha256(record.waiver), "el registro conserva su hash");
  const { waiver } = record;
  assert.equal(waiver.issuer, "nilo-auditor-waiver");
  assert.deepEqual(waiver.decided_by, { role: "auditor", agent_id: "audit" });
  assert.equal(waiver.category, "integration");
  assert.equal(waiver.reason, MOTIVO);
  assert.ok(waiver.required_by.length, "la excepción guarda qué regla exigía la categoría");
  assert.deepEqual(waiver.validations, [], "a una categoría que falta no se le quita ninguna validación");
  assert.deepEqual(await readdir(waiversDirectory(data.root)), [`${registrada.waiver_id}.json`]);
});

test("quality:waive: quien entregó el candidato no se exime de sus pruebas aunque tenga el claim de auditor (S2)", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  await buildQualityPlan({ project: data.root, id: ID, base: data.base });
  const claimPath = join(data.root, ".Nilo", "runtime", "claims", `${ID}.json`);
  const claim = JSON.parse(await readFile(claimPath, "utf8"));
  await releaseClaim({ project: data.root, id: ID, claimId: data.auditor.claim_id, owner: "audit" });
  await assert.rejects(claimWorkItem({ project: data.root, id: ID, owner: "dev", role: "auditor", ttlSeconds: 600 }), /CERTIFICATION-AUDITOR-NOT-INDEPENDENT/);
  await assert.rejects(eximir(data, "integration"), /AUDITOR-CLAIM-REQUIRED/);
  // Aunque un claim de auditor llegue a nombrarlo, la decisión vuelve a mirar quién entregó.
  await writeFile(claimPath, JSON.stringify({ ...claim, owner: "dev" }), "utf8");
  await assert.rejects(eximir(data, "integration", { owner: "dev" }), /CERTIFICATION-AUDITOR-NOT-INDEPENDENT: dev entregó/);
});

test("quality:waive exime una categoría que sí tiene validación y el registro nombra las validaciones que deja de exigir (#59)", async (t) => {
  const data = await fixture({ extra: [INTEGRATION_ROTA] }); t.after(data.cleanup);
  const { plan } = await buildQualityPlan({ project: data.root, id: ID, base: data.base });
  assert.equal(plan.status, "READY");
  assert.ok(plan.required.some((entry) => entry.id === "integration-1"));

  const registrada = await eximir(data, "integration");
  assert.deepEqual(registrada.validations, ["integration-1"]);
  const { waiver } = JSON.parse(await readFile(join(data.root, registrada.path), "utf8"));
  assert.equal(waiver.category, "integration");
  assert.deepEqual(waiver.validations, ["integration-1"]);
  await assert.rejects(eximir(data, "e2e"), /WAIVER-CATEGORY-NOT-REQUIRED/);
});

test("quality:waive rechaza un Quality Plan persistido que no conserva su hash (#57)", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const { path } = await buildQualityPlan({ project: data.root, id: ID, base: data.base });
  const plan = JSON.parse(await readFile(path, "utf8"));
  plan.missing_required_categories = ["integration", "security"];
  await writeFile(path, JSON.stringify(plan), "utf8");
  await assert.rejects(eximir(data, "security"), /WAIVER-PLAN-INVALID/);
});

test("quality:plan descuenta la categoría eximida con un registro válido y la declara en waived_categories (#57)", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const antes = await buildQualityPlan({ project: data.root, id: ID, base: data.base });
  // Sin excepciones el plan no gana campos: sus bytes son los de siempre.
  assert.equal(Object.hasOwn(antes.plan, "waived_categories"), false);

  const registrada = await eximir(data, "integration");
  const { plan } = await buildQualityPlan({ project: data.root, id: ID, base: data.base });
  assert.equal(plan.status, "READY");
  assert.deepEqual(plan.missing_required_categories, []);
  assert.deepEqual(plan.required_categories, ["integration", "unit"], "la categoría sigue siendo obligatoria: sólo deja de faltar");
  assert.equal(plan.waived_categories.length, 1);
  assert.equal(plan.waived_categories[0].category, "integration");
  assert.equal(plan.waived_categories[0].waiver_id, registrada.waiver_id);
  assert.deepEqual(plan.waived_categories[0].decided_by, { role: "auditor", agent_id: "audit" });
  assert.equal(plan.waived_categories[0].reason, MOTIVO);
  assert.equal(plan.remediation, null);

  // Editado después, el registro no conserva su hash y deja de contar.
  const path = join(data.root, registrada.path);
  const record = JSON.parse(await readFile(path, "utf8"));
  await writeFile(path, JSON.stringify({ ...record, waiver: { ...record.waiver, category: "unit" } }), "utf8");
  const alterada = await buildQualityPlan({ project: data.root, id: ID, base: data.base });
  assert.equal(alterada.plan.status, "CONFIGURATION_REQUIRED");
  assert.deepEqual(alterada.plan.missing_required_categories, ["integration"]);
});

test("quality:plan saca de required las validaciones de una categoría eximida y las declara en waived_categories (#59)", async (t) => {
  const data = await fixture({ extra: [INTEGRATION_ROTA] }); t.after(data.cleanup);
  const antes = await buildQualityPlan({ project: data.root, id: ID, base: data.base });
  assert.equal(Object.hasOwn(antes.plan, "waived_categories"), false);
  const registrada = await eximir(data, "integration");

  const { plan } = await buildQualityPlan({ project: data.root, id: ID, base: data.base });
  assert.equal(plan.status, "READY");
  assert.deepEqual(plan.required.map((entry) => entry.id), ["unit-1"]);
  const eximida = plan.recommended.find((entry) => entry.id === "integration-1");
  assert.equal(eximida.selection_bucket, "recommended");
  assert.equal(eximida.trigger, "waiver");
  assert.match(eximida.reason, new RegExp(`eximida por el auditor audit \\(excepción ${registrada.waiver_id}\\)`));
  assert.deepEqual(plan.waived_categories.map(({ category, validations }) => ({ category, validations })),
    [{ category: "integration", validations: ["integration-1"] }]);
  assert.deepEqual(plan.required_categories, ["integration", "unit"], "la categoría sigue siendo obligatoria");
  assert.deepEqual(plan.commands, ['node -e "process.exit(0)"']);
  assert.equal(plan.revalidation.must_execute.includes("integration-1"), false);

  // Eximir otra vez sobre el plan ya eximido sigue nombrando la validación que se deja de exigir.
  const otraVez = await eximir(data, "integration");
  const record = JSON.parse(await readFile(join(data.root, otraVez.path), "utf8"));
  assert.deepEqual(record.waiver.validations, ["integration-1"]);

  // Con todas las requeridas eximidas no queda nada que ejecutar: el plan no está listo.
  await eximir(data, "unit");
  const vacio = await buildQualityPlan({ project: data.root, id: ID, base: data.base });
  assert.deepEqual(vacio.plan.required, []);
  assert.equal(vacio.plan.status, "CONFIGURATION_REQUIRED");
  assert.match(vacio.plan.remediation.alternatives.join("\n"), /no sustituyen a una validación/);

  // Sin sus registros, las validaciones vuelven a exigirse.
  for (const waiver of [registrada, otraVez]) await rm(join(data.root, waiver.path));
  const retirada = await buildQualityPlan({ project: data.root, id: ID, base: data.base });
  assert.deepEqual(retirada.plan.waived_categories.map((entry) => entry.category), ["unit"]);
  assert.ok(retirada.plan.required.some((entry) => entry.id === "integration-1"));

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
  const approval = await approveQualityExecution({ project: root, qualityPlan, approvedBy: "orchestrator-test", allowUnrestrictedNetwork: true,
    apply: true, claimId: claim.claim_id, owner: claim.owner });
  return executeQualityPlan({ project: root, qualityPlan, role: "auditor", runId, executionRunner: RUNNER_DEL_HOST,
    executionApproval: approval.path, claimId: claim.claim_id, owner: claim.owner });
}

test("audit:create PASS sobre una Quality Run fallida nombra lo que falló y la salida del auditor; tras quality:waive certifica (#59)", async (t) => {
  const data = await fixture({ extra: [INTEGRATION_ROTA] }); t.after(data.cleanup);
  const { root, base, auditor } = data;
  const { path } = await buildQualityPlan({ project: root, id: ID, base });
  const qualityPlan = relative(root, path).replaceAll("\\", "/");
  const rota = await corridaDelAuditor(root, qualityPlan, auditor, "audit-rota");
  assert.equal(rota.ok, false);

  const certificar = (runId) => createAuditReceipt({ project: root, id: ID, auditorAgent: "audit", verdict: "PASS", runId, qualityPlan });
  await assert.rejects(certificar("audit-rota"), (error) => {
    assert.match(error.message, /PASS requiere Quality Run auditor exitoso/);
    assert.match(error.message, /integration-1 \(integration\): FAIL, exit 1/);
    assert.doesNotMatch(error.message, /unit-1 \(unit\)/, "sólo nombra lo que no pasó");
    assert.match(error.message, /nilo quality:waive --id UNIT-EXCEPCION --category integration --reason TEXT --claim-id UUID --owner AUDITOR/);
    assert.match(error.message, new RegExp(`nilo quality:plan --id UNIT-EXCEPCION --base ${base}`));
    assert.match(error.message, /--verdict BLOCKED/);
    assert.match(error.message, /finding:accept-limitation no exime/);
    return true;
  });

  await eximir(data, "integration");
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
  await eximir(data, "integration", { expiresInSeconds: 120 });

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

test("la remediación y el error ofrecen quality:waive y dicen por qué una excepción no se aplicó (#57)", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const { plan } = await buildQualityPlan({ project: data.root, id: ID, base: data.base });
  const integration = plan.remediation.missing_categories.find((entry) => entry.category === "integration");
  assert.equal(integration.waive_with, `nilo quality:waive --id ${ID} --category integration --reason TEXT --claim-id UUID --owner AUDITOR`);
  assert.equal(Object.hasOwn(integration, "waiver_rejected"), false);
  const error = configurationRequiredError(plan).message;
  assert.match(error, /la exime el auditor independiente con su motivo: nilo quality:waive --id UNIT-EXCEPCION --category integration/);
  assert.match(error, /finding:accept-limitation no exime categorias/);

  const registrada = await eximir(data, "integration");
  await writeFile(join(data.root, "src", "otro.mjs"), "export const otro = 2;\n", "utf8");
  git(data.root, ["add", "."]); git(data.root, ["commit", "-m", "otra ronda"]);
  const otro = await buildQualityPlan({ project: data.root, id: ID, base: data.base });
  const rechazada = otro.plan.remediation.missing_categories.find((entry) => entry.category === "integration");
  assert.deepEqual(rechazada.waiver_rejected, [{ waiver_id: registrada.waiver_id, reason: "WAIVER-CANDIDATE-MISMATCH" }]);
  assert.match(configurationRequiredError(otro.plan).message, new RegExp(`Excepcion ${registrada.waiver_id} no aplicada: WAIVER-CANDIDATE-MISMATCH`));
});

test("una excepción firmada por el propietario en 7.x no exime hasta que upgrade la convierte, y la remediación lo dice (S2)", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  await buildQualityPlan({ project: data.root, id: ID, base: data.base });
  await mkdir(waiversDirectory(data.root), { recursive: true });
  await writeFile(join(waiversDirectory(data.root), "legada.json"),
    JSON.stringify({ grant: { id: "legada", issuer: "nilo-owner-waiver", work_item_id: ID, category: "integration" }, signature: "x" }), "utf8");
  const { plan } = await buildQualityPlan({ project: data.root, id: ID, base: data.base });
  assert.deepEqual(plan.missing_required_categories, ["integration"]);
  const integration = plan.remediation.missing_categories.find((entry) => entry.category === "integration");
  assert.match(integration.waiver_rejected[0].reason, /WAIVER-LEGACY-SIGNED: .*nilo upgrade --apply la convierte/);
});
