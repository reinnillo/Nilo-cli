import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { unitFile } from "#work/unit-ref";
import { claimBlock, claimWorkItem, heartbeatBlockClaim, listClaims, releaseBlockClaim, releaseClaim } from "#work/claims";
import { getWorkItem } from "#work/work-items";
import { completeUnitDelegations, createDelegation, startAgentSession } from "#agents/agents";
import { auditRound, developerBrief, openDebuggingTask, readCodeRun, recordDebuggerRound, recordDeveloperRound, startCodeRun } from "#execution/code-run";
import { nextAction } from "#work/next";
import { checkCliCommand } from "#cli/cli";
import { auditBlock, blockAuditState, diagnoseBlock } from "#execution/block-audit";
import { auditCategories, auditValidationPlan } from "#quality/audit-validations";
import { createFinding } from "#governance/findings";
import { CODE_UNIT, DIAGNOSIS, FAIL_CHECK, PASS_CHECK, delegar, ejecuta, gitIn } from "./support/code-cycle.mjs";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

/**
 * Auditoría por bloque (8.1.0, #84).
 *
 * El planner marca un bloque `audit: "block"`. Sus developers trabajan en
 * paralelo; cuando todas sus units entregan, un solo auditor juzga el bloque
 * entero, un FAIL devuelve al developer sólo la unit culpable, y con todo el
 * bloque en PASS Nilo lo commitea en un commit y sus units llegan a DONE.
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
async function bloque(t, name, { audit = "block", risk = "medium", archivos = {} } = {}) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-block-audit-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, name);
  for (const letra of LETRAS) await mkdir(join(created, "src", letra), { recursive: true });
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Bloque entero" }));
  const configPath = join(created, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.quality.validations = ["unit", "integration", "build"].map((category) => ({ id: category, category, scope: "src", command: "node --version" }));
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  const root = await resolveProject(created);
  const units = [];
  for (const [index, letra] of LETRAS.entries()) {
    const placement = index === 0 ? { ...DESARROLLO, blockTitle: "Helpers del bloque", blockScope: ["src/**"], ...(audit ? { blockAudit: audit } : {}) }
      : { phase: "P-000", session: "S-000", block: "B-000" };
    const unit = codeUnit(letra);
    const item = await addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, goal: `Construir el helper ${letra} de forma verificable`,
      kind: "code", risk, readSet: unit.scope.read_paths, writeSet: unit.scope.write_paths, acceptance: unit.acceptance.checks,
      tests: [unit.acceptance.test_command], codeUnit: unit, assignedRole: "developer", ...placement });
    units.push(item.id);
    await writeFile(join(root, "src", letra, "base.mjs"), `export const ${letra} = 0;\n`, "utf8");
  }
  gitIn(root, ["init"]); gitIn(root, ["config", "user.email", "h@e.invalid"]); gitIn(root, ["config", "user.name", "H"]);
  // Después de `git init`: un fichero puede ser `.git/info/exclude`.
  for (const [path, content] of Object.entries(archivos)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), typeof content === "string" ? content : JSON.stringify(content), "utf8");
  }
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
    new RegExp(`${units[2].replace("/", "\\/")}: AUDITOR-NOT-INDEPENDENT`));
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

async function auditarBloque(root, units, { fallan = [], auditor = AUDITOR } = {}) {
  const actor = await auditorDelBloque(root, units, auditor);
  return auditBlock({ project: root, block: BLOCK, agentId: auditor, ...actor, checkResults: await checksDelBloque(root, fallan), runCommand: ejecuta() });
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
    assert.equal((await getWorkItem(root, unit)).item.status, "AWAITING_AUDIT", `${unit}: un PASS retenido no la cierra`);
  }
  assert.deepEqual(await listClaims(root), [], "el auditor suelta el bloque: la culpable es del developer");
  const registro = JSON.parse(await readFile(join(root, primera.record), "utf8"));
  assert.deepEqual(registro.entries.map((audit) => [audit.kind, audit.verdict, audit.culprits]), [["audit", "FAIL", [b]]]);
  await assert.rejects(auditBlock({ project: root, block: BLOCK, agentId: AUDITOR, claimId: "x", delegationId: "y", checkResults: [] }),
    new RegExp(`BLOCK-NOT-READY: .*falta: ${b} \\(DEVELOPING\\)`));

  await entregar(root, b, units, { contenido: 2 });
  const segunda = await auditarBloque(root, units);
  assert.equal(segunda.verdict, "PASS");
  for (const unit of units) {
    assert.equal((await readCodeRun(root, unit)).state, "COMPLETED", `${unit} pasa con el bloque`);
    assert.equal((await getWorkItem(root, unit)).item.status, "DONE", `${unit} se cierra con el bloque`);
  }
  const retenida = (await readCodeRun(root, a)).rounds[0];
  assert.equal(retenida.held_audits.length, 1, "el PASS retenido queda junto a la entrega que se volvió a juzgar");
  assert.equal(retenida.audit.block.verdict, "PASS");
});

test("una unit de un bloque que se audita entero no se audita sola, ni cuando el debugger la devuelve a auditoría", async (t) => {
  const { root, units } = await bloque(t, "auditoria-sola");
  for (const unit of units) await entregar(root, unit, units);
  const [a, b] = units;
  const auditarSola = async (unit) => {
    const claim = await claimWorkItem({ project: root, id: unit, owner: "aud-suelto", role: "auditor", ttlSeconds: 900 });
    await assert.rejects(auditRound({ project: root, id: unit, agentId: "aud-suelto", claimId: claim.claim_id,
      delegationId: await delegar(root, "aud-suelto", "auditor", unit), checkResults: [PASS_CHECK], runCommand: ejecuta() }),
    new RegExp(`CODE-RUN-BLOCK-AUDIT: ${unit.replace("/", "\\/")} es del bloque ${BLOCK.replace("/", "\\/")}, que se audita entero`));
    await releaseClaim({ project: root, id: unit, claimId: claim.claim_id, owner: claim.owner });
  };
  await auditarSola(a);
  // La culpable agota su presupuesto y escala: el debugger la devuelve a la auditoría del bloque.
  await auditarBloque(root, units, { fallan: [b] });
  await entregar(root, b, units, { contenido: 2 });
  await auditarBloque(root, units, { fallan: [b] });
  assert.equal((await readCodeRun(root, b)).state, "ESCALATED");
  const debugger_ = await claimWorkItem({ project: root, id: b, owner: "dbg-b", role: "debugger", ttlSeconds: 900 });
  await openDebuggingTask({ project: root, id: b });
  await recordDebuggerRound({ project: root, id: b, agentId: "dbg-b", claimId: debugger_.claim_id,
    delegationId: await delegar(root, "dbg-b", "debugger", b), diagnosis: DIAGNOSIS, outcome: "AUDITING" });
  assert.equal((await readCodeRun(root, b)).state, "AUDITING");
  assert.notEqual((await getWorkItem(root, b)).item.status, "DONE", "la vuelta del debugger no cierra la unit");
  const estado = await blockAuditState(root, BLOCK);
  assert.equal(estado.ready, "audit", "la vuelta del debugger espera la auditoría del bloque");
  assert.deepEqual([...estado.awaiting].sort(), [...units].sort());
  await releaseClaim({ project: root, id: b, claimId: debugger_.claim_id, owner: debugger_.owner });
  await auditarSola(b);
});

// B4 — con el bloque en PASS, un commit con lo del bloque y todas sus units en DONE.

test("con el bloque en PASS, Nilo lo commitea en un commit con lo de sus units y las cierra todas", async (t) => {
  const { root, units } = await bloque(t, "commit-bloque");
  const base = gitIn(root, ["rev-parse", "HEAD"]);
  for (const unit of units) await entregar(root, unit, units);
  // Lo de otro dueño en el árbol no entra en el commit del bloque.
  await writeFile(join(root, "NOTAS.md"), "apuntes del propietario\n", "utf8");
  const auditado = await auditarBloque(root, units);
  assert.equal(auditado.verdict, "PASS");
  const { commit } = auditado;
  const delBloque = ["src/a/helper.mjs", "src/b/helper.mjs", "src/c/helper.mjs"];
  assert.deepEqual(commit.paths, delBloque);
  assert.equal(gitIn(root, ["rev-parse", "HEAD"]), commit.sha);
  assert.equal(gitIn(root, ["rev-parse", `${commit.sha}~1`]), base, "un solo commit sobre la base del bloque");
  assert.deepEqual(gitIn(root, ["show", "--name-only", "--format=", commit.sha]).split("\n").sort(), delBloque);
  assert.match(gitIn(root, ["log", "-1", "--format=%b", commit.sha]), new RegExp(`^Bloque auditado entero por ${AUDITOR}\\.`));
  assert.match(gitIn(root, ["status", "--porcelain"]), /\?\? NOTAS\.md/, "lo ajeno sigue sin commitear");
  const registro = JSON.parse(await readFile(join(root, auditado.record), "utf8"));
  assert.deepEqual(registro.entries.map((audit) => [audit.kind, audit.verdict, audit.commit]), [["audit", "PASS", commit.sha]]);
  for (const unit of units) {
    const run = await readCodeRun(root, unit);
    assert.equal(run.state, "COMPLETED");
    assert.deepEqual(run.rounds[0].audit.block_commit, commit, `${unit}: su PASS nombra el commit del bloque`);
    assert.equal((await getWorkItem(root, unit)).item.status, "DONE", `${unit} se cierra con el PASS del bloque`);
  }
  assert.deepEqual(await claimsDelBloque(root), [], "con las units en DONE el auditor suelta el bloque");
});

// E2 (9.0.0): el commit va antes de registrar los PASS. Si falla, ninguna unit
// queda en DONE sin su commit y la auditoría del bloque se repite tal cual.
test("si el commit del bloque falla, no se registra ningún veredicto y repetir la auditoría lo cierra", async (t) => {
  const { root, units } = await bloque(t, "commit-falla");
  const base = gitIn(root, ["rev-parse", "HEAD"]);
  for (const unit of units) await entregar(root, unit, units);
  const hook = join(root, ".git", "hooks", "pre-commit");
  await writeFile(hook, "#!/bin/sh\necho 'hook: rechazado' >&2\nexit 1\n", { encoding: "utf8", mode: 0o755 });
  await assert.rejects(auditarBloque(root, units), /^Error: BLOCK-COMMIT-FAILED: el commit del bloque .* no se registró ningún veredicto/);
  assert.equal(gitIn(root, ["rev-parse", "HEAD"]), base, "no hay commit");
  for (const unit of units) {
    assert.equal((await readCodeRun(root, unit)).state, "AUDITING", `${unit} sigue esperando la auditoría`);
    assert.equal((await getWorkItem(root, unit)).item.status, "AWAITING_AUDIT", `${unit} no se cerró sin su commit`);
  }
  assert.equal((await blockAuditState(root, BLOCK)).ready, "audit", "el bloque sigue listo para auditarse");
  await rm(hook);
  await releaseBlockClaim({ project: root, block: BLOCK, claimId: (await claimsDelBloque(root))[0].claim_id, owner: AUDITOR });
  const repetido = await auditarBloque(root, units);
  assert.equal(repetido.verdict, "PASS");
  assert.equal(gitIn(root, ["rev-parse", `${repetido.commit.sha}~1`]), base);
  for (const unit of units) assert.equal((await getWorkItem(root, unit)).item.status, "DONE");
});

// B5 — next conduce el bloque: retiene lo entregado, delega, reclama, audita y cierra.

test("el brief del developer de una unit de bloque le dice que no commitee: el commit es del bloque", async (t) => {
  const { root, units } = await bloque(t, "brief-bloque");
  await startCodeRun({ project: root, workItemId: units[0] });
  const { prompt } = await developerBrief({ project: root, id: units[0] });
  assert.match(prompt, new RegExp(`## Bloque\\n- Esta unit es del bloque ${BLOCK}, que se audita y se commitea entero\\.`));
  assert.match(prompt, /- No commitees tu entrega: deja tus cambios en el árbol/);
  const porUnit = await bloque(t, "brief-por-unit", { audit: null });
  await startCodeRun({ project: porUnit.root, workItemId: porUnit.units[0] });
  assert.doesNotMatch((await developerBrief({ project: porUnit.root, id: porUnit.units[0] })).prompt, /## Bloque/);
});

/**
 * Lo que haría el orchestrator, y sus subagentes, con cada comando que da
 * `next` sobre un bloque. `fallan` son las units cuyo primer veredicto en el
 * bloque es FAIL: la segunda auditoría las aprueba.
 */
