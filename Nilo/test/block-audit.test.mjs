import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { unitFile } from "#work/unit-ref";
import { claimBlock, claimWorkItem, heartbeatBlockClaim, listClaims, releaseBlockClaim, releaseClaim } from "#work/claims";
import { getWorkItem } from "#work/work-items";
import { completeUnitDelegations, createDelegation, startAgentSession } from "#agents/agents";
import { auditRound, openDebuggingTask, readCodeRun, recordDebuggerRound, recordDeveloperRound, startCodeRun } from "#execution/code-run";
import { auditBlock, blockAuditState } from "#execution/block-audit";
import { pendingCertification } from "#work/certification";
import { CODE_UNIT, DIAGNOSIS, FAIL_CHECK, PASS_CHECK, delegar, ejecuta, gitIn } from "./support/code-cycle.mjs";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

/**
 * Auditoría por bloque (8.1.0, #84).
 *
 * El planner marca un bloque `audit: "block"`. Sus developers trabajan en
 * paralelo; cuando todas sus units entregan, un solo auditor juzga el bloque
 * entero, un FAIL devuelve al developer sólo la unit culpable, y con todo el
 * bloque en PASS Nilo lo commitea en un commit y lo certifica junto.
 */

process.env.NILO_HOME = join(tmpdir(), `nilo-home-block-audit-${process.pid}`);

const INITIATIVE = "bloque-entero";
const BLOCK = `${INITIATIVE}/B-000`;
const LETRAS = ["a", "b", "c"];
const AUDITOR = "aud-bloque";

const DESARROLLO = { phaseTitle: "Construcción", phaseKind: "desarrollo", phaseDeliverable: "Los helpers construidos",
  phaseExitCriteria: "Sus units están en DONE", sessionTitle: "Helpers", sessionGoal: "Construir los helpers del bloque" };

function codeUnit(letra) {
  const area = `src/${letra}/**`;
  return { ...CODE_UNIT, title: `Construir el helper ${letra}`,
    scope: { read_paths: [area], write_paths: [area], forbidden_paths: [], max_files_changed: 5 },
    implementation_guidance: { ...CODE_UNIT.implementation_guidance, references: [`src/${letra}/base.mjs`] } };
}

/** Un proyecto con un bloque `audit: block` de tres units de código con write-sets disjuntos. */
async function bloque(t, name, { audit = "block" } = {}) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-block-audit-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, name);
  for (const letra of LETRAS) await mkdir(join(created, "src", letra), { recursive: true });
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Bloque entero" }));
  const configPath = join(created, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.quality.validations = ["unit", "integration", "build"].map((category) => ({ id: category, category, scope: "src", command: "node --version" }));
  config.execution.runners.docker.enabled = true;
  config.execution.runners.docker.image = `nilo-test@sha256:${"f".repeat(64)}`;
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  const root = await resolveProject(created);
  const units = [];
  for (const [index, letra] of LETRAS.entries()) {
    const placement = index === 0 ? { ...DESARROLLO, blockTitle: "Helpers del bloque", blockScope: ["src/**"], ...(audit ? { blockAudit: audit } : {}) }
      : { phase: "P-000", session: "S-000", block: "B-000" };
    const unit = codeUnit(letra);
    const item = await addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, goal: `Construir el helper ${letra} de forma verificable`,
      kind: "code", risk: "medium", readSet: unit.scope.read_paths, writeSet: unit.scope.write_paths, acceptance: unit.acceptance.checks,
      tests: [unit.acceptance.test_command], codeUnit: unit, assignedRole: "developer", ...placement });
    units.push(item.id);
    await writeFile(join(root, "src", letra, "base.mjs"), `export const ${letra} = 0;\n`, "utf8");
  }
  gitIn(root, ["init"]); gitIn(root, ["config", "user.email", "h@e.invalid"]); gitIn(root, ["config", "user.name", "H"]);
  gitIn(root, ["add", "."]); gitIn(root, ["commit", "-m", "baseline"]);
  return { root, units };
}

const letraDe = (unit, units) => LETRAS[units.indexOf(unit)];

/** El developer de la unit abre su ronda, escribe en su write-set sin commitear y la registra. */
async function entregar(root, unit, units, { developer = `dev-${letraDe(unit, units)}`, contenido = 1 } = {}) {
  const letra = letraDe(unit, units);
  // La primera ronda abre el run; la siguiente, tras un FAIL, ya lo tiene abierto.
  if (!(await exists(unitFile(harnessPaths(root).codeRuns, unit)))) await startCodeRun({ project: root, workItemId: unit });
  const claim = await claimWorkItem({ project: root, id: unit, owner: developer, role: "developer", ttlSeconds: 900 });
  const path = `src/${letra}/helper.mjs`;
  await writeFile(join(root, path), `export const helper = ${contenido};\n`, "utf8");
  return recordDeveloperRound({ project: root, id: unit, agentId: developer, claimId: claim.claim_id,
    delegationId: await delegar(root, developer, "developer", unit),
    response: { summary: `Construido el helper ${letra}`, files_changed: [path], assumptions: [],
      direct_tests: [{ command: "node --version", exit_code: 0, stdout: "v", stderr: "" }] } });
}

