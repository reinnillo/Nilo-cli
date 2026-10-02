import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { harnessPaths, resolveProject } from "#core/paths";
import { canonicalJson } from "#core/json";
import { claimWorkItem, listClaims } from "#work/claims";
import { getWorkItem } from "#work/work-items";
import { auditRound, recordDeveloperRound, startCodeRun } from "#execution/code-run";
import { authorizeOperation } from "#execution/execution-policy";
import { buildOwnerGrant, ownerSign } from "#execution/owner-grant";
import { buildQualityPlan } from "#quality/quality";
import { isolateCandidate } from "#quality/candidate-isolation";
import { initOwnerKey, ownerAuthority, revokeOwnerGrant, signOwnerGrant } from "#governance/owner-signature";
import { setOwnerProfile } from "#governance/owner-profile";
import { acceptFindingLimitation, createFinding } from "#governance/findings";
import { verifyAuditReceipt } from "#governance/audit";
import { closeProject, prepareClose } from "#governance/close";
import { checkCliCommand } from "#cli/cli";
import { checkedNextAction as nextAction } from "./support/next-contract.mjs";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

const CLI = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
const PASSPHRASE = "una passphrase larga de prueba";
const conPassphrase = (value = PASSPHRASE) => async () => value;
const ID = "UNIT-FIRMA";
const CHECK = "La suite del helper termina en verde";

const unidad = () => ({
  id: ID, title: "Anadir el helper de rutas",
  objective: { outcome: "El helper normaliza las rutas del proyecto", non_goals: ["Tocar el CLI"] },
  scope: { read_paths: ["src/**"], write_paths: ["src/**"], forbidden_paths: [], max_files_changed: 5 },
  contract: { inputs: ["Una ruta"], outputs: ["Una funcion normalizar"], invariants: ["Firma publica estable"], edge_cases: ["Ruta vacia"] },
  implementation_guidance: { required: ["Reutilizar scopedRelativePath"], forbidden: ["Anadir dependencias"], references: ["src/base.mjs"] },
  acceptance: { checks: [CHECK], test_command: "node --version" },
});

const aprobado = { check: CHECK, status: "PASS", expected: "la suite del helper termina con exit 0",
  observed: "node --version devolvió la versión con exit 0", evidence: "salida real del comando de aceptación: exit 0" };

function gitIn(root, args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

async function delegar(root, agentId, role) {
  const delegationId = `delegacion-${role}-${agentId}`;
  const directory = join(harnessPaths(root).runtime, "agents", "delegations");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, `${delegationId}.json`), JSON.stringify({ delegation_id: delegationId, work_item_id: ID,
    agent_id: agentId, to_role: role, status: "DISPATCHED" }), "utf8");
  return delegationId;
}

/**
 * Proyecto sin Docker, con la entrega del developer commiteada y el auditor con
 * su claim: el punto exacto en que, sin firma, la auditoría no podía ejecutarse.
 */