function conductor(root, units, session, { fallan = [] } = {}) {
  const veces = new Map();
  const delegaciones = new Map();
  const developerDe = (unit) => `dev-${letraDe(unit, units)}`;
  return async (command) => {
    const [, name, ...rest] = command.match(/"[^"]*"|\S+/g);
    const flags = {};
    for (let index = 0; index < rest.length; index += 1) {
      const key = rest[index].replace(/^--/, "");
      flags[key] = rest[index + 1] !== undefined && !rest[index + 1].startsWith("--") ? rest[++index] : true;
    }
    const claimOf = async (unit) => (await listClaims(root)).find((claim) => claim.work_item_id === unit);
    if (name === "code:run:start") return startCodeRun({ project: root, workItemId: flags.id });
    if (name === "delegation:add" && flags.block) {
      const delegacion = await createDelegation({ project: root, sessionId: session.session_id, block: flags.block, role: "auditor",
        agentId: flags["agent-id"] === "ID" ? AUDITOR : flags["agent-id"], objective: "Auditar el bloque entero",
        skillDecision: { mode: "none", reason: "Sin skills para auditar" } });
      return delegacion;
    }
    if (name === "delegation:add") {
      const agent = flags["agent-id"] === "ID" ? developerDe(flags.id) : flags["agent-id"];
      delegaciones.set(`${flags.id}:${flags.role}`, await delegar(root, agent, flags.role, flags.id));
      return null;
    }
    if (name === "claim" && flags.block) return claimBlock({ project: root, block: flags.block, owner: flags.owner, role: flags.role });
    if (name === "claim") {
      const owner = flags.owner === "OWNER" ? (flags.role === "developer" ? developerDe(flags.id) : "orq-bloque") : flags.owner;
      return claimWorkItem({ project: root, id: flags.id, owner, role: flags.role, ttlSeconds: 900 });
    }
    if (name === "release") {
      const claim = await claimOf(flags.id);
      return releaseClaim({ project: root, id: flags.id, claimId: claim.claim_id, owner: claim.owner });
    }
    if (name === "code:run:develop") {
      const claim = await claimOf(flags.id);
      const ronda = (veces.get(flags.id) ?? 0) + 1;
      veces.set(flags.id, ronda);
      const path = `src/${letraDe(flags.id, units)}/helper.mjs`;
      await writeFile(join(root, path), `export const helper = ${ronda};\n`, "utf8");
      return recordDeveloperRound({ project: root, id: flags.id, agentId: claim.owner, claimId: claim.claim_id,
        delegationId: delegaciones.get(`${flags.id}:developer`) ?? await delegar(root, claim.owner, "developer", flags.id),
        response: { summary: `Construido el helper en ${path}`, files_changed: [path], assumptions: [],
          direct_tests: [{ command: "node --version", exit_code: 0, stdout: "v", stderr: "" }] } });
    }
    if (name === "code:block:audit") {
      const primera = !veces.has("bloque");
      veces.set("bloque", true);
      const state = await blockAuditState(root, flags.block);
      const checks = flags["check-results"] ? state.awaiting.map((unit) => ({ unit, ...(primera && fallan.includes(unit) ? FAIL_CHECK : PASS_CHECK) })) : undefined;
      return auditBlock({ project: root, block: flags.block, agentId: flags["agent-id"], claimId: flags["claim-id"], delegationId: flags["delegation-id"],
        checkResults: checks, runCommand: ejecuta() });
    }
    throw new Error(`el conductor del bloque no sabe ejecutar ${command}`);
  };
}