const claimsDelBloque = async (root) => (await listClaims(root)).filter((claim) => claim.block === BLOCK);

test("claim --block da un solo claim_id de auditor a todas las units del bloque, y se renueva y se suelta entero", async (t) => {
  const { root, units } = await bloque(t, "claim-bloque");
  for (const unit of units) await entregar(root, unit, units);
  const tomado = await claimBlock({ project: root, block: BLOCK, owner: AUDITOR, role: "auditor" });
  assert.deepEqual(tomado.work_item_ids, units);
  const claims = await claimsDelBloque(root);
  assert.deepEqual(claims.map((claim) => claim.work_item_id).sort(), [...units].sort());
  assert.ok(claims.every((claim) => claim.claim_id === tomado.claim_id && claim.owner === AUDITOR && claim.role === "auditor"));
  const renovado = await heartbeatBlockClaim({ project: root, block: BLOCK, claimId: tomado.claim_id, owner: AUDITOR, ttlSeconds: 1200 });
  assert.deepEqual(renovado.work_item_ids.sort(), [...units].sort());
  await releaseBlockClaim({ project: root, block: BLOCK, claimId: tomado.claim_id, owner: AUDITOR });
  assert.deepEqual(await claimsDelBloque(root), []);
});

test("claim --block es todo o nada: una unit sin entregar o un auditor que entregó parte no toman ninguna", async (t) => {
  const { root, units } = await bloque(t, "claim-todo-o-nada");
  await entregar(root, units[0], units);
  await entregar(root, units[1], units);
  await assert.rejects(claimBlock({ project: root, block: BLOCK, owner: AUDITOR, role: "auditor" }),
    new RegExp(`BLOCK-CLAIM-REFUSED: ${AUDITOR} no puede tomar ${BLOCK} entero; no se reclamó ninguna unit:\\n  - ${units[2]}: `));
  assert.deepEqual(await listClaims(root), []);
  await entregar(root, units[2], units, { developer: AUDITOR });
  await assert.rejects(claimBlock({ project: root, block: BLOCK, owner: AUDITOR, role: "auditor" }),
    new RegExp(`${units[2].replace("/", "\\/")}: CERTIFICATION-AUDITOR-NOT-INDEPENDENT`));
  assert.deepEqual(await listClaims(root), []);
  await assert.rejects(claimBlock({ project: root, block: BLOCK, owner: "dev-x", role: "developer" }), /BLOCK-CLAIM-ROLE/);
});

test("claim --block y delegation:add --block sólo valen en un bloque que se audita entero", async (t) => {
  const { root, units } = await bloque(t, "claim-por-unit", { audit: null });
  for (const unit of units) await entregar(root, unit, units);
  await assert.rejects(claimBlock({ project: root, block: BLOCK, owner: AUDITOR, role: "auditor" }), /BLOCK-AUDIT-NOT-DECLARED/);
  const session = await startAgentSession({ project: root, provider: "claude", supportsSubagents: true, workItemId: units[0] });
  await assert.rejects(createDelegation({ project: root, sessionId: session.session_id, block: BLOCK, role: "auditor", agentId: AUDITOR,
    objective: "Auditar el bloque entero", skillDecision: { mode: "none", reason: "Sin skills para auditar" } }), /BLOCK-AUDIT-NOT-DECLARED/);
});

