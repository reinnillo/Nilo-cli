import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { harnessPaths, resolveProject } from "#core/paths";
import { claimBlock, claimWorkItem } from "#work/claims";
import { blockOf } from "#work/blocks";
import { acceptBlock, auditBlock } from "#execution/block-audit";
import { getWorkItem } from "#work/work-items";
import { readCodeRun, recordDeveloperRound, startCodeRun } from "#execution/code-run";
import { authorizeOperation } from "#execution/execution-policy";
import { operationFromCommand } from "#execution/execution";
import { reviewCodeUnit } from "#execution/code-unit";
import { checkedNextAction as nextAction } from "./support/next-contract.mjs";
import { addAuthorizedWorkItem, planningSession } from "./support/planning.mjs";

/**
 * Dónde corren las pruebas (H1, 9.0.0): en el host, sin Docker ni imagen. Desde
 * 13.0.0 es el único carril. Hasta 8.x, sin runner ni excepción de host declarada
 * en la unit no había carril, y `next` mandaba a aprovisionar.
 */

const CLI = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
const ID = "UNIT-HOST";
const CHECK = "La suite del helper termina en verde";

const unidad = (host) => ({
  id: ID, title: "Anadir el helper de rutas",
  objective: { outcome: "El helper normaliza las rutas del proyecto", non_goals: ["Tocar el CLI"] },
  scope: { read_paths: ["src/**"], write_paths: ["src/**"], forbidden_paths: [], max_files_changed: 5 },
  contract: { inputs: ["Una ruta"], outputs: ["Una funcion normalizar"], invariants: ["Firma publica estable"], edge_cases: ["Ruta vacia"] },
  implementation_guidance: { required: ["Reutilizar scopedRelativePath"], forbidden: ["Anadir dependencias"], references: ["src/base.mjs"] },
  acceptance: { checks: [CHECK], test_command: "node --version", ...(host ? { runner: "host" } : {}) },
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
 * Proyecto sin Docker, con la entrega del developer commiteada. Con riesgo alto
 * el auditor ya tomó el bloque; por debajo lo cierra la sesión con su
 * aceptación (A1, 20.0.0), que lo toma al cerrarlo.
 */
async function fixture(name, { risk = "medium", host = false, isolation } = {}) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-host-"));
  const created = join(parent, name);
  await mkdir(join(created, "src"), { recursive: true });
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Host" }));
  await writeFile(join(created, "src", "base.mjs"), "export const base = 1;\n", "utf8");
  const configPath = join(created, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.quality.validations = ["unit", "integration", "build"].map((category) => ({ id: category, category, scope: ".", command: "node --version" }));
  if (isolation) config.execution.isolation = isolation;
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
  // El auditor de código toma el bloque de la unit (U1, 9.0.0).
  const block = (await blockOf(root, ID)).ref;
  const byAuditor = ["high", "critical"].includes(risk);
  const auditor = byAuditor ? await claimBlock({ project: root, block, owner: "aud-1", role: "auditor", ttlSeconds: 900 }) : null;
  return { root, parent, auditor, block, byAuditor, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

/** El juicio del bloque: el auditor con riesgo alto; si no, la aceptación con la sesión. */
const auditar = async (data) => {
  if (data.byAuditor) {
    await auditBlock({ project: data.root, block: data.block, agentId: "aud-1", claimId: data.auditor.claim_id,
      delegationId: await delegar(data.root, "aud-1", "auditor"), checkResults: [{ unit: ID, ...aprobado }] });
  } else {
    await acceptBlock({ project: data.root, block: data.block, sessionId: await planningSession(data.root) });
  }
  return readCodeRun(data.root, ID);
};

test("el contrato admite runner: host sin motivo, y ni host_reason ni runner: isolated", () => {
  assert.equal(reviewCodeUnit(unidad(false)).ok, true);
  assert.equal(Object.hasOwn(reviewCodeUnit(unidad(false)).unit.acceptance, "runner"), false, "una unit sin carril conserva sus bytes");
  const host = reviewCodeUnit(unidad(true));
  assert.equal(host.ok, true, host.errors?.join("; "));
  assert.deepEqual(host.unit.acceptance, { checks: [CHECK], test_command: "node --version", runner: "host" });
  const conUnidad = (acceptance) => reviewCodeUnit({ ...unidad(false), acceptance: { ...unidad(false).acceptance, ...acceptance } });
  assert.match(conUnidad({ runner: "isolated" }).errors.join("; "), /acceptance\.runner sólo admite host/);
  assert.match(conUnidad({ runner: "contenedor" }).errors.join("; "), /acceptance\.runner sólo admite host/);
  assert.equal(conUnidad({ runner: "host", host_reason: "La prueba usa Docker real del host" }).ok, false, "host_reason ya no es del contrato");
});

// La invariante: sin Docker y sin declarar nada, toda unit auditada corre en el
// host y llega a DONE, sea cual sea su riesgo, y next nunca manda a aprovisionar.
for (const risk of ["low", "medium", "high", "critical"]) {
  test(`sin Docker ni declaración, una unit ${risk} se audita en el host y llega a DONE`, async (t) => {
    const data = await fixture(`host-${risk}`, { risk }); t.after(data.cleanup);
    const payload = await nextAction({ project: data.root });
    assert.match(payload.next.command, new RegExp(`^nilo code:block:${data.byAuditor ? "audit" : "accept"} --block ${data.block} `));
    assert.match(payload.next.why, /la aceptación corre en el host/);
    assert.equal(payload.blockers.some((entry) => /RUNNER|ISOLATION|MOUNT/.test(entry.code ?? "")), false);
    assert.doesNotMatch(JSON.stringify(payload), /tools:ensure|quality:runner:configure/);

    const auditado = await auditar(data);
    const auditoria = auditado.rounds.at(-1).audit;
    assert.equal(auditoria.commands[0].authorization_mode, "unit-local-host");
    assert.equal(auditoria.commands[0].enforcement.network_enforced, false);
    assert.equal(auditoria.commands[0].enforcement.status, "UNVERIFIED");
    assert.equal(auditado.state, "COMPLETED");
    assert.equal((await getWorkItem(data.root, ID)).item.status, "DONE");
  });
}

test("en el host la operación corre contenida: deny y loopback sí, red abierta no", async (t) => {
  const data = await fixture("red", { risk: "high" }); t.after(data.cleanup);
  const autorizar = async (options) => authorizeOperation({ root: data.root, workItemId: ID, claimId: data.auditor.claim_id, owner: "aud-1",
    operation: await operationFromCommand(data.root, "acceptance", "node --version", { cwd: ".", ...options }) });
  assert.equal((await autorizar({ network_policy: "deny" })).mode, "unit-local-host");
  assert.equal((await autorizar({ network_policy: "loopback" })).mode, "unit-local-host");
  await assert.rejects(autorizar({ network_policy: "unrestricted" }), /LOCAL-OPERATION-NOT-CONTAINED/);
});

// 13.0.0 (R9): el carril host es el único. Un proyecto que traía isolation: docker o una unit con runner: host
// corren igual en el host: el config y el contrato se leen y no cambian el carril.
for (const [nombre, opciones] of [["isolation: docker", { isolation: "docker" }], ["runner: host", { host: true }]]) {
  test(`con ${nombre} de antes de 13.0.0, la unit se audita en el host y llega a DONE`, async (t) => {
    const data = await fixture(`legado-${opciones.host ? "host" : "docker"}`, opciones); t.after(data.cleanup);
    const payload = await nextAction({ project: data.root });
    assert.match(payload.next.why, /la aceptación corre en el host/);
    assert.doesNotMatch(JSON.stringify(payload), /tools:ensure|quality:runner:configure|isolation/);
    const auditado = await auditar(data);
    assert.equal(auditado.rounds.at(-1).audit.commands[0].authorization_mode, "unit-local-host");
    assert.equal((await getWorkItem(data.root, ID)).item.status, "DONE");
  });
}

test("los comandos de firma del propietario se retiraron y dicen la vía nueva", () => {
  for (const args of [["owner:sign", "--id", ID], ["owner:key:init", "--apply"], ["owner:revoke", "--grant-id", "x", "--apply"],
    ["code:block:audit", "--block", "x/B-000", "--without-runner"]]) {
    const result = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /se retiró en 8\.0\.0/, args.join(" "));
  }
  assert.match(spawnSync(process.execPath, [CLI, "owner:sign", "--id", ID], { encoding: "utf8" }).stderr, /las pruebas corren en el host/);
});