test("next conduce un bloque de principio a fin: lo entregado espera a la culpable, un auditor audita el bloque y las tres cierran", async (t) => {
  const { root, units } = await bloque(t, "next-bloque");
  const [, b] = units;
  const session = await startAgentSession({ project: root, provider: "claude", supportsSubagents: true, workItemId: units[0] });
  const ejecutar = conductor(root, units, session, { fallan: [b] });
  const pasos = [];
  for (let paso = 0; paso < 80; paso += 1) {
    const payload = await nextAction({ project: root });
    if (!payload.active) break;
    const { command } = payload.next;
    pasos.push({ unit: payload.active.unit_id, status: payload.active.status, command, block: payload.active.block_audit ?? null });
    assert.doesNotMatch(command, /code:run:audit|harness:feedback/, `next no audita una unit del bloque por su cuenta: ${command}`);
    assert.equal(checkCliCommand(command.replace(/ (ID|UUID|PATH|OWNER|SESSION|TEXT)(?= |$)/g, " x")).ok, true, `la CLI acepta ${command}`);
    await ejecutar(command);
  }
  for (const unit of units) assert.equal((await getWorkItem(root, unit)).item.status, "DONE", `${unit}: ${JSON.stringify(pasos.slice(-5))}`);
  const auditorias = pasos.filter((entry) => entry.command.startsWith("nilo code:block:audit"));
  assert.equal(auditorias.length, 2, "una auditoría que reprueba a la culpable y otra que aprueba el bloque");
  // Tras el FAIL, lo que sigue es la culpable: las demás esperan sin que next las elija.
  const trasFail = pasos.slice(pasos.indexOf(auditorias[0]) + 1, pasos.indexOf(auditorias[1]));
  assert.ok(trasFail.length && trasFail.every((entry) => entry.unit === b || entry.command.includes(`--block ${BLOCK}`)), JSON.stringify(trasFail));
  assert.ok(pasos.some((entry) => entry.command.startsWith(`nilo delegation:add --session-id ${session.session_id} --block ${BLOCK} --role auditor`)));
  assert.ok(pasos.some((entry) => entry.command === `nilo claim --block ${BLOCK} --owner ${AUDITOR} --role auditor`));
  const commits = gitIn(root, ["log", "--format=%s", "-n", "2"]).split("\n");
  assert.match(commits[0], new RegExp(`^feat: Helpers del bloque \\(${BLOCK}\\)$`), "un commit del bloque");
});