test("la delegación del bloque cubre sus units, pide reclamar el bloque y se completa al cerrar la última", async (t) => {
  const { root, units } = await bloque(t, "delegacion-bloque");
  const session = await startAgentSession({ project: root, provider: "claude", supportsSubagents: true, workItemId: units[0] });
  const objective = "Auditar el bloque entero contra la unión de write-sets";
  await assert.rejects(createDelegation({ project: root, sessionId: session.session_id, block: BLOCK, role: "developer", agentId: "dev-a",
    objective, skillDecision: { mode: "none", reason: "Sin skills para auditar" } }), /DELEGATION-BLOCK-ROLE/);
  const delegacion = await createDelegation({ project: root, sessionId: session.session_id, block: BLOCK, role: "auditor", agentId: AUDITOR,
    objective, skillDecision: { mode: "none", reason: "Sin skills para auditar" } });
  assert.equal(delegacion.block, BLOCK);
  assert.equal(delegacion.work_item_id, null);
  assert.deepEqual(delegacion.work_item_ids, units);
  assert.deepEqual(delegacion.write_set, ["src/a/**", "src/b/**", "src/c/**"]);
  assert.match(delegacion.launch_prompt, new RegExp(`nilo claim --block ${BLOCK} --owner ${AUDITOR} --role auditor`));
  for (const unit of units) assert.match(delegacion.launch_prompt, new RegExp(`nilo brief --role auditor --id ${unit}`));

  const path = join(harnessPaths(root).runtime, "agents", "delegations", `${delegacion.delegation_id}.json`);
  const estado = async () => JSON.parse(await readFile(path, "utf8")).status;
  assert.deepEqual(await completeUnitDelegations({ project: root, id: units[0] }), [], "quedan units del bloque sin cerrar");
  assert.equal(await estado(), "DISPATCHED");
  for (const unit of units.slice(1)) {
    const { path: unitPath, item } = await getWorkItem(root, unit);
    await writeFile(unitPath, `${JSON.stringify({ ...item, status: "DONE" }, null, 2)}\n`, "utf8");
  }
  assert.equal((await completeUnitDelegations({ project: root, id: units[0] })).length, 1, "la última unit del bloque la cierra");
  assert.equal(await estado(), "COMPLETED");
});


// B3 — un auditor juzga el bloque entero; un FAIL devuelve sólo la culpable.

/** La delegación del bloque y su claim, como los tomaría el subagente auditor. */
async function auditorDelBloque(root, units, auditor = AUDITOR) {
  const session = await startAgentSession({ project: root, provider: "claude", supportsSubagents: true, workItemId: units[0] });
  const delegacion = await createDelegation({ project: root, sessionId: session.session_id, block: BLOCK, role: "auditor", agentId: auditor,
    objective: "Auditar el bloque entero contra la unión de write-sets", skillDecision: { mode: "none", reason: "Sin skills para auditar" } });
  const claim = await claimBlock({ project: root, block: BLOCK, owner: auditor, role: "auditor" });
  return { delegationId: delegacion.delegation_id, claimId: claim.claim_id };
}

/** Los checks de cada unit que espera auditoría, en PASS salvo las que se nombran. */
async function checksDelBloque(root, fallan = []) {
  return (await blockAuditState(root, BLOCK)).awaiting.map((unit) => ({ unit, ...(fallan.includes(unit) ? FAIL_CHECK : PASS_CHECK) }));
}

async function auditarBloque(root, units, { fallan = [], auditor = AUDITOR, runCommand = ejecuta() } = {}) {
  const actor = await auditorDelBloque(root, units, auditor);
  return auditBlock({ project: root, block: BLOCK, agentId: auditor, ...actor, checkResults: await checksDelBloque(root, fallan), runCommand });
}

test("code:block:audit no audita un bloque con units sin entregar, y valida los checks de todas antes de ejecutar nada", async (t) => {
  const { root, units } = await bloque(t, "auditoria-incompleta");
  await entregar(root, units[0], units);
  await entregar(root, units[1], units);
  await assert.rejects(auditBlock({ project: root, block: BLOCK, agentId: AUDITOR, claimId: "x", delegationId: "y", checkResults: [] }),
    new RegExp(`BLOCK-NOT-READY: ${BLOCK} se audita cuando todas sus units han entregado; falta: ${units[2]} \\(sin run\\)`));
  await entregar(root, units[2], units);
  const actor = await auditorDelBloque(root, units);
  let ejecutadas = 0;
  const cuenta = async () => { ejecutadas += 1; return ejecuta()(); };
  const completos = await checksDelBloque(root);
  await assert.rejects(auditBlock({ project: root, block: BLOCK, agentId: AUDITOR, ...actor, runCommand: cuenta,
    checkResults: [...completos, { unit: "otra/U-009", ...PASS_CHECK }] }), /CODE-AUDIT-CHECKS-UNKNOWN-UNIT: "otra\/U-009"/);
  await assert.rejects(auditBlock({ project: root, block: BLOCK, agentId: AUDITOR, ...actor, runCommand: cuenta, checkResults: completos.slice(1) }),
    new RegExp(`CODE-AUDIT-CHECKS-INCOMPLETE: los checks del bloque ${BLOCK} no se sostienen; no se ejecutó nada:\n  - ${units[0]}: CODE-AUDIT-CHECKS-INCOMPLETE: falta`));
  assert.equal(ejecutadas, 0, "ninguna aceptación se gastó con checks inválidos");
  for (const unit of units) assert.equal((await readCodeRun(root, unit)).rounds[0].audit, null, "no se escribió nada");
});

