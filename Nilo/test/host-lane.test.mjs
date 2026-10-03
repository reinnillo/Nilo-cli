import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { harnessPaths, resolveProject } from "#core/paths";
import { canonicalJson } from "#core/json";
import { claimWorkItem } from "#work/claims";
import { getWorkItem } from "#work/work-items";
import { auditRound, recordDeveloperRound, startCodeRun } from "#execution/code-run";
import { authorizeOperation } from "#execution/execution-policy";
import { operationFromCommand, selectExecutionRunner } from "#execution/execution";
import { reviewCodeUnit } from "#execution/code-unit";
import { verifyAuditReceipt } from "#governance/audit";
import { closeProject, prepareClose } from "#governance/close";
import { checkedNextAction as nextAction } from "./support/next-contract.mjs";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

/**
 * El carril de host (S1, 8.0.0): fuera del runner aislado, una unit sólo se
 * certifica si su contrato lo declara (`code_unit.acceptance.runner: host` con
 * `host_reason`), decidido por el planner. Hasta 7.1.2 esa salida era la firma
 * del propietario con su passphrase (`owner:sign`), que lo ataba a la terminal.
 */

const CLI = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
const ID = "UNIT-HOST";
const CHECK = "La suite del helper termina en verde";
const MOTIVO = "La aceptación levanta contenedores con Docker real y el runner aislado no da acceso al daemon";