test("con una unit del bloque entregada y otra trabajando, next sigue con la que trabaja y la entregada espera", async (t) => {
  const { root, units } = await bloque(t, "next-retencion");
  const [a, b, c] = units;
  await entregar(root, a, units);
  await entregar(root, c, units);
  const payload = await nextAction({ project: root });
  assert.equal(payload.active.unit_id, b, "la unit sin entregar es el trabajo");
  assert.equal(payload.next.command, `nilo code:run:start --id ${b}`);
  assert.deepEqual(payload.active.block_audit, { block: BLOCK, ready: null, working: [b] });
});

/** El auditor de una unit que se audita sola (hasta U1): su delegación y su claim. */
async function auditorDeUnit(root, unit) {
  const claim = await claimWorkItem({ project: root, id: unit, owner: AUDITOR, role: "auditor", ttlSeconds: 900 });
  return { claimId: claim.claim_id, delegationId: await delegar(root, AUDITOR, "auditor", unit) };
}

// --- H2 (9.0.0): las validaciones del proyecto que pide el riesgo corren una vez por bloque ---

const SUITE = 'node -e "process.exit(0)" suite';
const INTEGRACION = 'node -e "process.exit(0)" integracion';

async function conValidaciones(root, validations) {
  const configPath = join(root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.quality.validations = validations;
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
}

/** Un ejecutor falso: la aceptación pasa; las validaciones fallan si su comando está en `fallan`, y se cuentan. */
function ejecutorDeSuite(fallan = []) {
  const corridas = [];
  const run = async ({ command }) => {
    if (command.startsWith('node -e "process.exit(0)" ')) corridas.push(command);
    return ejecuta({ exitCode: fallan.includes(command) ? 1 : 0, stderr: fallan.includes(command) ? "AssertionError: la suite falla" : "" })();
  };
  return { run, corridas };
}

async function auditarConSuite(root, units, ejecutor) {
  const actor = await auditorDelBloque(root, units);
  return auditBlock({ project: root, block: BLOCK, agentId: AUDITOR, ...actor, checkResults: await checksDelBloque(root), runCommand: ejecutor.run });
}

async function debuggerDelBloque(root, units, agent = "dbg-bloque") {
  const session = await startAgentSession({ project: root, provider: "claude", supportsSubagents: true, workItemId: units[0] });
  const delegacion = await createDelegation({ project: root, sessionId: session.session_id, block: BLOCK, role: "debugger", agentId: agent,
    objective: "Diagnosticar la suite del bloque", skillDecision: { mode: "none", reason: "Sin skills para depurar" } });
  const claim = await claimBlock({ project: root, block: BLOCK, owner: agent, role: "debugger" });
  return { agentId: agent, delegationId: delegacion.delegation_id, claimId: claim.claim_id };
}

test("la matriz por riesgo: unit para todo menos docs, integration desde high", () => {
  assert.deepEqual(Object.fromEntries(["docs", "low", "medium", "high", "critical", "l5"].map((risk) => [risk, auditCategories(risk)])),
    { docs: [], low: ["unit"], medium: ["unit"], high: ["unit", "integration"], critical: ["unit", "integration"], l5: ["unit", "integration"] });
});

test("el plan corre cada validación registrada una vez y nombra cada categoría que falta con las units que la exigen", async (t) => {
  const { root } = await bloque(t, "plan-suite");
  await conValidaciones(root, [{ id: "unit-a", category: "unit", scope: ".", command: SUITE }, { id: "unit-b", category: "unit", scope: ".", command: `${SUITE} b` }]);
  const config = JSON.parse(await readFile(join(root, ".Nilo", "config.json"), "utf8"));
  const plan = await auditValidationPlan(root, config, [{ id: "A", risk: "medium" }, { id: "B", risk: "high" }, { id: "C", risk: "docs" }]);
  assert.deepEqual(plan.validations.map(({ id, category, units }) => [id, category, units]), [["unit-a", "unit", ["A", "B"]], ["unit-b", "unit", ["A", "B"]]]);
  assert.deepEqual(plan.missing, [{ category: "integration", units: ["B"] }]);
});

test("con todo el bloque en PASS la suite corre una sola vez y el bloque llega a DONE", async (t) => {
  const { root, units } = await bloque(t, "suite-una-vez");
  await conValidaciones(root, [{ id: "suite", category: "unit", scope: ".", command: SUITE }]);
  for (const unit of units) await entregar(root, unit, units);
  const ejecutor = ejecutorDeSuite();
  const resultado = await auditarConSuite(root, units, ejecutor);
  assert.equal(resultado.verdict, "PASS");
  assert.deepEqual(ejecutor.corridas, [SUITE], "una vez por bloque, no por unit");
  assert.deepEqual(resultado.suite.map(({ id, exit_code }) => [id, exit_code]), [["suite", 0]]);
  for (const unit of units) assert.equal((await getWorkItem(root, unit)).item.status, "DONE");
});

test("si la suite falla con el bloque entero, queda BLOCKED sin gastar ronda y el debugger nombra al culpable", async (t) => {
  const { root, units } = await bloque(t, "suite-culpable");
  const [a, b, c] = units;
  await conValidaciones(root, [{ id: "suite", category: "unit", scope: ".", command: SUITE }]);
  for (const unit of units) await entregar(root, unit, units);
  const bloqueado = await auditarConSuite(root, units, ejecutorDeSuite([SUITE]));
  assert.deepEqual([bloqueado.verdict, bloqueado.culprits], ["BLOCKED", []]);
  for (const unit of units) {
    const run = await readCodeRun(root, unit);
    assert.deepEqual([run.state, run.round, run.rounds[0].audit], ["AUDITING", 1, null], `${unit} no gasta ronda ni recibe veredicto`);
  }
  const estado = await blockAuditState(root, BLOCK);
  assert.equal(estado.ready, "debug");
  assert.deepEqual(estado.suite_failures, [{ id: "suite", category: "unit", command: SUITE, exit_code: 1 }]);
  assert.deepEqual(await claimsDelBloque(root), [], "el auditor soltó el bloque");
  assert.match((await nextAction({ project: root })).next.command, new RegExp(`^nilo delegation:add .*--block ${BLOCK} --role debugger `));
  await assert.rejects(auditarConSuite(root, units, ejecutorDeSuite([SUITE])), /BLOCK-AWAITS-DIAGNOSIS/);

  const debuggerActor = await debuggerDelBloque(root, units);
  assert.match((await nextAction({ project: root })).next.command, new RegExp(`^nilo code:block:diagnose --block ${BLOCK} --agent-id dbg-bloque `));
  await assert.rejects(diagnoseBlock({ project: root, block: BLOCK, ...debuggerActor, diagnosis: DIAGNOSIS, culprit: "otra/U-009" }), /BLOCK-DIAGNOSIS-CULPRIT-INVALID/);
  const diagnostico = await diagnoseBlock({ project: root, block: BLOCK, ...debuggerActor, diagnosis: DIAGNOSIS, culprit: b });
  assert.equal(diagnostico.culprit, b);
  assert.equal((await blockAuditState(root, BLOCK)).ready, "audit");

  const resultado = await auditarConSuite(root, units, ejecutorDeSuite([SUITE]));
  assert.deepEqual([resultado.verdict, resultado.culprits], ["FAIL", [b]]);
  const culpable = (await readCodeRun(root, b)).rounds[0].audit;
  assert.equal(culpable.result, "FAIL");
  const fallo = culpable.failures.find((failure) => failure.check === "validación suite (unit) del proyecto");
  assert.match(fallo.recommendation, /diagnóstico del debugger dbg-bloque: exportar normalizar/);
  for (const unit of [a, c]) assert.equal((await readCodeRun(root, unit)).rounds[0].audit.block.held, true, `${unit} queda retenida`);
});

test("con preexisting la suite no es del bloque: pasa a seguimiento, el bloque pasa y el finding enlazado lo cierra", async (t) => {
  const { root, units } = await bloque(t, "suite-preexistente");
  await conValidaciones(root, [{ id: "suite", category: "unit", scope: ".", command: SUITE }]);
  for (const unit of units) await entregar(root, unit, units);
  await auditarConSuite(root, units, ejecutorDeSuite([SUITE]));
  await diagnoseBlock({ project: root, block: BLOCK, ...await debuggerDelBloque(root, units), diagnosis: DIAGNOSIS, culprit: "preexisting" });
  const resultado = await auditarConSuite(root, units, ejecutorDeSuite([SUITE]));
  assert.equal(resultado.verdict, "PASS");
  assert.deepEqual(resultado.follow_ups.map(({ kind, validation }) => [kind, validation]), [["preexisting-failure", "suite"]]);
  const [seguimiento] = resultado.follow_ups;
  const aviso = (await nextAction({ project: root })).blockers.find((entry) => entry.code === "BLOCK-FOLLOW-UP");
  assert.deepEqual([aviso.block, aviso.follow_up], [BLOCK, seguimiento.id]);
  assert.match(aviso.command, new RegExp(`--planning-context ${INITIATIVE} --role planner .*Encauzar ${seguimiento.id}`));

  // El planner crea la unit de seguimiento y la enlaza con un finding con el id del seguimiento.
  await mkdir(join(root, "src", "d"), { recursive: true });
  const arreglo = codeUnit("d");
  // El bloque ya cerró su initiative: el planner pone la unit de seguimiento donde decida.
  const destino = await addAuthorizedWorkItem({ project: root, goal: "Arreglar la suite del proyecto que ya fallaba",
    kind: "code", risk: "medium", readSet: arreglo.scope.read_paths, writeSet: arreglo.scope.write_paths, acceptance: arreglo.acceptance.checks,
    tests: [arreglo.acceptance.test_command], codeUnit: arreglo, assignedRole: "developer" });
  await createFinding({ project: root, id: units[0], findingId: seguimiento.id, classification: "RELATED-FOLLOW-UP", summary: "La suite ya fallaba sin el bloque",
    causality: "La validación suite falla en la base, antes del bloque", paths: ["src/a/base.mjs"], evidence: ["src/a/base.mjs"], targetId: destino.id });
  assert.equal((await nextAction({ project: root })).blockers.some((entry) => entry.code === "BLOCK-FOLLOW-UP"), false);
});

test("una categoría que el riesgo exige sin validación no detiene el bloque: el planner la encauza y registrarla la cierra", async (t) => {
  const { root, units } = await bloque(t, "categoria-falta", { risk: "high" });
  await conValidaciones(root, [{ id: "suite", category: "unit", scope: ".", command: SUITE }]);
  for (const unit of units) await entregar(root, unit, units);
  const resultado = await auditarConSuite(root, units, ejecutorDeSuite());
  assert.equal(resultado.verdict, "PASS", "la categoría que falta no detiene el bloque");
  assert.deepEqual(resultado.follow_ups.map(({ kind, category, units: exigen }) => [kind, category, exigen]), [["missing-validation", "integration", [...units].sort()]]);
  const aviso = (await nextAction({ project: root })).blockers.find((entry) => entry.code === "BLOCK-FOLLOW-UP");
  assert.match(aviso.detail, /exige una validación integration/);
  await conValidaciones(root, [{ id: "suite", category: "unit", scope: ".", command: SUITE }, { id: "integracion", category: "integration", scope: ".", command: INTEGRACION }]);
  assert.equal((await nextAction({ project: root })).blockers.some((entry) => entry.code === "BLOCK-FOLLOW-UP"), false);
});

test("auditada sola (hasta U1), la suite que falla es un FAIL de esa unit y la categoría que falta abre seguimiento en su bloque", async (t) => {
  const { root, units } = await bloque(t, "suite-por-unit", { audit: null, risk: "high" });
  const [a] = units;
  await conValidaciones(root, [{ id: "suite", category: "unit", scope: ".", command: SUITE }]);
  await entregar(root, a, units);
  const ejecutor = ejecutorDeSuite([SUITE]);
  const actor = await auditorDeUnit(root, a);
  const fallo = await auditRound({ project: root, id: a, agentId: AUDITOR, ...actor, checkResults: [PASS_CHECK], runCommand: ejecutor.run });
  const audit = fallo.rounds[0].audit;
  assert.equal(audit.result, "FAIL");
  assert.ok(audit.failures.some((failure) => failure.check === "validación suite (unit) del proyecto"));
  assert.deepEqual(audit.missing_validations, [{ category: "integration", units: [a] }]);
  assert.deepEqual(ejecutor.corridas, [SUITE]);
  const aviso = (await nextAction({ project: root })).blockers.find((entry) => entry.code === "BLOCK-FOLLOW-UP");
  assert.equal(aviso.block, BLOCK);
});

// --- H3 (9.0.0): un comando que falla con lo instalado distinto del lockfile no es del candidato ---

const instalado = (version) => ({ name: "app", lockfileVersion: 3, packages: { "node_modules/left-pad": { version } } });
/** Un proyecto npm cuyo lockfile fija left-pad 1.3.0 y que tiene instalado 1.1.0; node_modules fuera de git. */
const CON_DERIVA = { ".git/info/exclude": "node_modules/\n", "package.json": { name: "app", dependencies: { "left-pad": "^1.3.0" } },
  "package-lock.json": { name: "app", lockfileVersion: 3, packages: { "": { name: "app" }, "node_modules/left-pad": { version: "1.3.0" } } },
  "node_modules/.package-lock.json": instalado("1.1.0") };
const instalar = (root, version = "1.3.0") => writeFile(join(root, "node_modules", ".package-lock.json"), JSON.stringify(instalado(version)), "utf8");
const SIN_LEFT_PAD = { exitCode: 1, stderr: "Error: Cannot find module 'left-pad'" };

test("en el bloque, una aceptación que falla con deriva no tiene culpable: next da la instalación e, instalado, el bloque se audita", async (t) => {
  const { root, units } = await bloque(t, "deriva-aceptacion", { archivos: CON_DERIVA });
  for (const unit of units) await entregar(root, unit, units);
  const parado = await auditBlock({ project: root, block: BLOCK, agentId: AUDITOR, ...await auditorDelBloque(root, units),
    checkResults: await checksDelBloque(root, units), runCommand: ejecuta(SIN_LEFT_PAD) });
  assert.deepEqual([parado.verdict, parado.blocked_by, parado.culprits], ["BLOCKED", "dependencies", []]);
  assert.deepEqual(parado.dependency_drift.map(({ command, changed }) => [command, changed]),
    [["npm install", [{ name: "left-pad", locked: "1.3.0", installed: "1.1.0" }]]]);
  for (const unit of units) {
    const run = await readCodeRun(root, unit);
    assert.deepEqual([run.state, run.round, run.rounds[0].audit], ["AUDITING", 1, null], `${unit} no gasta ronda ni recibe veredicto`);
  }
  assert.deepEqual(await claimsDelBloque(root), [], "el auditor soltó el bloque");
  assert.equal((await blockAuditState(root, BLOCK)).ready, "install");
  const paso = (await nextAction({ project: root })).next;
  assert.equal(paso.command, "npm install");
  assert.match(paso.why, /left-pad 1\.1\.0 \(fija 1\.3\.0\).*ninguna unit gastó ronda/);

  const actor = await auditorDelBloque(root, units);
  await assert.rejects(auditBlock({ project: root, block: BLOCK, agentId: AUDITOR, ...actor, checkResults: await checksDelBloque(root), runCommand: ejecuta() }),
    /BLOCK-AWAITS-INSTALL: .*instala con npm install/);
  await instalar(root);
  assert.equal((await blockAuditState(root, BLOCK)).ready, "audit", "instalar basta: la deriva se vuelve a medir");
  const resultado = await auditBlock({ project: root, block: BLOCK, agentId: AUDITOR, ...actor, checkResults: await checksDelBloque(root), runCommand: ejecuta() });
  assert.equal(resultado.verdict, "PASS");
  for (const unit of units) assert.equal((await getWorkItem(root, unit)).item.status, "DONE");
});

test("la suite que falla con deriva tampoco llama al debugger, y el diagnóstico pendiente sigue valiendo tras instalar", async (t) => {
  const { root, units } = await bloque(t, "deriva-suite", { archivos: CON_DERIVA });
  const b = units[1];
  await conValidaciones(root, [{ id: "suite", category: "unit", scope: ".", command: SUITE }]);
  await instalar(root);
  for (const unit of units) await entregar(root, unit, units);
  await auditarConSuite(root, units, ejecutorDeSuite([SUITE]));
  await diagnoseBlock({ project: root, block: BLOCK, ...await debuggerDelBloque(root, units), diagnosis: DIAGNOSIS, culprit: b });
  await instalar(root, "1.1.0");
  const parado = await auditarConSuite(root, units, ejecutorDeSuite([SUITE]));
  assert.deepEqual([parado.verdict, parado.blocked_by], ["BLOCKED", "dependencies"], "la aceptación pasó con deriva; la suite falló con ella");
  assert.equal((await blockAuditState(root, BLOCK)).ready, "install", "no espera al debugger");
  await instalar(root);
  const resultado = await auditarConSuite(root, units, ejecutorDeSuite([SUITE]));
  assert.deepEqual([resultado.verdict, resultado.culprits], ["FAIL", [b]], "el diagnóstico de antes de la deriva se aplica");
});

test("con deriva y todo en verde el bloque pasa, y la deriva queda dicha en sus comandos", async (t) => {
  const { root, units } = await bloque(t, "deriva-verde", { archivos: CON_DERIVA });
  for (const unit of units) await entregar(root, unit, units);
  const resultado = await auditarBloque(root, units);
  assert.equal(resultado.verdict, "PASS");
  const [comando] = (await readCodeRun(root, units[0])).rounds[0].audit.commands;
  assert.deepEqual(comando.dependency_drift.map((entry) => entry.command), ["npm install"]);
});

test("auditada sola (hasta U1), la aceptación o la suite que fallan con deriva son INFRASTRUCTURE con la instalación como recuperación", async (t) => {
  const { root, units } = await bloque(t, "deriva-por-unit", { audit: null, archivos: CON_DERIVA });
  const [a, b] = units;
  await entregar(root, a, units);
  const aceptacion = (await auditRound({ project: root, id: a, agentId: AUDITOR, ...await auditorDeUnit(root, a), checkResults: [FAIL_CHECK],
    runCommand: ejecuta(SIN_LEFT_PAD) })).rounds[0].audit;
  await conValidaciones(root, [{ id: "suite", category: "unit", scope: ".", command: SUITE }]);
  await entregar(root, b, units);
  const suite = (await auditRound({ project: root, id: b, agentId: AUDITOR, ...await auditorDeUnit(root, b), checkResults: [PASS_CHECK],
    runCommand: ejecutorDeSuite([SUITE]).run })).rounds[0].audit;
  for (const audit of [aceptacion, suite]) {
    assert.deepEqual([audit.result, audit.classification.class, audit.recovery.commands, audit.recovery.consumes_round],
      ["BLOCKED", "INFRASTRUCTURE", ["npm install"], false]);
    assert.match(audit.classification.basis, /package-lock\.json \(npm\).*hasta instalar/);
    assert.equal(audit.dependency_drift[0].command, "npm install");
  }
});