test("un FAIL del bloque devuelve sólo la unit culpable, nombrada en sus hallazgos, y las demás esperan en auditoría", async (t) => {
  const { root, units } = await bloque(t, "auditoria-culpable");
  for (const unit of units) await entregar(root, unit, units);
  const [a, b, c] = units;
  const primera = await auditarBloque(root, units, { fallan: [b] });
  assert.equal(primera.verdict, "FAIL");
  assert.deepEqual(primera.culprits, [b]);
  assert.ok(primera.findings.length > 0 && primera.findings.every((finding) => finding.unit === b), JSON.stringify(primera.findings));
  const culpable = await readCodeRun(root, b);
  assert.equal(culpable.state, "DEVELOPING", "la culpable vuelve a su developer");
  assert.equal(culpable.round, 2);
  assert.equal(culpable.rounds[0].audit.block.verdict, "FAIL");
  for (const unit of [a, c]) {
    const run = await readCodeRun(root, unit);
    assert.equal(run.state, "AUDITING", `${unit} espera en auditoría`);
    assert.equal(run.round, 1, `${unit} no gasta ronda`);
    assert.equal(run.rounds[0].audit.result, "PASS");
    assert.equal(run.rounds[0].audit.block.held, true);
    assert.equal((await getWorkItem(root, unit)).item.status, "AWAITING_AUDIT");
    assert.equal((await pendingCertification(root, unit)).ok, false, "un PASS retenido no abre la certificación");
  }
  assert.deepEqual(await listClaims(root), [], "el auditor suelta el bloque: la culpable es del developer");
  const registro = JSON.parse(await readFile(join(root, primera.record), "utf8"));
  assert.deepEqual(registro.audits.map((audit) => [audit.verdict, audit.culprits]), [["FAIL", [b]]]);
  await assert.rejects(auditBlock({ project: root, block: BLOCK, agentId: AUDITOR, claimId: "x", delegationId: "y", checkResults: [] }),
    new RegExp(`BLOCK-NOT-READY: .*falta: ${b} \\(DEVELOPING\\)`));

  await entregar(root, b, units, { contenido: 2 });
  const segunda = await auditarBloque(root, units);
  assert.equal(segunda.verdict, "PASS");
  for (const unit of units) assert.equal((await readCodeRun(root, unit)).state, "COMPLETED", `${unit} pasa con el bloque`);
  const retenida = (await readCodeRun(root, a)).rounds[0];
  assert.equal(retenida.held_audits.length, 1, "el PASS retenido queda junto a la entrega que se volvió a juzgar");
  assert.equal(retenida.audit.block.verdict, "PASS");
});

test("una unit de un bloque que se audita entero no se audita sola ni la cierra el debugger con COMPLETED", async (t) => {
  const { root, units } = await bloque(t, "auditoria-sola");
  for (const unit of units) await entregar(root, unit, units);
  const [a, b] = units;
  const claim = await claimWorkItem({ project: root, id: a, owner: "aud-suelto", role: "auditor", ttlSeconds: 900 });
  await assert.rejects(auditRound({ project: root, id: a, agentId: "aud-suelto", claimId: claim.claim_id,
    delegationId: await delegar(root, "aud-suelto", "auditor", a), checkResults: [PASS_CHECK], runCommand: ejecuta() }),
  new RegExp(`CODE-RUN-BLOCK-AUDIT: ${a.replace("/", "\/")} es del bloque ${BLOCK.replace("/", "\/")}, que se audita entero`));
  await releaseClaim({ project: root, id: a, claimId: claim.claim_id, owner: claim.owner });
  // La culpable agota su presupuesto y escala: el debugger vuelve a la auditoría del bloque.
  await auditarBloque(root, units, { fallan: [b] });
  await entregar(root, b, units, { contenido: 2 });
  await auditarBloque(root, units, { fallan: [b] });
  assert.equal((await readCodeRun(root, b)).state, "ESCALATED");
  const debugger_ = await claimWorkItem({ project: root, id: b, owner: "dbg-b", role: "debugger", ttlSeconds: 900 });
  await openDebuggingTask({ project: root, id: b });
  await assert.rejects(recordDebuggerRound({ project: root, id: b, agentId: "dbg-b", claimId: debugger_.claim_id,
    delegationId: await delegar(root, "dbg-b", "debugger", b), diagnosis: DIAGNOSIS, outcome: "COMPLETED" }), /CODE-DEBUG-BLOCK-AUDIT/);
});