async function fixture(name, { risk = "medium", sinCambios = false } = {}) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-firma-"));
  const created = join(parent, name);
  await mkdir(join(created, "src"), { recursive: true });
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Firma" }));
  await writeFile(join(created, "src", "base.mjs"), "export const base = 1;\n", "utf8");
  const configPath = join(created, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.quality.validations = ["unit", "integration", "build"].map((category) => ({ id: category, category, scope: ".", command: "node --version" }));
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  process.env.NILO_HOME = join(parent, "home");
  const root = await resolveProject(created);
  await addAuthorizedWorkItem({ project: root, id: ID, goal: "Unit de código auditada sin Docker", risk, kind: "code", codeUnit: unidad(),
    assignedRole: "developer", readSet: ["src/**"], writeSet: ["src/**"], acceptance: [CHECK], tests: ["node --version"] });
  gitIn(root, ["init"]); gitIn(root, ["config", "user.email", "h@e.invalid"]); gitIn(root, ["config", "user.name", "H"]);
  gitIn(root, ["add", "."]); gitIn(root, ["commit", "-m", "baseline"]);
  // #56: el candidato ya estaba commiteado al abrir el run y la ronda sólo lo confirma.
  if (sinCambios) {
    await writeFile(join(root, "src", "feature.mjs"), "export const normalizar = (ruta) => ruta.replaceAll('\\\\', '/');\n", "utf8");
    gitIn(root, ["add", "src/feature.mjs"]); gitIn(root, ["commit", "-m", "candidato previo"]);
  }
  await startCodeRun({ project: root, workItemId: ID });
  const developer = await claimWorkItem({ project: root, id: ID, owner: "dev-1", role: "developer", ttlSeconds: 900 });
  if (!sinCambios) await writeFile(join(root, "src", "feature.mjs"), "export const normalizar = (ruta) => ruta.replaceAll('\\\\', '/');\n", "utf8");
  await recordDeveloperRound({ project: root, id: ID, agentId: "dev-1", claimId: developer.claim_id, delegationId: await delegar(root, "dev-1", "developer"),
    response: { summary: sinCambios ? "El candidato ya cumple la aceptación, sin cambios" : "Implementado normalizar en src/feature.mjs",
      files_changed: sinCambios ? [] : ["src/feature.mjs"], assumptions: [],
      direct_tests: [{ command: "node --version", exit_code: 0, stdout: process.version, stderr: "" }] } });
  if (!sinCambios) { gitIn(root, ["add", "src/feature.mjs"]); gitIn(root, ["commit", "-m", "candidato"]); }
  const auditor = await claimWorkItem({ project: root, id: ID, owner: "aud-1", role: "auditor", ttlSeconds: 900 });
  await setOwnerProfile({ project: root, scope: "user", field: "id", value: "alex", apply: true });
  return { root, parent, auditor, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

const auditar = async (data) => auditRound({ project: data.root, id: ID, agentId: "aud-1", claimId: data.auditor.claim_id,
  delegationId: await delegar(data.root, "aud-1", "auditor"), checkResults: [aprobado] });

test("la clave del propietario nace cifrada, fuera del proyecto, y su pública va al perfil de usuario", async (t) => {
  const data = await fixture("clave"); t.after(data.cleanup);
  assert.equal((await initOwnerKey({ project: data.root })).status, "preview");
  await assert.rejects(initOwnerKey({ project: data.root, apply: true, askPassphrase: conPassphrase("corta") }), /OWNER-KEY-PASSPHRASE-WEAK/);
  let turno = 0;
  await assert.rejects(initOwnerKey({ project: data.root, apply: true, askPassphrase: async () => (turno++ ? "otra passphrase distinta" : PASSPHRASE) }),
    /OWNER-KEY-PASSPHRASE-MISMATCH/);
  const creada = await initOwnerKey({ project: data.root, apply: true, askPassphrase: conPassphrase() });
  assert.equal(creada.status, "created");
  assert.match(await readFile(creada.private_key, "utf8"), /BEGIN ENCRYPTED PRIVATE KEY/);
  assert.ok(creada.private_key.startsWith(join(data.parent, "home")), "la privada vive en NILO_HOME, no en el proyecto");
  assert.match((await ownerAuthority(data.root)).publicKey, /BEGIN PUBLIC KEY/);
  await assert.rejects(initOwnerKey({ project: data.root, apply: true, askPassphrase: conPassphrase() }), /OWNER-KEY-EXISTS/);
  // El proyecto no puede declarar la clave del propietario.
  await assert.rejects(setOwnerProfile({ project: data.root, scope: "project", field: "signing_public_key", value: "x", apply: true }),
    /OWNER-SET-FIELD-RESERVED|OWNER-PROFILE-FIELD-UNKNOWN/);
});

test("la passphrase no existe como opción: ni argumento ni stdin redirigido", async (t) => {
  const data = await fixture("tty"); t.after(data.cleanup);
  assert.equal(checkCliCommand(`nilo owner:sign --id ${ID} --passphrase secreta`).ok, false);
  assert.equal(checkCliCommand("nilo owner:key:init --apply --passphrase secreta").ok, false);
  const redirigido = spawnSync(process.execPath, [CLI, "owner:key:init", "--apply", "--project", data.root],
    { input: `${PASSPHRASE}\n${PASSPHRASE}\n`, encoding: "utf8", env: { ...process.env, NILO_HOME: join(data.parent, "home") } });
  assert.notEqual(redirigido.status, 0);
  assert.match(redirigido.stderr, /OWNER-PASSPHRASE-TTY-REQUIRED/);
  // Sin clave, firmar dice cómo crearla.
  await assert.rejects(ownerSign({ project: data.root, id: ID, askPassphrase: conPassphrase() }), /OWNER-KEY-REQUIRED: .*nilo owner:key:init --apply/);
});

test("sin Docker y con la firma del propietario, la unit llega a DONE con el recibo local-explicit-unisolated y UNVERIFIED", async (t) => {
  const data = await fixture("firma-hasta-done"); t.after(data.cleanup);
  // Sin clave ni firma, la decisión del propietario va antes que cualquier aprobación.
  assert.equal((await nextAction({ project: data.root })).next.command, "nilo owner:key:init --apply");
  await initOwnerKey({ project: data.root, apply: true, askPassphrase: conPassphrase() });
  const pedir = (await nextAction({ project: data.root })).next;
  assert.equal(pedir.command, `nilo owner:sign --id ${ID}`);
  assert.equal(pedir.terminal, `! nilo owner:sign --id ${ID}`);
  assert.equal(pedir.owner_decision, true);

  const firmado = await ownerSign({ project: data.root, id: ID, askPassphrase: conPassphrase() });
  assert.equal(firmado.validations_covered, true, "con el candidato commiteado la firma cubre también sus validaciones");
  assert.equal(firmado.enforcement.status, "UNVERIFIED");
  assert.equal(firmado.runner_note, undefined, "sin Docker habilitado no hay runner que siga mandando");
  assert.match((await nextAction({ project: data.root })).next.command, new RegExp(`^nilo code:run:audit --id ${ID} `));

  const auditado = await auditar(data);
  const auditoria = auditado.rounds.at(-1).audit;
  assert.equal(auditoria.commands[0].authorization_mode, "local-explicit-unisolated");
  assert.equal(auditoria.commands[0].enforcement.network_enforced, false);
  assert.equal(auditoria.commands[0].enforcement.status, "UNVERIFIED");
  assert.equal(auditoria.certification.status, "CERTIFIED", JSON.stringify(auditoria.certification));

  const recibo = await verifyAuditReceipt(data.root, auditoria.certification.receipt, { id: ID });
  assert.equal(recibo.ok, true, recibo.errors.join("; "));
  assert.deepEqual(recibo.receipt.body.execution_isolation, { isolation_verified: false, authorization_modes: ["local-explicit-unisolated"] });

  const orquestador = await claimWorkItem({ project: data.root, id: ID, owner: "owner", role: "orchestrator", ttlSeconds: 900 });
  const preparado = await prepareClose({ project: data.root, id: ID, claimId: orquestador.claim_id, owner: "owner", auditReceipt: auditoria.certification.receipt });
  assert.equal(preparado.proposal.body.execution_isolation.isolation_verified, false, "el cierre refleja que no hubo aislamiento");
  const cerrado = await closeProject({ project: data.root, proposal: preparado.path.slice(data.root.length + 1).replaceAll("\\", "/"), apply: true });
  assert.equal(cerrado.applied, true, cerrado.errors.join("\n"));
  assert.equal((await getWorkItem(data.root, ID)).item.status, "DONE");
});

test("tras una ronda sin cambios, owner:sign cubre el Quality Plan persistido del candidato actual (#56)", async (t) => {
  const data = await fixture("ronda-sin-cambios", { sinCambios: true }); t.after(data.cleanup);
  await initOwnerKey({ project: data.root, apply: true, askPassphrase: conPassphrase() });
  // El run registra HEAD como base: no hay diff que medir. La base real la da quien la conoce.
  const plan = await buildQualityPlan({ project: data.root, id: ID, base: gitIn(data.root, ["rev-parse", "HEAD~1"]) });
  assert.equal(plan.plan.status, "READY");
  const bytes = await readFile(plan.path, "utf8");
  const firmado = await ownerSign({ project: data.root, id: ID, withoutRunner: true, askPassphrase: conPassphrase() });
  assert.equal(firmado.validations_covered, true, JSON.stringify(firmado));
  assert.equal(firmado.quality_plan_status, "READY");
  assert.ok(firmado.covers.some((entry) => entry.kind === "validation"));
  assert.equal(await readFile(plan.path, "utf8"), bytes, "la firma no reescribe el plan que ejecutará quality:run");

  // Un plan de otro candidato no vale: se reconstruye con la base del run.
  await writeFile(join(data.root, "src", "feature.mjs"), "export const normalizar = (ruta) => ruta;\n", "utf8");
  gitIn(data.root, ["add", "src/feature.mjs"]); gitIn(data.root, ["commit", "-m", "otro candidato"]);
  const refirmado = await ownerSign({ project: data.root, id: ID, withoutRunner: true, askPassphrase: conPassphrase() });
  assert.equal(refirmado.validations_covered, true, JSON.stringify(refirmado));
  assert.equal(JSON.parse(await readFile(plan.path, "utf8")).head.commit_sha, gitIn(data.root, ["rev-parse", "HEAD"]));
});

test("con commits ajenos encima del candidato, owner:sign no los mide y remite a candidate:isolate (#56)", async (t) => {
  const data = await fixture("candidato-desplazado", { sinCambios: true }); t.after(data.cleanup);
  await initOwnerKey({ project: data.root, apply: true, askPassphrase: conPassphrase() });
  const plan = await buildQualityPlan({ project: data.root, id: ID, base: gitIn(data.root, ["rev-parse", "HEAD~1"]) });
  assert.equal(plan.plan.status, "READY");
  const candidato = plan.plan.head.commit_sha;
  const bytes = await readFile(plan.path, "utf8");
  // Una unit hermana mergea encima, fuera del write_set (src/**).
  await mkdir(join(data.root, "docs"), { recursive: true });
  await writeFile(join(data.root, "docs", "hermana.md"), "# Otra unit\n", "utf8");
  gitIn(data.root, ["add", "docs/hermana.md"]); gitIn(data.root, ["commit", "-m", "unit hermana"]);

  const firmado = await ownerSign({ project: data.root, id: ID, withoutRunner: true, askPassphrase: conPassphrase() });
  assert.equal(firmado.validations_covered, false);
  assert.equal(firmado.quality_plan_status, "CANDIDATE-NOT-HEAD");
  assert.equal(firmado.candidate_head, candidato);
  assert.ok(firmado.note.includes(`nilo candidate:isolate --head ${candidato} --apply`), firmado.note);
  assert.ok(firmado.note.includes(`nilo quality:plan --project RUTA --id ${ID} --base ${plan.plan.base_sha}`), firmado.note);
  assert.equal(await readFile(plan.path, "utf8"), bytes, "no reconstruye el plan sobre los commits de la hermana");

  const aislado = await isolateCandidate({ project: data.root, head: candidato, apply: true });
  await buildQualityPlan({ project: aislado.path, id: ID, base: plan.plan.base_sha });
  const enAislado = await ownerSign({ project: aislado.path, id: ID, withoutRunner: true, askPassphrase: conPassphrase() });
  assert.equal(enAislado.validations_covered, true, JSON.stringify(enAislado));
  assert.equal(enAislado.quality_plan_status, "READY");
});

test("si la firma no cubre las validaciones, dice por qué y cómo cubrirlas (#56)", async (t) => {
  const data = await fixture("firma-sin-plan", { sinCambios: true }); t.after(data.cleanup);
  await initOwnerKey({ project: data.root, apply: true, askPassphrase: conPassphrase() });
  const firmado = await ownerSign({ project: data.root, id: ID, withoutRunner: true, askPassphrase: conPassphrase() });
  assert.equal(firmado.validations_covered, false);
  assert.equal(firmado.quality_plan_status, "PLAN-FAILED");
  assert.match(firmado.quality_plan_error, /No hay diff/);
  assert.ok(firmado.note.includes(`nilo quality:plan --id ${ID} --base SHA`), firmado.note);
  assert.doesNotMatch(firmado.note, /commitea/, "el candidato está commiteado: ese remedio no aplica");

  const sucio = await fixture("firma-sin-commit"); t.after(sucio.cleanup);
  await initOwnerKey({ project: sucio.root, apply: true, askPassphrase: conPassphrase() });
  await writeFile(join(sucio.root, "src", "feature.mjs"), "export const normalizar = (ruta) => ruta;\n", "utf8");
  const parcial = await ownerSign({ project: sucio.root, id: ID, withoutRunner: true, askPassphrase: conPassphrase() });
  assert.equal(parcial.quality_plan_status, "CANDIDATE-UNCOMMITTED");
  assert.match(parcial.note, /commitea el candidato/);
});

async function grantFirmado(data) {
  await initOwnerKey({ project: data.root, apply: true, askPassphrase: conPassphrase() });
  const firmado = await ownerSign({ project: data.root, id: ID, askPassphrase: conPassphrase() });
  const envelope = JSON.parse(await readFile(join(data.root, firmado.path), "utf8"));
  const { grant } = await buildOwnerGrant({ project: data.root, id: ID });
  const operation = (await import("#execution/execution")).operationFromCommand;
  const acceptance = await operation(data.root, "acceptance", "node --version", { cwd: ".", network_policy: "deny" });
  const autorizar = async (sobre, authority) => authorizeOperation({ root: data.root, workItemId: ID, claimId: data.auditor.claim_id, owner: "aud-1",
    operation: acceptance, runner: null, envelope: sobre, authority: authority ?? await ownerAuthority(data.root), candidate: {} });
  return { firmado, envelope, grant, autorizar };
}

test("un grant de otro candidato, vencido, revocado o firmado con otra clave se rechaza", async (t) => {
  const data = await fixture("rechazos"); t.after(data.cleanup);
  const { envelope, grant, autorizar } = await grantFirmado(data);
  assert.equal((await autorizar(envelope)).mode, "local-explicit-unisolated");
  assert.equal((await autorizar(envelope)).human_authenticated, true, "la firma con passphrase es la única autenticación humana");

  // Vencido: la firma es válida, pero ya no está vigente.
  const vencido = await signOwnerGrant({ project: data.root, askPassphrase: conPassphrase(),
    grant: { ...grant, id: "vencido", not_before: new Date(Date.now() - 7_200_000).toISOString(), expires_at: new Date(Date.now() - 3_600_000).toISOString() } });
  await assert.rejects(autorizar(vencido), /GRANT-EXPIRED-OR-NOT-YET-VALID/);

  // Otra clave —la que un proyecto podría declarar— no es la del propietario.
  const { privateKey } = generateKeyPairSync("ed25519");
  const ajena = { grant, signature: sign(null, Buffer.from(canonicalJson(grant)), privateKey).toString("base64") };
  await assert.rejects(autorizar(ajena), /GRANT-SIGNATURE-INVALID/);

  // Revocado por el propietario antes de vencer.
  await revokeOwnerGrant({ grantId: envelope.grant.id, apply: true });
  await assert.rejects(autorizar(envelope), /GRANT-REVOKED/);
});

test("una firma sobre otro candidato no autoriza, y next pide volver a firmar", async (t) => {
  const data = await fixture("otro-candidato"); t.after(data.cleanup);
  const { envelope, autorizar } = await grantFirmado(data);
  await writeFile(join(data.root, "src", "feature.mjs"), "export const normalizar = () => 'otro candidato';\n", "utf8");
  await assert.rejects(autorizar(envelope), /GRANT-CANDIDATE-MISMATCH: .*src\/feature\.mjs/);
  const paso = (await nextAction({ project: data.root })).next;
  assert.equal(paso.command, `nilo owner:sign --id ${ID}`);
  assert.match(paso.why, /GRANT-CANDIDATE-MISMATCH/);
  await assert.rejects(auditar(data), /CODE-AUDIT-EXECUTION-APPROVAL-REQUIRED: .*owner:sign/);
});

test("sin aislamiento, una unit high sólo cierra con la limitación aceptada antes de auditar", async (t) => {
  const data = await fixture("riesgo-alto", { risk: "high" }); t.after(data.cleanup);
  await initOwnerKey({ project: data.root, apply: true, askPassphrase: conPassphrase() });
  const firmado = await ownerSign({ project: data.root, id: ID, askPassphrase: conPassphrase() });
  assert.equal(firmado.requires_accepted_limitation.finding_id, "ISOLATION-UNVERIFIED");

  const sinAceptar = await fixture("riesgo-alto-sin-aceptar", { risk: "high" }); t.after(sinAceptar.cleanup);
  await initOwnerKey({ project: sinAceptar.root, apply: true, askPassphrase: conPassphrase() });
  await ownerSign({ project: sinAceptar.root, id: ID, askPassphrase: conPassphrase() });
  const certificado = (await auditar(sinAceptar)).rounds.at(-1).audit.certification;
  assert.equal(certificado.status, "CERTIFIED");
  const orquestador = await claimWorkItem({ project: sinAceptar.root, id: ID, owner: "owner", role: "orchestrator", ttlSeconds: 900 });
  await assert.rejects(prepareClose({ project: sinAceptar.root, id: ID, claimId: orquestador.claim_id, owner: "owner", auditReceipt: certificado.receipt }),
    /CLOSE-ISOLATION-LIMITATION-REQUIRED/);

  // Aceptada antes de la auditoría, queda dentro del recibo y el cierre pasa.
  process.env.NILO_HOME = join(data.parent, "home");
  await createFinding({ project: data.root, id: ID, findingId: "ISOLATION-UNVERIFIED", classification: "DIRECT-CANDIDATE",
    summary: "La certificación corre sin aislamiento de red ni de credenciales", causality: "No hay Docker en esta máquina; el propietario firmó el carril local",
    paths: ["src/feature.mjs"], evidence: ["src/feature.mjs"] });
  await acceptFindingLimitation({ project: data.root, id: ID, findingId: "ISOLATION-UNVERIFIED", approvedBy: "alex",
    reason: "Acepto certificar este candidato sin aislamiento: no hay Docker disponible", evidence: ["src/feature.mjs"], apply: true });
  const aceptado = (await auditar(data)).rounds.at(-1).audit.certification;
  assert.equal(aceptado.status, "CERTIFIED", JSON.stringify(aceptado));
  const cierre = await claimWorkItem({ project: data.root, id: ID, owner: "owner", role: "orchestrator", ttlSeconds: 900 });
  const preparado = await prepareClose({ project: data.root, id: ID, claimId: cierre.claim_id, owner: "owner", auditReceipt: aceptado.receipt });
  assert.equal(preparado.proposal.body.execution_isolation.isolation_verified, false);
  assert.equal((await listClaims(data.root)).find((claim) => claim.work_item_id === ID)?.role, "orchestrator");
  assert.ok((await readdir(join(data.root, ".Nilo", "runtime", "grants"))).length >= 1);
});

// #42: con Docker habilitado el carril aislado se concedía antes de mirar la
// firma, así que ésta era inalcanzable aunque el runner fallara por una causa
// ajena a la seguridad. Saltarse el runner es una decisión que se firma.
test("con Docker habilitado, sólo una firma --without-runner saca a este candidato del runner (#42)", async (t) => {
  const data = await fixture("firma-sin-runner"); t.after(data.cleanup);
  const configPath = join(data.root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.execution.runners.docker.enabled = true;
  config.execution.runners.docker.image = `harness-test@sha256:${"c".repeat(64)}`;
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  const { selectExecutionRunner } = await import("#execution/execution");
  const elegido = async () => (await selectExecutionRunner(data.root, { workItemId: ID, owner: "aud-1" }))?.name ?? "local";
  assert.equal(await elegido(), "docker");

  await initOwnerKey({ project: data.root, apply: true, askPassphrase: conPassphrase() });
  const normal = await ownerSign({ project: data.root, id: ID, askPassphrase: conPassphrase() });
  assert.equal(await elegido(), "docker", "una firma sin --without-runner no desplaza al runner aislado");
  // #50: quien firmó así creyó que la auditoría ya saldría del runner; la salida lo dice.
  assert.match(normal.runner_note, /runner aislado/);
  assert.match(normal.runner_note, new RegExp(`owner:sign --id ${ID} --without-runner`));

  // Un agente no puede añadir el campo a una firma existente: deja de verificar y no cuenta.
  const path = join(data.root, normal.path);
  const envelope = JSON.parse(await readFile(path, "utf8"));
  await writeFile(path, JSON.stringify({ ...envelope, grant: { ...envelope.grant, runner: "local" } }), "utf8");
  assert.equal(await elegido(), "docker");

  const local = await ownerSign({ project: data.root, id: ID, withoutRunner: true, askPassphrase: conPassphrase() });
  assert.match(local.runner, /^local/);
  assert.equal(local.runner_note, undefined);
  assert.equal(await elegido(), "local");
  // Un runner explícito sigue mandando.
  assert.equal((await selectExecutionRunner(data.root, { workItemId: ID, owner: "aud-1", runnerName: "docker" })).name, "docker");

  const auditado = await auditar(data);
  const comando = auditado.rounds.at(-1).audit.commands[0];
  assert.equal(comando.authorization_mode, "local-explicit-unisolated");
  assert.equal(comando.enforcement.status, "UNVERIFIED");
  assert.equal(auditado.state, "COMPLETED");

  // Con otro candidato, la firma ya no aplica y vuelve el runner aislado.
  await writeFile(join(data.root, "src", "otro.mjs"), "export const otro = 1;\n", "utf8");
  gitIn(data.root, ["add", "src/otro.mjs"]); gitIn(data.root, ["commit", "-m", "otro candidato"]);
  assert.equal(await elegido(), "docker");
});