const unidad = (host) => ({
  id: ID, title: "Anadir el helper de rutas",
  objective: { outcome: "El helper normaliza las rutas del proyecto", non_goals: ["Tocar el CLI"] },
  scope: { read_paths: ["src/**"], write_paths: ["src/**"], forbidden_paths: [], max_files_changed: 5 },
  contract: { inputs: ["Una ruta"], outputs: ["Una funcion normalizar"], invariants: ["Firma publica estable"], edge_cases: ["Ruta vacia"] },
  implementation_guidance: { required: ["Reutilizar scopedRelativePath"], forbidden: ["Anadir dependencias"], references: ["src/base.mjs"] },
  acceptance: { checks: [CHECK], test_command: "node --version", ...(host ? { runner: "host", host_reason: MOTIVO } : {}) },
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

/** Proyecto sin Docker, con la entrega del developer commiteada y el auditor con su claim. */
async function fixture(name, { risk = "medium", host = false } = {}) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-host-"));
  const created = join(parent, name);
  await mkdir(join(created, "src"), { recursive: true });
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Host" }));
  await writeFile(join(created, "src", "base.mjs"), "export const base = 1;\n", "utf8");
  const configPath = join(created, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.quality.validations = ["unit", "integration", "build"].map((category) => ({ id: category, category, scope: ".", command: "node --version" }));
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  process.env.NILO_HOME = join(parent, "home");
  const root = await resolveProject(created);
  await addAuthorizedWorkItem({ project: root, id: ID, goal: "Unit de código auditada sin Docker", risk, kind: "code", codeUnit: unidad(host),
    assignedRole: "developer", readSet: ["src/**"], writeSet: ["src/**"], acceptance: [CHECK], tests: ["node --version"] });
  gitIn(root, ["init"]); gitIn(root, ["config", "user.email", "h@e.invalid"]); gitIn(root, ["config", "user.name", "H"]);
  gitIn(root, ["add", "."]); gitIn(root, ["commit", "-m", "baseline"]);
  await startCodeRun({ project: root, workItemId: ID });
  const developer = await claimWorkItem({ project: root, id: ID, owner: "dev-1", role: "developer", ttlSeconds: 900 });
  await writeFile(join(root, "src", "feature.mjs"), "export const normalizar = (ruta) => ruta.replaceAll('\\\\', '/');\n", "utf8");
  await recordDeveloperRound({ project: root, id: ID, agentId: "dev-1", claimId: developer.claim_id, delegationId: await delegar(root, "dev-1", "developer"),
    response: { summary: "Implementado normalizar en src/feature.mjs", files_changed: ["src/feature.mjs"], assumptions: [],
      direct_tests: [{ command: "node --version", exit_code: 0, stdout: process.version, stderr: "" }] } });
  gitIn(root, ["add", "src/feature.mjs"]); gitIn(root, ["commit", "-m", "candidato"]);
  const auditor = await claimWorkItem({ project: root, id: ID, owner: "aud-1", role: "auditor", ttlSeconds: 900 });
  return { root, parent, auditor, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

const auditar = async (data) => auditRound({ project: data.root, id: ID, agentId: "aud-1", claimId: data.auditor.claim_id,
  delegationId: await delegar(data.root, "aud-1", "auditor"), checkResults: [aprobado] });

test("el contrato admite el carril de host sólo con su motivo, y sin declararlo la unit no cambia", () => {
  assert.equal(reviewCodeUnit(unidad(false)).ok, true);
  assert.equal(Object.hasOwn(reviewCodeUnit(unidad(false)).unit.acceptance, "runner"), false, "una unit sin carril conserva sus bytes");
  const host = reviewCodeUnit(unidad(true));
  assert.equal(host.ok, true, host.errors?.join("; "));
  assert.deepEqual([host.unit.acceptance.runner, host.unit.acceptance.host_reason], ["host", MOTIVO]);
  const conUnidad = (acceptance) => reviewCodeUnit({ ...unidad(false), acceptance: { ...unidad(false).acceptance, ...acceptance } });
  assert.match(conUnidad({ runner: "host" }).errors.join("; "), /acceptance\.host_reason debe ser texto de al menos 20/);
  assert.match(conUnidad({ runner: "host", host_reason: "corto" }).errors.join("; "), /host_reason debe ser texto de al menos 20/);
  assert.match(conUnidad({ runner: "contenedor" }).errors.join("; "), /acceptance\.runner debe ser isolated o host/);
  assert.match(conUnidad({ host_reason: MOTIVO }).errors.join("; "), /host_reason sólo acompaña a acceptance\.runner: host/);
  assert.equal(conUnidad({ runner: "isolated" }).ok, true);
});

test("sin runner ni carril declarado, la auditoría no corre y la salida es aprovisionar, no una firma", async (t) => {
  const data = await fixture("sin-carril"); t.after(data.cleanup);
  const payload = await nextAction({ project: data.root });
  assert.equal(payload.next.command, "nilo tools:ensure runner --apply");
  assert.ok(payload.blockers.some((entry) => entry.code === "RUNNER-PROVISION-REQUIRED"));
  await assert.rejects(auditar(data), (error) => {
    assert.match(error.message, /RUNNER-PROVISION-REQUIRED: no hay runner de aislamiento configurado/);
    assert.match(error.message, /nilo tools:ensure runner --apply/);
    assert.match(error.message, /el planner lo declara en el contrato de UNIT-HOST: code_unit\.acceptance\.runner: host con host_reason/);
    assert.doesNotMatch(error.message, /owner:sign|passphrase/);
    return true;
  });
});

test("con el carril de host declarado, la unit llega a DONE con el recibo unit-local-host no verificado, aunque sea high", async (t) => {
  const data = await fixture("con-carril", { risk: "high", host: true }); t.after(data.cleanup);
  const payload = await nextAction({ project: data.root });
  assert.match(payload.next.command, new RegExp(`^nilo code:run:audit --id ${ID} `));
  assert.match(payload.next.why, /el planner declaró que la aceptación corre en el host .*Docker real/);
  assert.equal(payload.next.owner_decision, undefined, "nadie tiene que firmar nada");
  assert.equal(payload.blockers.some((entry) => entry.code === "RUNNER-PROVISION-REQUIRED"), false, "la unit no necesita el runner");

  const auditado = await auditar(data);
  const auditoria = auditado.rounds.at(-1).audit;
  assert.equal(auditoria.commands[0].authorization_mode, "unit-local-host");
  assert.equal(auditoria.commands[0].enforcement.network_enforced, false);
  assert.equal(auditoria.commands[0].enforcement.status, "UNVERIFIED");
  assert.equal(auditoria.certification.status, "CERTIFIED", JSON.stringify(auditoria.certification));

  const recibo = await verifyAuditReceipt(data.root, auditoria.certification.receipt, { id: ID });
  assert.equal(recibo.ok, true, recibo.errors.join("; "));
  assert.deepEqual(recibo.receipt.body.execution_isolation, { isolation_verified: false, authorization_modes: ["unit-local-host"] });

  // Una unit high certificada en el host cierra sin limitación aceptada: la decisión ya está en su contrato.
  const orquestador = await claimWorkItem({ project: data.root, id: ID, owner: "owner", role: "orchestrator", ttlSeconds: 900 });
  const preparado = await prepareClose({ project: data.root, id: ID, claimId: orquestador.claim_id, owner: "owner", auditReceipt: auditoria.certification.receipt });
  assert.equal(preparado.proposal.body.execution_isolation.isolation_verified, false, "el cierre refleja que no hubo aislamiento");
  const cerrado = await closeProject({ project: data.root, proposal: preparado.path.slice(data.root.length + 1).replaceAll("\\", "/"), apply: true });
  assert.equal(cerrado.applied, true, cerrado.errors.join("\n"));
  assert.equal((await getWorkItem(data.root, ID)).item.status, "DONE");
});

test("el carril de host sólo admite red contenida y sin entorno heredado", async (t) => {
  const data = await fixture("red", { host: true }); t.after(data.cleanup);
  const autorizar = async (options) => authorizeOperation({ root: data.root, workItemId: ID, claimId: data.auditor.claim_id, owner: "aud-1",
    operation: await operationFromCommand(data.root, "acceptance", "node --version", { cwd: ".", ...options }), runner: null, candidate: {} });
  assert.deepEqual((await autorizar({ network_policy: "deny" })).host_reason, MOTIVO);
  assert.equal((await autorizar({ network_policy: "loopback" })).mode, "unit-local-host");
  await assert.rejects(autorizar({ network_policy: "unrestricted" }), /RUNNER-PROVISION-REQUIRED/);
});

test("un grant firmado por el propietario en disco no autoriza nada", async (t) => {
  const data = await fixture("grant-legado"); t.after(data.cleanup);
  // Como lo dejaba owner:sign en 7.x: un sobre válido, firmado con la clave del propietario.
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const operation = await operationFromCommand(data.root, "acceptance", "node --version", { cwd: ".", network_policy: "deny" });
  const grant = { id: "legado", issuer: "nilo-owner-signature", authentication: "passphrase", project: data.root, work_item_id: ID,
    owner: "aud-1", execution_class: "local", allow_unisolated_local: true, operation_hashes: [],
    not_before: new Date(Date.now() - 5_000).toISOString(), expires_at: new Date(Date.now() + 3_600_000).toISOString() };
  const envelope = { grant, signature: sign(null, Buffer.from(canonicalJson(grant)), privateKey).toString("base64") };
  const directory = join(harnessPaths(data.root).runtime, "grants");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "legado.json"), JSON.stringify(envelope), "utf8");
  await assert.rejects(authorizeOperation({ root: data.root, workItemId: ID, claimId: data.auditor.claim_id, owner: "aud-1", operation,
    runner: null, envelope, authority: { publicKey }, candidate: {} }), /RUNNER-PROVISION-REQUIRED/);
  await assert.rejects(auditar(data), /RUNNER-PROVISION-REQUIRED/);
});

test("con Docker habilitado, el carril de host saca a la unit del runner; un runner pedido explícitamente sigue mandando (#42)", async (t) => {
  for (const host of [false, true]) {
    const data = await fixture(host ? "docker-host" : "docker", { host }); t.after(data.cleanup);
    const configPath = join(data.root, ".Nilo", "config.json");
    const config = JSON.parse(await readFile(configPath, "utf8"));
    config.execution.runners.docker.enabled = true;
    config.execution.runners.docker.image = `harness-test@sha256:${"c".repeat(64)}`;
    await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
    const elegido = (await selectExecutionRunner(data.root, { workItemId: ID }))?.name ?? "host";
    assert.equal(elegido, host ? "host" : "docker");
    assert.equal((await selectExecutionRunner(data.root, { workItemId: ID, runnerName: "docker" })).name, "docker");
  }
});

test("los comandos de firma del propietario se retiraron y dicen la vía nueva", () => {
  for (const args of [["owner:sign", "--id", ID], ["owner:key:init", "--apply"], ["owner:revoke", "--grant-id", "x", "--apply"],
    ["code:run:audit", "--id", ID, "--without-runner"]]) {
    const result = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /se retiró en 8\.0\.0/, args.join(" "));
  }
  assert.match(spawnSync(process.execPath, [CLI, "owner:sign", "--id", ID], { encoding: "utf8" }).stderr, /code_unit\.acceptance\.runner host con host_reason/);
});
