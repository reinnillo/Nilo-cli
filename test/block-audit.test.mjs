import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { unitFile } from "#work/unit-ref";
import { claimBlock, claimWorkItem, listClaims, releaseBlockClaim, releaseClaim } from "#work/claims";
import { getWorkItem } from "#work/work-items";
import { createDelegation, startAgentSession } from "./support/simulated-delegation.mjs";
import { liveLeases, releaseLease } from "#agents/relay-state";
import { completeUnitDelegations } from "#agents/delegation-store";
import { developerBrief, openDebuggingTask, readCodeRun, recordDebuggerRound, recordDeveloperRound, startCodeRun } from "#execution/code-run";
import { nextAction } from "#work/next";
import { roleBrief } from "#agents/briefs";
import { checkCliCommand } from "#cli/arguments";
import { acceptBlock, auditBlock, diagnoseBlock, blockCheckTemplate } from "#execution/block-audit";
import { launchBlockRun, superviseBlockRun } from "#execution/block-run";
import { commitsApart, readBlockRecord } from "#work/block-record";
import { blockAuditState, unitsJudgedBy } from "#work/block-state";
import { removeWorkUnit } from "#work/work-remove";
import { auditCategories, auditValidationPlan } from "#quality/audit-validations";
import { createFinding, listFindings, resolveFinding, verifyFindings } from "#governance/findings";
import { CODE_UNIT, DIAGNOSIS, FAIL_CHECK, PASS_CHECK, auditarPlan, delegar, ejecuta, gitIn } from "./support/code-cycle.mjs";
import { addAuthorizedWorkItem, planningSession, updateAuthorizedUnit } from "./support/planning.mjs";
import { createBaseSnapshot } from "#core/snapshot";
import { scmFor } from "#core/scm";

/**
 * La auditoría de lo que entrega un bloque (8.1.0, #84), la única de código
 * desde 9.0.0 (U1).
 *
 * Los developers de un bloque trabajan en paralelo; cada entrega se juzga en
 * cuanto está lista (VF2, 1.7.0) y su PASS la commitea y la cierra, un FAIL
 * devuelve al developer sólo la unit culpable, y con la última el bloque se
 * comprueba junto. No hay modo que declarar ni vía por unit.
 */

process.env.NILO_HOME = join(tmpdir(), `nilo-home-block-audit-${process.pid}`);

const INITIATIVE = "bloque-entero";
const BLOCK = `${INITIATIVE}/B-000`;
const LETRAS = ["a", "b", "c"];
const AUDITOR = "aud-bloque";

const DESARROLLO = { phaseTitle: "Construcción", phaseKind: "desarrollo", phaseDeliverable: "Los helpers construidos",
  phaseExitCriteria: "Sus units están en DONE" };

function codeUnit(letra) {
  const area = `src/${letra}/**`;
  return { ...CODE_UNIT, title: `Construir el helper ${letra}`,
    scope: { read_paths: [area], write_paths: [area], forbidden_paths: [], max_files_changed: 5 },
    implementation_guidance: { ...CODE_UNIT.implementation_guidance, references: [`src/${letra}/base.mjs`] } };
}

/** Un proyecto con un bloque de tres units de código con write-sets disjuntos. */
async function bloque(t, name, { risk = "medium", archivos = {}, scm = "git", aceptacion = null } = {}) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-block-audit-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, name);
  for (const letra of LETRAS) await mkdir(join(created, "src", letra), { recursive: true });
  // Sin git, la base es la instantánea que se toma abajo, con los ficheros ya escritos.
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Bloque entero", scm }), { baseline: false });
  const configPath = join(created, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.quality.validations = ["unit", "integration", "build"].map((category) => ({ id: category, category, scope: "src", command: "node --version" }));
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  const root = await resolveProject(created);
  const units = [];
  for (const [index, letra] of LETRAS.entries()) {
    const placement = index === 0 ? { ...DESARROLLO, blockTitle: "Helpers del bloque", blockScope: ["src/**"] }
      : { phase: "P-000", block: "B-000" };
    const unit = codeUnit(letra);
    if (aceptacion) unit.acceptance = { ...unit.acceptance, test_command: aceptacion(letra) };
    const item = await addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, goal: `Construir el helper ${letra} de forma verificable`,
      kind: "code", risk, readSet: unit.scope.read_paths, writeSet: unit.scope.write_paths, acceptance: unit.acceptance.checks,
      tests: [unit.acceptance.test_command], codeUnit: unit, assignedRole: "developer", ...placement });
    units.push(item.id);
    await writeFile(join(root, "src", letra, "base.mjs"), `export const ${letra} = 0;\n`, "utf8");
  }
  if (scm === "none") {
    await createBaseSnapshot(root);
    return { root, units };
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

test("claim --block da un solo claim_id de auditor a todas las units del bloque, y se suelta entero", async (t) => {
  const { root, units } = await bloque(t, "claim-bloque");
  for (const unit of units) await entregar(root, unit, units);
  const tomado = await claimBlock({ project: root, block: BLOCK, owner: AUDITOR, role: "auditor" });
  assert.deepEqual(tomado.work_item_ids, units);
  const claims = await claimsDelBloque(root);
  assert.deepEqual(claims.map((claim) => claim.work_item_id).sort(), [...units].sort());
  assert.ok(claims.every((claim) => claim.claim_id === tomado.claim_id && claim.owner === AUDITOR && claim.role === "auditor"));
  await releaseBlockClaim({ project: root, block: BLOCK, claimId: tomado.claim_id, owner: AUDITOR });
  assert.deepEqual(await claimsDelBloque(root), []);
});

test("claim --block toma sólo lo entregado, y es todo o nada: un auditor que entregó parte no toma ninguna", async (t) => {
  const { root, units } = await bloque(t, "claim-todo-o-nada");
  await assert.rejects(claimBlock({ project: root, block: BLOCK, owner: AUDITOR, role: "auditor" }), /BLOCK-CLAIM-EMPTY/);
  await entregar(root, units[0], units);
  await entregar(root, units[1], units);
  const parte = await claimBlock({ project: root, block: BLOCK, owner: AUDITOR, role: "auditor" });
  assert.deepEqual(parte.work_item_ids, units.slice(0, 2), "la que sigue en desarrollo no entra");
  await releaseBlockClaim({ project: root, block: BLOCK, claimId: parte.claim_id, owner: AUDITOR });
  await entregar(root, units[2], units, { developer: AUDITOR });
  await assert.rejects(claimBlock({ project: root, block: BLOCK, owner: AUDITOR, role: "auditor" }),
    new RegExp(`BLOCK-CLAIM-REFUSED: ${AUDITOR} no puede tomar lo entregado de ${BLOCK}[\\s\\S]*${units[2].replace("/", "\\/")}: AUDITOR-NOT-INDEPENDENT`));
  assert.deepEqual(await listClaims(root), []);
  await assert.rejects(claimBlock({ project: root, block: BLOCK, owner: "dev-x", role: "developer" }), /BLOCK-CLAIM-ROLE/);
});

// VF2 (1.7.0): una entrega se juzga sin esperar a sus hermanas, sea cual sea su estado; una unit general no cuenta.
test("una unit entregada se puede juzgar con su hermana de código en cualquier estado, y una unit general del bloque no cuenta", async (t) => {
  const { root, units } = await bloque(t, "sin-esperar-hermanas");
  const [a, b, c] = units;
  await entregar(root, a, units);
  await entregar(root, c, units);
  const lista = async (estado) => {
    const state = await blockAuditState(root, BLOCK);
    assert.deepEqual([state.ready, state.judgeable.acceptance, state.working], ["audit", [a, c], [b]], `con ${b} ${estado}`);
  };
  await lista("sin run");
  await startCodeRun({ project: root, workItemId: b });
  await lista("con el run abierto, sin claim");
  const claim = await claimWorkItem({ project: root, id: b, owner: "dev-b", role: "developer", ttlSeconds: 900 });
  await lista("en desarrollo");
  await releaseClaim({ project: root, id: b, claimId: claim.claim_id, owner: "dev-b" });
  await entregar(root, b, units);
  assert.deepEqual((await blockAuditState(root, BLOCK)).judgeable, { acceptance: units, auditor: [] });

  // Un árbol anterior al estándar de fases puede tener una unit general en un bloque de código: no es del juicio del bloque.
  const general = await addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, goal: "Anotar lo que aprendió el bloque",
    kind: "general", risk: "low", readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["Quedan anotadas"], tests: ["node --version"],
    assignedRole: "orchestrator" });
  const treePath = join(harnessPaths(root).queue, INITIATIVE, "initiative.json");
  const tree = JSON.parse(await readFile(treePath, "utf8"));
  const nodos = tree.phases.flatMap((phase) => phase.blocks);
  const origen = nodos.find((block) => block.units.some((unit) => unit.work_item_id === general.id));
  const nodo = origen.units.find((unit) => unit.work_item_id === general.id);
  origen.units = origen.units.filter((unit) => unit !== nodo);
  nodos.find((block) => block.id === BLOCK.split("/")[1]).units.push(nodo);
  await writeFile(treePath, JSON.stringify(tree, null, 2), "utf8");
  const state = await blockAuditState(root, BLOCK);
  assert.deepEqual([state.ready, state.units.map((entry) => entry.unit).sort()], ["audit", [...units].sort()], "la general no cuenta");
  const tomado = await claimBlock({ project: root, block: BLOCK, owner: AUDITOR, role: "auditor" });
  assert.deepEqual([...tomado.work_item_ids].sort(), [...units].sort(), "el auditor toma sólo las de código");
});

// U1 (9.0.0): no hay vía por unit; el auditor de código toma el bloque.
test("un auditor no toma una unit de código sola: el error da el comando del bloque", async (t) => {
  const { root, units } = await bloque(t, "claim-por-unit");
  for (const unit of units) await entregar(root, unit, units);
  for (const unit of units) {
    await assert.rejects(claimWorkItem({ project: root, id: unit, owner: AUDITOR, role: "auditor", ttlSeconds: 900 }),
      new RegExp(`^Error: CLAIM-AUDIT-BY-BLOCK: ${unit.replace("/", "\\/")} es de código y se audita con su bloque: nilo claim --block ${BLOCK.replace("/", "\\/")} --owner ${AUDITOR} --role auditor$`));
  }
  assert.deepEqual(await listClaims(root), []);
  // Tampoco se delega sola: el subagente no podría reclamarla.
  const session = await startAgentSession({ project: root, provider: "claude", workItemId: units[0] });
  await assert.rejects(createDelegation({ project: root, sessionId: session.session_id, id: units[0], role: "auditor", agentId: AUDITOR,
    objective: "Auditar la unit sola" }),
  new RegExp(`DELEGATION-AUDIT-BY-BLOCK: .*nilo delegation:add --session-id ${session.session_id} --block ${BLOCK.replace("/", ".")} --role auditor`));
});

test("la delegación del bloque cubre sus units, pide reclamar el bloque y se completa al cerrar la última", async (t) => {
  const { root, units } = await bloque(t, "delegacion-bloque");
  const session = await startAgentSession({ project: root, provider: "claude", workItemId: units[0] });
  const objective = "Auditar el bloque entero contra la unión de write-sets";
  await assert.rejects(createDelegation({ project: root, sessionId: session.session_id, block: BLOCK, role: "auditor", agentId: AUDITOR, objective }),
    /BLOCK-CLAIM-EMPTY/, "sin nada entregado no hay qué auditar");
  for (const unit of units) await entregar(root, unit, units);
  await assert.rejects(createDelegation({ project: root, sessionId: session.session_id, block: BLOCK, role: "developer", agentId: "dev-a",
    objective }), /DELEGATION-BLOCK-ROLE/);
  const delegacion = await createDelegation({ project: root, sessionId: session.session_id, block: BLOCK, role: "auditor", agentId: AUDITOR,
    objective });
  assert.equal(delegacion.block, BLOCK);
  assert.equal(delegacion.work_item_id, null);
  assert.deepEqual(delegacion.work_item_ids, units);
  assert.deepEqual(delegacion.write_set, ["src/a/**", "src/b/**", "src/c/**"]);
  assert.match(delegacion.launch_prompt, new RegExp(`nilo claim --block ${BLOCK} --owner ${AUDITOR} --role auditor`));
  for (const unit of units) assert.match(delegacion.launch_prompt, new RegExp(`nilo brief --role auditor --id ${unit}`));

  const path = join(harnessPaths(root).runtime, "agents", "delegations", `${delegacion.delegation_id}.json`);
  const estado = async () => JSON.parse(await readFile(path, "utf8")).status;
  const cerradas = async () => (await completeUnitDelegations({ project: root, id: units[0] })).filter((entry) => entry.delegation_id === delegacion.delegation_id);
  assert.deepEqual(await cerradas(), [], "quedan units del bloque sin cerrar");
  assert.equal(await estado(), "DISPATCHED");
  for (const unit of units.slice(1)) {
    const { path: unitPath, item } = await getWorkItem(root, unit);
    await writeFile(unitPath, `${JSON.stringify({ ...item, status: "DONE" }, null, 2)}\n`, "utf8");
  }
  // Una que quedó de otro trabajo ya cerrado se cierra con la primera unit que termina; la de uno abierto, no (VA1, 1.8.2).
  const suelta = (id, unit) => writeFile(join(path, "..", `${id}.json`), JSON.stringify({ delegation_id: id, to_role: "developer", agent_id: "dev-x", work_item_id: unit, status: "DISPATCHED" }));
  await suelta("olvidada", units[1]);
  await suelta("sin-unit", "nadie/U-009");
  assert.equal((await cerradas()).length, 1, "la última unit del bloque la cierra");
  assert.equal(await estado(), "COMPLETED");
  const resto = async (id) => JSON.parse(await readFile(join(path, "..", `${id}.json`), "utf8"));
  assert.equal((await resto("olvidada")).status, "COMPLETED");
  assert.match((await resto("olvidada")).evidence[0], /ya estaba cerrado/);
  assert.equal((await resto("sin-unit")).status, "DISPATCHED", "de una unit que no se encuentra no se sabe");
});

// B3 — un auditor juzga el bloque entero; un FAIL devuelve sólo la culpable.

/** La delegación del bloque y su claim, como los tomaría el subagente auditor. */
async function auditorDelBloque(root, units, auditor = AUDITOR) {
  const session = await startAgentSession({ project: root, provider: "claude" });
  const delegacion = await createDelegation({ project: root, sessionId: session.session_id, block: BLOCK, role: "auditor", agentId: auditor,
    objective: "Auditar el bloque entero contra la unión de write-sets" });
  const claim = await claimBlock({ project: root, block: BLOCK, owner: auditor, role: "auditor" });
  return { delegationId: delegacion.delegation_id, claimId: claim.claim_id };
}

/** Los checks de cada unit que juzga el auditor, en PASS salvo las que se nombran. */
async function checksDelBloque(root, fallan = []) {
  return unitsJudgedBy(await blockAuditState(root, BLOCK), "auditor").map((unit) => ({ unit, ...(fallan.includes(unit) ? FAIL_CHECK : PASS_CHECK) }));
}

async function auditarBloque(root, units, { fallan = [], auditor = AUDITOR } = {}) {
  const actor = await auditorDelBloque(root, units, auditor);
  return auditBlock({ project: root, block: BLOCK, agentId: auditor, ...actor, checkResults: await checksDelBloque(root, fallan), runCommand: ejecuta() });
}

test("code:block:audit no audita un bloque sin entregas, y valida los checks de todas antes de ejecutar nada", async (t) => {
  const { root, units } = await bloque(t, "auditoria-incompleta");
  await assert.rejects(auditBlock({ project: root, block: BLOCK, agentId: AUDITOR, claimId: "x", delegationId: "y", checkResults: [] }),
    new RegExp(`BLOCK-NOT-READY: ${BLOCK} no tiene ninguna entrega que juzgar todavía; falta: ${units[0]} \\(sin run\\)`));
  for (const unit of units) await entregar(root, unit, units);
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

test("un FAIL devuelve sólo la unit culpable, nombrada en sus hallazgos, y las demás se cierran sin esperarla", async (t) => {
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
    assert.deepEqual([run.state, run.round, run.rounds[0].audit.result], ["COMPLETED", 1, "PASS"], `${unit} se cierra`);
    assert.equal((await getWorkItem(root, unit)).item.status, "DONE");
  }
  assert.deepEqual(await listClaims(root), [], "el auditor suelta el bloque: la culpable es del developer");
  const registro = async (resultado) => JSON.parse(await readFile(join(root, resultado.record), "utf8")).entries.map((audit) => [audit.kind, audit.verdict, audit.culprits, audit.joint ?? null]);
  assert.deepEqual((await registro(primera)).map((entry) => entry.slice(0, 3)), [["audit", "FAIL", [b]]]);
  await assert.rejects(auditBlock({ project: root, block: BLOCK, agentId: AUDITOR, claimId: "x", delegationId: "y", checkResults: [] }),
    new RegExp(`BLOCK-NOT-READY: .*falta: ${b} \\(DEVELOPING\\)`));

  await entregar(root, b, units, { contenido: 2 });
  const segunda = await auditarBloque(root, units);
  assert.equal(segunda.verdict, "PASS");
  assert.equal((await registro(segunda)).at(-1)[3], true, "la última lleva la comprobación conjunta");
  for (const unit of units) assert.equal((await getWorkItem(root, unit)).item.status, "DONE", `${unit} está cerrada`);
});

test("una unit de código no se audita sola, ni cuando el debugger la devuelve a auditoría", async (t) => {
  const { root, units } = await bloque(t, "auditoria-sola");
  for (const unit of units) await entregar(root, unit, units);
  const [a, b] = units;
  const auditarSola = async (unit) => {
    await assert.rejects(claimWorkItem({ project: root, id: unit, owner: "aud-suelto", role: "auditor", ttlSeconds: 900 }),
      new RegExp(`CLAIM-AUDIT-BY-BLOCK: ${unit.replace("/", "\\/")} es de código y se audita con su bloque`));
  };
  await auditarSola(a);
  // La culpable agota su presupuesto y escala: el debugger la devuelve a la auditoría del bloque.
  await auditarBloque(root, units, { fallan: [b] });
  await entregar(root, b, units, { contenido: 2 });
  await auditarBloque(root, units, { fallan: [b] });
  await entregar(root, b, units, { contenido: 3 });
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
  assert.deepEqual([estado.awaiting, [...estado.judged].sort()], [[b], units.filter((unit) => unit !== b).sort()]);
  await releaseClaim({ project: root, id: b, claimId: debugger_.claim_id, owner: debugger_.owner });
  await auditarSola(b);
});

// B4 / U2 (9.0.0) — con el bloque en PASS, un commit por unit con lo de su reserva, y todas sus units en DONE.

const RUTAS = ["src/a/helper.mjs", "src/b/helper.mjs", "src/c/helper.mjs"];

/** Los commits desde la base, del más antiguo al más nuevo: asunto, cuerpo y rutas. */
function commitsDesde(root, base) {
  const shas = gitIn(root, ["rev-list", "--reverse", `${base}..HEAD`]).split("\n").filter(Boolean);
  return shas.map((sha) => ({ sha, subject: gitIn(root, ["log", "-1", "--format=%s", sha]), body: gitIn(root, ["log", "-1", "--format=%b", sha]),
    paths: gitIn(root, ["show", "--name-only", "--format=", sha]).split("\n").filter(Boolean).sort() }));
}

test("con el bloque en PASS, Nilo hace un commit por unit con lo de su reserva y su objetivo, y las cierra todas", async (t) => {
  const { root, units } = await bloque(t, "commit-bloque");
  const base = gitIn(root, ["rev-parse", "HEAD"]);
  for (const unit of units) await entregar(root, unit, units);
  // Lo de otro dueño en el árbol no entra en ningún commit.
  await writeFile(join(root, "NOTAS.md"), "apuntes del propietario\n", "utf8");
  const auditado = await auditarBloque(root, units);
  assert.equal(auditado.verdict, "PASS");
  const commits = commitsDesde(root, base);
  assert.deepEqual(commits.map((commit) => commit.paths), RUTAS.map((path) => [path]), "un commit por unit, con sus rutas, en el orden del bloque");
  for (const [index, unit] of units.entries()) {
    const { item } = await getWorkItem(root, unit);
    assert.equal(commits[index].subject, `feat: ${item.goal}`);
    assert.match(commits[index].body, new RegExp(`^Unit ${unit.replace("/", ".")} del bloque ${BLOCK.replace("/", ".")}, aprobada por ${AUDITOR}\\.`));
    assert.deepEqual(auditado.commits[unit], { sha: commits[index].sha, paths: [RUTAS[index]] });
    const run = await readCodeRun(root, unit);
    assert.equal(run.state, "COMPLETED");
    assert.deepEqual(run.rounds[0].audit.unit_commit, { sha: commits[index].sha, paths: [RUTAS[index]] }, `${unit}: su PASS nombra su commit`);
    assert.equal(item.status, "DONE", `${unit} se cierra con el PASS del bloque`);
  }
  assert.match(gitIn(root, ["status", "--porcelain"]), /\?\? NOTAS\.md/, "lo ajeno sigue sin commitear");
  const registro = JSON.parse(await readFile(join(root, auditado.record), "utf8"));
  assert.deepEqual(registro.entries.map((audit) => [audit.kind, audit.verdict, audit.commits]),
    [["audit", "PASS", Object.fromEntries(units.map((unit, index) => [unit, commits[index].sha]))]]);
  assert.deepEqual(await claimsDelBloque(root), [], "con las units en DONE el auditor suelta el bloque");
});

/** Un pre-commit que rechaza el commit que contiene alguna de `rutas`, con su salida; sin rutas, rechaza todos. */
async function hookQueRechaza(root, rutas) {
  const hook = join(root, ".git", "hooks", "pre-commit");
  const condicion = rutas.length ? `git diff --cached --name-only | grep -q -e ${rutas.map((ruta) => `'${ruta}'`).join(" -e ")}` : "true";
  await writeFile(hook, `#!/bin/sh\nif ${condicion}; then echo "hook: lint rechaza el helper" >&2; exit 1; fi\nexit 0\n`, { encoding: "utf8", mode: 0o755 });
  return hook;
}

// U2 (9.0.0): el rechazo de un hook es un FAIL de esa unit, en cualquier posición del bloque; las demás se commitean.
for (const rechazadas of [[0], [1], [2], [0, 1, 2]]) {
  test(`un hook que rechaza el commit de las units ${rechazadas.join(", ")} las devuelve con su salida y commitea las demás`, async (t) => {
    const { root, units } = await bloque(t, `commit-rechazo-${rechazadas.join("")}`);
    const base = gitIn(root, ["rev-parse", "HEAD"]);
    for (const unit of units) await entregar(root, unit, units);
    await hookQueRechaza(root, rechazadas.length === units.length ? [] : rechazadas.map((index) => RUTAS[index]));
    const auditado = await auditarBloque(root, units);
    const culpables = rechazadas.map((index) => units[index]);
    assert.deepEqual([auditado.verdict, auditado.culprits], ["FAIL", culpables]);
    const commits = commitsDesde(root, base);
    const aceptadas = units.filter((unit) => !culpables.includes(unit));
    assert.deepEqual(commits.map((commit) => commit.paths), aceptadas.map((unit) => [RUTAS[units.indexOf(unit)]]));
    for (const unit of aceptadas) {
      assert.equal((await getWorkItem(root, unit)).item.status, "DONE", `${unit} se commitea y se cierra`);
      assert.equal((await readCodeRun(root, unit)).rounds[0].audit.block?.held, undefined, `${unit} no queda retenida por la culpable`);
    }
    for (const unit of culpables) {
      const run = await readCodeRun(root, unit);
      assert.deepEqual([run.state, run.round], ["DEVELOPING", 2], `${unit} vuelve a su developer con la ronda que cuesta`);
      const fallo = run.rounds[0].audit.failures.find((failure) => failure.check === "commit de la unit");
      assert.match(fallo.observed, /hook: lint rechaza el helper/, "el hallazgo lleva la salida del hook");
      assert.ok(auditado.findings.some((finding) => finding.unit === unit && finding.check === "commit de la unit"));
      assert.equal(auditado.commits[unit].rejected, true);
    }
    assert.equal(gitIn(root, ["diff", "--cached", "--name-only"]), "", "lo rechazado sale del índice");
    const pendiente = gitIn(root, ["status", "--porcelain", "--", "src"]);
    for (const unit of culpables) assert.match(pendiente, new RegExp(RUTAS[units.indexOf(unit)]), `lo de ${unit} sigue en el árbol`);
  });
}

// Sin identidad de git no commitea ninguna unit: no es culpa de ninguna, así que no se registra nada.
test("sin identidad de git no se registra ningún veredicto y, configurada, repetir la auditoría lo cierra", async (t) => {
  const { root, units } = await bloque(t, "commit-sin-identidad");
  const base = gitIn(root, ["rev-parse", "HEAD"]);
  for (const unit of units) await entregar(root, unit, units);
  const global = join(root, "..", "gitconfig-vacio");
  await writeFile(global, "", "utf8");
  const antes = { global: process.env.GIT_CONFIG_GLOBAL, system: process.env.GIT_CONFIG_NOSYSTEM };
  process.env.GIT_CONFIG_GLOBAL = global; process.env.GIT_CONFIG_NOSYSTEM = "1";
  t.after(() => {
    for (const [key, value] of [["GIT_CONFIG_GLOBAL", antes.global], ["GIT_CONFIG_NOSYSTEM", antes.system]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  gitIn(root, ["config", "--unset", "user.email"]); gitIn(root, ["config", "--unset", "user.name"]);
  gitIn(root, ["config", "user.useConfigOnly", "true"]);
  await assert.rejects(auditarBloque(root, units), /^Error: BLOCK-COMMIT-FAILED: git no tiene identidad para commitear el bloque .* no se registró ningún veredicto/);
  assert.equal(gitIn(root, ["rev-parse", "HEAD"]), base, "no hay commit");
  for (const unit of units) {
    assert.equal((await readCodeRun(root, unit)).state, "AUDITING", `${unit} sigue esperando la auditoría`);
    assert.equal((await getWorkItem(root, unit)).item.status, "AWAITING_AUDIT", `${unit} no se cerró sin su commit`);
  }
  assert.equal((await blockAuditState(root, BLOCK)).ready, "audit", "el bloque sigue listo para auditarse");
  gitIn(root, ["config", "user.email", "h@e.invalid"]); gitIn(root, ["config", "user.name", "H"]);
  await releaseBlockClaim({ project: root, block: BLOCK, claimId: (await claimsDelBloque(root))[0].claim_id, owner: AUDITOR });
  const repetido = await auditarBloque(root, units);
  assert.equal(repetido.verdict, "PASS");
  assert.equal(commitsDesde(root, base).length, units.length);
  for (const unit of units) assert.equal((await getWorkItem(root, unit)).item.status, "DONE");
});

// B5 — next conduce el bloque: retiene lo entregado, delega, reclama, audita y cierra.

test("el brief del developer de una unit de bloque le dice que no commitee: el commit lo hace Nilo con su PASS", async (t) => {
  const { root, units } = await bloque(t, "brief-bloque");
  await startCodeRun({ project: root, workItemId: units[0] });
  const { prompt } = await developerBrief({ project: root, id: units[0] });
  assert.match(prompt, new RegExp(`## Bloque\\n- Del bloque ${BLOCK}: tu entrega se juzga al llegar y Nilo la commitea con su PASS\\.`));
  assert.match(prompt, /- No commitees: deja tus cambios en el árbol/);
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
        agentId: flags["agent-id"] === "ID" ? AUDITOR : flags["agent-id"], objective: "Auditar el bloque entero" });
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
      const juzgadas = (await listClaims(root)).filter((claim) => claim.claim_id === flags["claim-id"]).map((claim) => claim.work_item_id);
      const checks = flags["check-results"] ? juzgadas.map((unit) => ({ unit, ...(fallan.includes(unit) && !veces.has(`juicio:${unit}`) ? FAIL_CHECK : PASS_CHECK) })) : undefined;
      for (const unit of juzgadas) veces.set(`juicio:${unit}`, true);
      return auditBlock({ project: root, block: flags.block, agentId: flags["agent-id"], claimId: flags["claim-id"], delegationId: flags["delegation-id"],
        checkResults: checks, runCommand: ejecuta() });
    }
    throw new Error(`el conductor del bloque no sabe ejecutar ${command}`);
  };
}

// Un bloque de riesgo alto lo audita un auditor (A1, 20.0.0); uno por debajo lo cierra su aceptación.
test("next conduce un bloque de principio a fin: cada entrega de riesgo alto pasa por su auditor en cuanto llega, y las tres cierran", async (t) => {
  const { root, units } = await bloque(t, "next-bloque", { risk: "high" });
  const [, b] = units;
  // De riesgo alto, su plan lo audita antes un auditor (AU1, 1.5.0); aquí se prueba el bloque, con el plan auditado.
  await auditarPlan(root, units[0].split("/")[0]);
  const session = await startAgentSession({ project: root, provider: "claude", workItemId: units[0] });
  const ejecutar = conductor(root, units, session, { fallan: [b] });
  const pasos = [];
  for (let paso = 0; paso < 80; paso += 1) {
    const payload = await nextAction({ project: root, sessionId: session.session_id });
    if (!payload.active) break;
    const { command } = payload.next;
    pasos.push({ unit: payload.active.unit_id, status: payload.active.status, command, blocks: payload.blocks ?? null });
    assert.doesNotMatch(command, /code:run:audit|harness:feedback/, `next no audita una unit del bloque por su cuenta: ${command}`);
    assert.equal(checkCliCommand(command.replace(/ (ID|UUID|PATH|OWNER|SESSION|TEXT)(?= |$)/g, " x")).ok, true, `la CLI acepta ${command}`);
    await ejecutar(command);
  }
  for (const unit of units) assert.equal((await getWorkItem(root, unit)).item.status, "DONE", `${unit}: ${JSON.stringify(pasos.slice(-5))}`);
  const auditorias = pasos.filter((entry) => entry.command.startsWith("nilo code:block:audit"));
  assert.deepEqual(auditorias.map((entry) => entry.unit), [units[0], b, b, units[2]], "cada una se audita al llegar; la culpable, otra vez");
  assert.ok(pasos.some((entry) => entry.command.startsWith(`nilo delegation:add --session-id ${session.session_id} --block ${BLOCK} --role auditor`)));
  assert.ok(pasos.some((entry) => entry.command === `nilo claim --block ${BLOCK} --owner ${AUDITOR} --role auditor`));
  const commits = gitIn(root, ["log", "--format=%s", "-n", String(units.length)]).split("\n").reverse();
  const goals = [];
  for (const unit of units) goals.push(`feat: ${(await getWorkItem(root, unit)).item.goal}`);
  assert.deepEqual(commits, goals, "un commit por unit, en el orden del bloque");
});

test("con dos units entregadas y otra sin empezar, next propone cerrar las entregadas y el bloque dice lo que falta", async (t) => {
  const { root, units } = await bloque(t, "next-entregadas");
  const [a, b, c] = units;
  await entregar(root, a, units);
  await entregar(root, c, units);
  const payload = await nextAction({ project: root, observer: true });
  assert.equal(payload.active.unit_id, a);
  assert.match(payload.next.command, new RegExp(`^nilo code:block:accept --block ${BLOCK} `));
  // El bloque en curso dice lo entregado y lo que falta (S1, 9.0.0).
  assert.deepEqual(payload.blocks, [{ block: BLOCK, delivered: [a, c], working: [b], ready: "audit" }]);
});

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
  const session = await startAgentSession({ project: root, provider: "claude" });
  const delegacion = await createDelegation({ project: root, sessionId: session.session_id, block: BLOCK, role: "debugger", agentId: agent,
    objective: "Diagnosticar la suite del bloque" });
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

const conDocker = (() => { try { execFileSync("docker", ["image", "inspect", "alpine:latest"], { stdio: "ignore", timeout: 20_000 }); return true; } catch { return false; } })();
test("con la suite en verde, un contenedor que olvida un fichero para el bloque; uno que no se puede comprobar, no (CM1)", { skip: conDocker ? false : "necesita Docker con la imagen alpine:latest", timeout: 300_000 }, async (t) => {
  const contenedor = (file) => ({ id: "container", category: "container", scope: ".", command: "nilo quality:container --id container", container: { file } });
  const unidad = { id: "suite", category: "unit", scope: ".", command: SUITE };
  // Lo que falta está en la carpeta, sin reservar por ninguna unit: es justo lo que se olvidó guardar.
  const { root, units } = await bloque(t, "contenedor", { archivos: { Dockerfile: "FROM alpine:latest\nCOPY src manifiesto /app/\n", "compose.yml": "services:\n  s:\n    image: alpine:latest\n    privileged: true\n" } });
  await writeFile(join(root, "manifiesto"), "olvidado\n", "utf8");
  await conValidaciones(root, [unidad, contenedor("Dockerfile")]);
  for (const unit of units) await entregar(root, unit, units);
  const parado = await auditarConSuite(root, units, ejecutorDeSuite());
  assert.equal(parado.verdict, "BLOCKED");
  assert.deepEqual(parado.suite.map(({ id, exit_code }) => [id, exit_code]), [["suite", 0], ["container", 1]]);
  const guardado = (await readBlockRecord(root, BLOCK)).entries.at(-1).suite.find((entry) => entry.id === "container");
  assert.match(guardado.stderr, /manifiesto[^]*container-build: no se puede construir Dockerfile con lo que guarda el proyecto$/);
  assert.equal((await blockAuditState(root, BLOCK)).ready, "debug", "lo mira el debugger, como cualquier validación que falla");

  await conValidaciones(root, [unidad, contenedor("compose.yml")]);
  const actor = await debuggerDelBloque(root, units);
  await diagnoseBlock({ project: root, block: BLOCK, ...actor, diagnosis: DIAGNOSIS, culprit: "preexisting" });
  const cerrado = await auditarConSuite(root, units, ejecutorDeSuite());
  assert.equal(cerrado.verdict, "PASS");
  assert.match(cerrado.validations_skipped.find((entry) => entry.id === "container").reason, /no se pudo comprobar: arrancarlo tocaría el equipo: s pide privileged/);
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
  const [{ output_file: salida, ...falla }] = estado.suite_failures;
  assert.deepEqual(falla, { id: "suite", category: "unit", command: SUITE, exit_code: 1 });
  assert.ok(existsSync(join(root, salida)), "code:block:show dice dónde está entera la salida (AM3, 1.8.2)");
  assert.deepEqual(await claimsDelBloque(root), [], "el auditor soltó el bloque");
  // La sesión que delegó la auditoría termina y otra sigue (SS1, 1.8.0): mientras vivía, la initiative era suya.
  for (const { holder } of Object.values(await liveLeases(root))) await releaseLease(root, { holder });
  assert.match((await nextAction({ project: root, sessionId: await planningSession(root) })).next.command, new RegExp(`^nilo delegation:add .*--block ${BLOCK} --role debugger `));
  await assert.rejects(auditarConSuite(root, units, ejecutorDeSuite([SUITE])), /BLOCK-AWAITS-DIAGNOSIS/);

  const debuggerActor = await debuggerDelBloque(root, units);
  assert.match((await nextAction({ project: root, observer: true })).next.command, new RegExp(`^nilo code:block:diagnose --block ${BLOCK} --agent-id dbg-bloque `));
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
  for (const unit of [a, c]) assert.equal((await getWorkItem(root, unit)).item.status, "DONE", `${unit} no era la culpable: se cierra`);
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
  const aviso = (await nextAction({ project: root, observer: true })).blockers.find((entry) => entry.code === "BLOCK-FOLLOW-UP");
  assert.deepEqual([aviso.block, aviso.follow_up], [BLOCK, seguimiento.id]);
  assert.equal(aviso.command, "nilo work:add --from PATH --session-id SESSION");
  assert.match(aviso.why, new RegExp(`encauza ${seguimiento.id}: .*finding:add --finding-id ${seguimiento.id} --classification RELATED-FOLLOW-UP`));

  // El planner crea la unit de seguimiento y la enlaza con un finding con el id del seguimiento.
  await mkdir(join(root, "src", "d"), { recursive: true });
  const arreglo = codeUnit("d");
  // El bloque ya cerró su initiative: el planner pone la unit de seguimiento donde decida.
  const destino = await addAuthorizedWorkItem({ project: root, goal: "Arreglar la suite del proyecto que ya fallaba",
    kind: "code", risk: "medium", readSet: arreglo.scope.read_paths, writeSet: arreglo.scope.write_paths, acceptance: arreglo.acceptance.checks,
    tests: [arreglo.acceptance.test_command], codeUnit: arreglo, assignedRole: "developer" });
  await createFinding({ project: root, id: units[0], findingId: seguimiento.id, classification: "RELATED-FOLLOW-UP", summary: "La suite ya fallaba sin el bloque",
    causality: "La validación suite falla en la base, antes del bloque", paths: ["src/a/base.mjs"], evidence: ["src/a/base.mjs"], targetId: destino.id });
  assert.equal((await nextAction({ project: root, observer: true })).blockers.some((entry) => entry.code === "BLOCK-FOLLOW-UP"), false);
});

test("una categoría que el riesgo exige sin validación no detiene el bloque: el planner la encauza y registrarla la cierra", async (t) => {
  const { root, units } = await bloque(t, "categoria-falta", { risk: "high" });
  await conValidaciones(root, [{ id: "suite", category: "unit", scope: ".", command: SUITE }]);
  for (const unit of units) await entregar(root, unit, units);
  const resultado = await auditarConSuite(root, units, ejecutorDeSuite());
  assert.equal(resultado.verdict, "PASS", "la categoría que falta no detiene el bloque");
  assert.deepEqual(resultado.follow_ups.map(({ kind, category, units: exigen }) => [kind, category, exigen]), [["missing-validation", "integration", [...units].sort()]]);
  const aviso = (await nextAction({ project: root, observer: true })).blockers.find((entry) => entry.code === "BLOCK-FOLLOW-UP");
  assert.match(aviso.detail, /exige una validación integration/);
  await conValidaciones(root, [{ id: "suite", category: "unit", scope: ".", command: SUITE }, { id: "integracion", category: "integration", scope: ".", command: INTEGRACION }]);
  assert.equal((await nextAction({ project: root, observer: true })).blockers.some((entry) => entry.code === "BLOCK-FOLLOW-UP"), false);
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
  const paso = (await nextAction({ project: root, observer: true })).next;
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

// --- U3 (9.0.0): los hallazgos se verifican en la auditoría del bloque y una deuda sin destino abre su seguimiento ---

const DIRECTO = { findingId: "DIRECT-B", classification: "DIRECT-CANDIDATE", summary: "El helper b no valida su entrada",
  causality: "El helper b usa la entrada sin comprobarla antes", paths: ["src/b/helper.mjs"], evidence: ["src/b/helper.mjs"] };
const verificacion = (unit, status) => ({ unit, finding: DIRECTO.findingId, status, observed: "el helper b rechaza la entrada vacía antes de usarla",
  evidence: "src/b/helper.mjs: export const helper con la comprobación de la entrada" });

async function auditarConHallazgo(root, units, { fallan = [], hallazgo = [] } = {}) {
  const actor = await auditorDelBloque(root, units);
  return auditBlock({ project: root, block: BLOCK, agentId: AUDITOR, ...actor, runCommand: ejecuta(),
    checkResults: [...await checksDelBloque(root, fallan), ...hallazgo] });
}

const estadoDe = async (root, unit) => (await listFindings(root, unit)).find(({ finding }) => finding.body.finding_id === DIRECTO.findingId).finding.lifecycle;

test("un DIRECT-CANDIDATE abierto reprueba su unit hasta que la auditoría lo verifica, y sólo el PASS que la cierra lo resuelve", async (t) => {
  const { root, units } = await bloque(t, "hallazgo-directo");
  const [a, b] = units;
  for (const unit of units) await entregar(root, unit, units);
  await createFinding({ project: root, id: b, ...DIRECTO });
  // El brief del auditor nombra lo que tiene que verificar y el check que lo hace.
  const brief = await roleBrief({ project: root, role: "auditor", id: b });
  assert.deepEqual(brief.open_findings.map((entry) => [entry.finding, entry.check.finding, entry.check.unit]), [[DIRECTO.findingId, DIRECTO.findingId, b]]);
  assert.equal((await roleBrief({ project: root, role: "auditor", id: a })).open_findings, undefined);
  // Un check que nombra lo que no es un hallazgo abierto de la unit se rechaza sin ejecutar nada.
  const actor = await auditorDelBloque(root, units);
  await assert.rejects(auditBlock({ project: root, block: BLOCK, agentId: AUDITOR, ...actor, runCommand: ejecuta(),
    checkResults: [...await checksDelBloque(root), { ...verificacion(a, "PASS") }] }),
  /CODE-AUDIT-FINDING-CHECK-INVALID: "DIRECT-B" no es un hallazgo DIRECT-CANDIDATE abierto de/);
  await releaseBlockClaim({ project: root, block: BLOCK, claimId: actor.claimId, owner: AUDITOR });
  // La unit no se resuelve sola: la vía es la auditoría del bloque.
  await assert.rejects(resolveFinding({ project: root, id: b, findingId: DIRECTO.findingId, claimId: "x", owner: AUDITOR, evidence: ["src/b/helper.mjs"] }),
    /FINDING-RESOLVE-BY-BLOCK-AUDIT: .*"finding": "DIRECT-B"/);

  // Verificado, pero lo que b usa no pasa: su PASS queda retenido y no lo resuelve.
  await updateAuthorizedUnit({ project: root, id: b, spec: { depends_on: [a] }, reason: "El helper b se construye sobre el helper a" });
  const retenido = await auditarConHallazgo(root, units, { fallan: [a], hallazgo: [verificacion(b, "PASS")] });
  assert.deepEqual([retenido.verdict, retenido.culprits], ["FAIL", [a]]);
  assert.equal((await estadoDe(root, b)).status, "OPEN");
  await entregar(root, a, units, { contenido: 2 });

  // Sin verificarlo, la unit reprueba.
  const sinVerificar = await auditarConHallazgo(root, units);
  assert.deepEqual([sinVerificar.verdict, sinVerificar.culprits], ["FAIL", [b]]);
  assert.ok(sinVerificar.findings.some((finding) => finding.unit === b && finding.check === "hallazgo DIRECT-B"
    && finding.observed === "sin verificar en esta auditoría"), JSON.stringify(sinVerificar.findings));
  await entregar(root, b, units, { contenido: 2 });

  // Verificado con el bloque en PASS: queda resuelto sobre el commit de la unit, y la unit se cierra.
  const aprobado = await auditarConHallazgo(root, units, { hallazgo: [verificacion(b, "PASS")] });
  assert.equal(aprobado.verdict, "PASS");
  const resuelto = await estadoDe(root, b);
  assert.equal(resuelto.status, "RESOLVED");
  assert.deepEqual(resuelto.resolution.block_audit, { block: BLOCK, observed: verificacion(b).observed, evidence: verificacion(b).evidence });
  assert.equal(resuelto.resolution.resolved_by, AUDITOR);
  // El candidato de la resolución es el árbol con los commits del bloque, y contiene el de la unit.
  assert.equal(resuelto.resolution.candidate.commit_sha, gitIn(root, ["rev-parse", "HEAD"]));
  gitIn(root, ["merge-base", "--is-ancestor", aprobado.commits[b].sha, "HEAD"]);
  assert.equal((await getWorkItem(root, b)).item.status, "DONE");
  const verificado = await verifyFindings(root, b);
  assert.equal(verificado.ok, true, verificado.errors.join("\n"));
});

test("un hallazgo que el auditor verifica en FAIL devuelve la unit con lo que observó", async (t) => {
  const { root, units } = await bloque(t, "hallazgo-fail");
  const b = units[1];
  for (const unit of units) await entregar(root, unit, units);
  await createFinding({ project: root, id: b, ...DIRECTO });
  const auditado = await auditarConHallazgo(root, units, { hallazgo: [verificacion(b, "FAIL")] });
  assert.deepEqual([auditado.verdict, auditado.culprits], ["FAIL", [b]]);
  const fallo = auditado.findings.find((finding) => finding.check === "hallazgo DIRECT-B");
  assert.equal(fallo.observed, verificacion(b).observed);
  assert.equal((await estadoDe(root, b)).status, "OPEN");
});

test("un RELATED-FOLLOW-UP sin unit destino abre un seguimiento del bloque que el planner encauza", async (t) => {
  const { root, units } = await bloque(t, "seguimiento-hallazgo");
  for (const unit of units) await entregar(root, unit, units);
  const deuda = { classification: "RELATED-FOLLOW-UP", summary: "El helper a duplica la normalización de rutas",
    causality: "La normalización ya existe en otro módulo del proyecto", paths: ["src/a/helper.mjs"], evidence: ["src/a/helper.mjs"] };
  const abierto = await createFinding({ project: root, id: units[0], findingId: "DEUDA-A", ...deuda });
  assert.equal(abierto.block, BLOCK);
  assert.equal(abierto.follow_up.kind, "finding");
  assert.match(abierto.next, new RegExp(`finding:add --id ${units[0].replace("/", ".")} --finding-id ${abierto.follow_up.id} .*--target-id UNIT`));
  assert.deepEqual(await listFindings(root, units[0]), [], "sin quien lo asuma no hay hallazgo en la unit");
  const aviso = (await nextAction({ project: root, observer: true })).blockers.find((entry) => entry.code === "BLOCK-FOLLOW-UP");
  assert.deepEqual([aviso.block, aviso.follow_up], [BLOCK, abierto.follow_up.id]);
  assert.match(aviso.detail, /DEUDA-A de .*: El helper a duplica la normalización de rutas/);
  // Repetirlo no abre otro.
  assert.equal((await createFinding({ project: root, id: units[0], findingId: "DEUDA-A", ...deuda })).follow_up.id, abierto.follow_up.id);

  // El planner crea la unit que lo asume y lo enlaza con un finding con el id del seguimiento.
  await mkdir(join(root, "src", "d"), { recursive: true });
  const arreglo = codeUnit("d");
  const destino = await addAuthorizedWorkItem({ project: root, goal: "Unificar la normalización de rutas de los helpers",
    kind: "code", risk: "medium", readSet: arreglo.scope.read_paths, writeSet: arreglo.scope.write_paths, acceptance: arreglo.acceptance.checks,
    tests: [arreglo.acceptance.test_command], codeUnit: arreglo, assignedRole: "developer" });
  await createFinding({ project: root, id: units[0], findingId: abierto.follow_up.id, ...deuda, targetId: destino.id });
  assert.equal((await nextAction({ project: root, observer: true })).blockers.some((entry) => entry.code === "BLOCK-FOLLOW-UP"), false);
});

// --- S4 (12.1.0): sin git (scm.provider none) el bloque se mide, se audita y se cierra igual, con instantáneas ---

test("sin git, con el bloque en PASS Nilo congela una instantánea por unit con lo de su reserva y su objetivo, y las cierra todas", async (t) => {
  const { root, units } = await bloque(t, "sin-git-bloque", { scm: "none" });
  const scm = scmFor(root);
  assert.equal(scm.name, "none");
  const base = await scm.headId();
  for (const unit of units) {
    const entregado = await entregar(root, unit, units);
    assert.deepEqual(entregado.developer?.diff?.changed_paths ?? (await readCodeRun(root, unit)).rounds.at(-1).developer.diff.changed_paths,
      [RUTAS[units.indexOf(unit)]], `${unit}: la entrega es lo de su reserva`);
    assert.equal((await readCodeRun(root, unit)).base_commit, base, `${unit}: el run parte de la instantánea base`);
  }
  await writeFile(join(root, "NOTAS.md"), "apuntes del propietario\n", "utf8");
  const auditado = await auditarBloque(root, units);
  assert.equal(auditado.verdict, "PASS", JSON.stringify(auditado.findings));
  const linaje = (await scm.log(base, "HEAD")).reverse();
  assert.equal(linaje.length, units.length, "una instantánea por unit");
  for (const [index, unit] of units.entries()) {
    const { item } = await getWorkItem(root, unit);
    const { sha, paths } = auditado.commits[unit];
    assert.deepEqual(paths, [RUTAS[index]]);
    assert.ok(linaje[index].startsWith(sha.slice(0, 12)), `${unit}: su instantánea, en el orden del bloque`);
    assert.ok(linaje[index].endsWith(`feat: ${item.goal}`));
    assert.deepEqual((await scm.changedPaths(index ? auditado.commits[units[index - 1]].sha : base, sha)).map((change) => change.path), [RUTAS[index]]);
    assert.deepEqual((await readCodeRun(root, unit)).rounds[0].audit.unit_commit, { sha, paths: [RUTAS[index]] });
    assert.equal(item.status, "DONE", `${unit} se cierra con el PASS del bloque`);
  }
  assert.deepEqual(await scm.workingTreePaths(), ["NOTAS.md"], "lo ajeno sigue sin congelar");
  assert.deepEqual((await scm.changedPaths(base, await scm.headId())).map((change) => change.path).sort(), RUTAS, "las instantáneas se miden entre sí, como los commits");
});

test("sin git, un DIRECT-CANDIDATE se ancla a la instantánea, el PASS del bloque lo resuelve y su evidencia se verifica", async (t) => {
  const { root, units } = await bloque(t, "sin-git-hallazgo", { scm: "none" });
  const b = units[1];
  for (const unit of units) await entregar(root, unit, units);
  await createFinding({ project: root, id: b, ...DIRECTO });
  const sinVerificar = await auditarConHallazgo(root, units);
  assert.deepEqual([sinVerificar.verdict, sinVerificar.culprits], ["FAIL", [b]]);
  await entregar(root, b, units, { contenido: 2 });
  const aprobado = await auditarConHallazgo(root, units, { hallazgo: [verificacion(b, "PASS")] });
  assert.equal(aprobado.verdict, "PASS", JSON.stringify(aprobado.findings));
  const resuelto = await estadoDe(root, b);
  assert.equal(resuelto.status, "RESOLVED");
  assert.equal(resuelto.resolution.candidate.commit_sha, await scmFor(root).headId());
  assert.equal(await scmFor(root).isAncestor(aprobado.commits[b].sha, "HEAD"), true);
  assert.equal((await getWorkItem(root, b)).item.status, "DONE");
  const verificado = await verifyFindings(root, b);
  assert.equal(verificado.ok, true, verificado.errors.join("\n"));
});

// --- S2 (20.1.0): un preexisting con su seguimiento abierto vale para el proyecto ---

/** Un bloque cerrado con la suite diagnosticada preexisting: su seguimiento queda abierto. */
async function conPreexistente(t, name) {
  const { root, units } = await bloque(t, name);
  await conValidaciones(root, [{ id: "suite", category: "unit", scope: ".", command: SUITE }, { id: "otra", category: "unit", scope: ".", command: INTEGRACION }]);
  for (const unit of units) await entregar(root, unit, units);
  await auditarConSuite(root, units, ejecutorDeSuite([SUITE]));
  await diagnoseBlock({ project: root, block: BLOCK, ...await debuggerDelBloque(root, units), diagnosis: DIAGNOSIS, culprit: "preexisting" });
  const [seguimiento] = (await auditarConSuite(root, units, ejecutorDeSuite([SUITE]))).follow_ups;
  return { root, units, seguimiento };
}

/** Otro bloque del mismo proyecto, con una unit entregada cuya suite falla en `fallan`. */
async function segundoBloque(root, fallan) {
  const { acceptBlock } = await import("#execution/block-audit");
  const { blockOf } = await import("#work/blocks");
  await mkdir(join(root, "src", "d"), { recursive: true });
  const nueva = codeUnit("d");
  const item = await addAuthorizedWorkItem({ project: root, goal: "Construir el helper d en otro bloque del proyecto", kind: "code", risk: "medium",
    readSet: nueva.scope.read_paths, writeSet: nueva.scope.write_paths, acceptance: nueva.acceptance.checks, tests: [nueva.acceptance.test_command],
    codeUnit: nueva, assignedRole: "developer" });
  await startCodeRun({ project: root, workItemId: item.id });
  const claim = await claimWorkItem({ project: root, id: item.id, owner: "dev-d", role: "developer", ttlSeconds: 900 });
  await writeFile(join(root, "src", "d", "helper.mjs"), "export const helper = 4;\n", "utf8");
  await recordDeveloperRound({ project: root, id: item.id, agentId: "dev-d", claimId: claim.claim_id, delegationId: await delegar(root, "dev-d", "developer", item.id),
    response: { summary: "Construido el helper d", files_changed: ["src/d/helper.mjs"], assumptions: [],
      direct_tests: [{ command: "node --version", exit_code: 0, stdout: "v", stderr: "" }] } });
  const block = (await blockOf(root, item.id)).ref;
  const sessionId = await planningSession(root);
  const accept = (failing) => acceptBlock({ project: root, block, sessionId, runCommand: ejecutorDeSuite(failing).run });
  assert.equal((await accept(fallan)).verdict, "BLOCKED");
  return { unit: item.id, block, sessionId, accept };
}

test("S2: otro bloque con la misma validación rota cita el preexisting abierto: sin debugger ni seguimiento nuevo", async (t) => {
  const { root, seguimiento } = await conPreexistente(t, "cita-preexistente");
  const otro = await segundoBloque(root, [SUITE]);
  const step = (await nextAction({ project: root, sessionId: otro.sessionId })).next;
  assert.equal(step.command, `nilo code:block:diagnose --block ${otro.block} --cite ${BLOCK} --session-id ${otro.sessionId}`);
  assert.match(step.why, new RegExp(`seguimiento ${seguimiento.id} sigue abierto.*Ahora: suite: AssertionError: la suite falla.*Entonces: suite: AssertionError: la suite falla`));
  assert.match(step.why, /si no, el debugger la diagnostica: nilo delegation:add .*--role debugger/);
  assert.deepEqual(checkCliCommand(step.command).errors, [], "el comando que propone next existe");

  await assert.rejects(diagnoseBlock({ project: root, block: otro.block, cite: otro.block, sessionId: otro.sessionId }), /BLOCK-DIAGNOSIS-CITE-INVALID: .*se puede citar/);
  await assert.rejects(diagnoseBlock({ project: root, block: otro.block, cite: BLOCK, sessionId: otro.sessionId, culprit: "preexisting" }), /BLOCK-DIAGNOSIS-CITE-EXCLUSIVE/);
  const citado = await diagnoseBlock({ project: root, block: otro.block, cite: BLOCK, sessionId: otro.sessionId });
  assert.deepEqual([citado.culprit, citado.cited.block, citado.cited.follow_ups], ["preexisting", BLOCK, [seguimiento.id]]);
  assert.equal(citado.diagnosis.cause, DIAGNOSIS.cause);

  const cerrado = await otro.accept([SUITE]);
  assert.equal(cerrado.verdict, "PASS");
  assert.deepEqual(cerrado.follow_ups, [], "la falla ya tiene su seguimiento abierto en el bloque citado");
  assert.equal((await getWorkItem(root, otro.unit)).item.status, "DONE");
});

test("S2: con el seguimiento cerrado ya no se cita, y una validación que nadie diagnosticó va al debugger", async (t) => {
  const { root, units, seguimiento } = await conPreexistente(t, "cita-cerrada");
  // La otra validación rota no la cubre ningún preexisting: no hay qué citar.
  const otro = await segundoBloque(root, [SUITE, INTEGRACION]);
  assert.match((await nextAction({ project: root, sessionId: otro.sessionId })).next.command, new RegExp(`^nilo delegation:add .*--block ${otro.block} --role debugger `));
  await assert.rejects(diagnoseBlock({ project: root, block: otro.block, cite: BLOCK, sessionId: otro.sessionId }), /BLOCK-DIAGNOSIS-CITE-INVALID: .*no hay nada que citar/);

  // Cerrado el seguimiento (finding enlazado a la unit que lo arregla), ni siquiera la misma validación se cita.
  await createFinding({ project: root, id: units[0], findingId: seguimiento.id, classification: "RELATED-FOLLOW-UP", summary: "La suite ya fallaba sin el bloque",
    causality: "La validación suite falla en la base, antes del bloque", paths: ["src/a/base.mjs"], evidence: ["src/a/base.mjs"], targetId: otro.unit });
  const { preexistingCitations } = await import("#work/block-follow-ups");
  assert.deepEqual((await preexistingCitations(root, otro.block)).candidates, []);
});

// --- EF2 (1.3.0): la plantilla de los checks del bloque ---

/** La plantilla rellenada sin tocar sus claves: el veredicto y la evidencia, nada más. */
const rellenar = (plantilla) => plantilla.check_results.map((entry) => (entry.finding
  ? { ...entry, status: "PASS", observed: verificacion(entry.unit, "PASS").observed, evidence: verificacion(entry.unit, "PASS").evidence }
  : { ...entry, status: "PASS", observed: PASS_CHECK.observed, evidence: PASS_CHECK.evidence }));

test("la plantilla del bloque, rellenada sin tocar sus claves, es justo lo que la auditoría exige; sin rellenar no pasa", async (t) => {
  const { root, units } = await bloque(t, "plantilla-checks");
  // Sin nada que juzgar, el mismo error que la auditoría.
  await assert.rejects(blockCheckTemplate({ project: root, block: BLOCK }), /BLOCK-NOT-READY/);
  for (const unit of units) await entregar(root, unit, units);
  await createFinding({ project: root, id: units[1], ...DIRECTO });
  const plantilla = await blockCheckTemplate({ project: root, block: BLOCK });
  assert.deepEqual(plantilla.units, units);
  const esperados = [];
  for (const unit of units) {
    for (const check of (await readCodeRun(root, unit)).unit.acceptance.checks) esperados.push([unit, check]);
    if (unit === units[1]) esperados.push([unit, `finding:${DIRECTO.findingId}`]);
  }
  assert.deepEqual(plantilla.check_results.map((entry) => [entry.unit, entry.check ?? `finding:${entry.finding}`]), esperados);
  assert.ok(plantilla.check_results.every((entry) => entry.status === "" && entry.evidence === ""), "nada prellenado");
  // Sin rellenar, la auditoría la rechaza como vaga: nunca un PASS por omisión.
  const vacio = await auditorDelBloque(root, units);
  await assert.rejects(auditBlock({ project: root, block: BLOCK, agentId: AUDITOR, ...vacio, runCommand: ejecuta(), checkResults: plantilla.check_results }),
    /CODE-AUDIT-REPORT-VAGUE/);
  await releaseBlockClaim({ project: root, block: BLOCK, claimId: vacio.claimId, owner: AUDITOR });
  // Rellenada, cubre cada check y verifica el hallazgo: el bloque pasa.
  const actor = await auditorDelBloque(root, units);
  const resultado = await auditBlock({ project: root, block: BLOCK, agentId: AUDITOR, ...actor, runCommand: ejecuta(), checkResults: rellenar(plantilla) });
  assert.equal(resultado.verdict, "PASS");
  assert.equal((await estadoDe(root, units[1])).status, "RESOLVED");
});

// --- VF2 (1.7.0): cada entrega se juzga en cuanto está lista; con la última, el bloque junto ---

const ACEPTACION = (letra) => `node --version ${letra}`;

/** La sesión acepta lo entregado; `fallan` son los comandos que salen en rojo, y `corridos`, todos los que corrieron. */
async function aceptar(root, { fallan = [] } = {}) {
  const corridos = [];
  const runCommand = async ({ command, against }) => {
    corridos.push(command);
    return ejecuta({ exitCode: fallan.includes(command) ? 1 : 0, stderr: fallan.includes(command) ? "AssertionError: falla" : "" })({ against });
  };
  const resultado = await acceptBlock({ project: root, block: BLOCK, sessionId: await planningSession(root), runCommand });
  return { ...resultado, corridos };
}

test("la primera entrega se cierra con las otras dos en marcha, y la última comprueba el bloque junto (VF2)", async (t) => {
  const { root, units } = await bloque(t, "entrega-a-entrega", { aceptacion: ACEPTACION });
  const [a, b, c] = units;
  await conValidaciones(root, [{ id: "suite", category: "unit", scope: ".", command: SUITE }]);
  await startCodeRun({ project: root, workItemId: b });
  const enMarcha = await claimWorkItem({ project: root, id: b, owner: "dev-b", role: "developer", ttlSeconds: 900 });
  await entregar(root, a, units);
  const primera = await aceptar(root);
  assert.deepEqual([primera.verdict, primera.joint, primera.units.map((entry) => entry.unit), primera.corridos], ["PASS", false, [a], [ACEPTACION("a")]],
    "sólo su aceptación: la suite espera a la última");
  assert.equal((await getWorkItem(root, a)).item.status, "DONE");
  assert.equal((await listClaims(root)).find((claim) => claim.work_item_id === b).claim_id, enMarcha.claim_id, "quien trabaja sigue trabajando");
  await releaseClaim({ project: root, id: b, claimId: enMarcha.claim_id, owner: "dev-b" });

  await entregar(root, c, units);
  assert.equal((await aceptar(root)).joint, false);
  assert.equal(commitsApart(await readBlockRecord(root, BLOCK)).length, 2, "dos commits por comprobar juntos");
  const estado = await blockAuditState(root, BLOCK);
  assert.deepEqual([estado.judged, estado.working, estado.ready], [[a, c], [b], null]);

  await entregar(root, b, units);
  const ultima = await aceptar(root);
  assert.deepEqual([ultima.verdict, ultima.joint], ["PASS", true]);
  assert.deepEqual([...ultima.corridos].sort(), [ACEPTACION("a"), ACEPTACION("b"), ACEPTACION("c"), SUITE].sort(), "la suya, la de las ya cerradas y la suite");
  assert.deepEqual(commitsApart(await readBlockRecord(root, BLOCK)), []);
});

test("con una unit de riesgo alto, las demás no pasan por el auditor, y la que depende de ella espera a que cierre (VF2)", async (t) => {
  const { root, units } = await bloque(t, "riesgo-por-unit");
  const [a, b, c] = units;
  await updateAuthorizedUnit({ project: root, id: b, spec: { risk: "high" }, reason: "El helper b toca los cobros del proyecto" });
  await updateAuthorizedUnit({ project: root, id: c, spec: { depends_on: [b] }, reason: "El helper c se construye sobre el helper b" });
  for (const unit of [a, b, c]) await entregar(root, unit, units);
  const estado = await blockAuditState(root, BLOCK);
  assert.deepEqual(estado.judgeable, { acceptance: [a], auditor: [b] });
  assert.deepEqual(estado.units.find((entry) => entry.unit === c).waits_for, [b]);
  assert.deepEqual((await aceptar(root)).units.map((entry) => entry.unit), [a]);
  await assert.rejects(aceptar(root), new RegExp(`BLOCK-NEEDS-AUDITOR: .*${b.replace("/", ".")} \\(high\\)`));
  const auditada = await auditarBloque(root, [b]);
  assert.deepEqual([auditada.verdict, auditada.units.map((entry) => entry.unit), auditada.joint], ["PASS", [b], false], "el auditor sólo ve la de riesgo alto");
  assert.deepEqual((await blockAuditState(root, BLOCK)).judgeable, { acceptance: [c], auditor: [] });
  assert.deepEqual([(await aceptar(root)).joint, (await getWorkItem(root, c)).item.status], [true, "DONE"]);
});

for (const [caso, rojo] of [["la aceptación de una ya cerrada", ACEPTACION("a")], ["la suite del proyecto", SUITE]]) {
  test(`un fallo que sólo aparece juntas (${caso}) sale con la última entrega, y el bloque sigue abierto hasta corregirlo (VF2)`, async (t) => {
    const { root, units } = await bloque(t, `juntas-${rojo.length}`, { aceptacion: ACEPTACION });
    const [a, b, c] = units;
    await conValidaciones(root, [{ id: "suite", category: "unit", scope: ".", command: SUITE }]);
    for (const unit of [a, b]) await entregar(root, unit, units);
    assert.equal((await aceptar(root)).verdict, "PASS");
    await entregar(root, c, units);
    const junta = await aceptar(root, { fallan: [rojo] });
    assert.deepEqual([junta.verdict, junta.joint], ["BLOCKED", true]);
    assert.equal((await getWorkItem(root, c)).item.status, "AWAITING_AUDIT", "la última no se cierra");
    const estado = await blockAuditState(root, BLOCK);
    assert.deepEqual([estado.ready, estado.suite_failures.map((entry) => entry.command)], ["debug", [rojo]]);
    await diagnoseBlock({ project: root, block: BLOCK, ...await debuggerDelBloque(root, units), diagnosis: DIAGNOSIS, culprit: c });
    assert.deepEqual((await aceptar(root, { fallan: [rojo] })).culprits, [c], "vuelve a su developer");
    await entregar(root, c, units, { contenido: 2 });
    assert.deepEqual([(await aceptar(root)).verdict, (await getWorkItem(root, c)).item.status], ["PASS", "DONE"]);
  });
}

test("los juicios de un bloque van de uno en uno, y cada uno lanza el de lo que llegó mientras tanto (VF2)", async (t) => {
  const { root, units } = await bloque(t, "juicios-en-cola");
  const [a, b, c] = units;
  const sessionId = await planningSession(root);
  const lanzados = [];
  const detach = async (_root, runId) => { lanzados.push(runId); };
  const juzgar = (runId, options = {}) => superviseBlockRun({ project: root, runId, runCommand: ejecuta(), turnMs: 20, detach, ...options });
  await entregar(root, a, units);
  const primero = await launchBlockRun({ project: root, kind: "accept", block: BLOCK, sessionId, detach });
  let llego = false;
  const durante = async (options) => {
    if (!llego) { llego = true; await entregar(root, b, units); }
    return ejecuta()(options);
  };
  const cerrado = await juzgar(primero.run_id, { runCommand: durante });
  assert.deepEqual([cerrado.verdict, cerrado.units], ["PASS", [a]]);
  assert.deepEqual([cerrado.following.launched, lanzados], [true, [primero.run_id, cerrado.following.run_id]], "nadie tiene que pedir el juicio de b");
  // Un auditor que tomó c espera a que cierre el de b.
  await updateAuthorizedUnit({ project: root, id: c, spec: { risk: "high" }, reason: "El helper c toca los cobros del proyecto" });
  await entregar(root, c, units);
  const actor = await auditorDelBloque(root, units);
  const auditoria = await launchBlockRun({ project: root, kind: "audit", block: BLOCK, agentId: AUDITOR, ...actor, checkResults: [{ unit: c, ...PASS_CHECK }], detach });
  const orden = [];
  await Promise.all([juzgar(auditoria.run_id).then(() => orden.push("c")), juzgar(cerrado.following.run_id).then(() => orden.push("b"))]);
  assert.deepEqual(orden, ["b", "c"]);
  assert.equal((await readBlockRecord(root, BLOCK)).entries.at(-1).joint, true, "la que cierra la última hace la comprobación conjunta");
});

test("retirar la última abierta deja el bloque por comprobar junto, y un fallo ahí queda como seguimiento (VF2)", async (t) => {
  const { root, units } = await bloque(t, "retirada-ultima", { aceptacion: ACEPTACION });
  const [a, b, c] = units;
  await conValidaciones(root, [{ id: "suite", category: "unit", scope: ".", command: SUITE }]);
  for (const unit of [a, b]) await entregar(root, unit, units);
  await aceptar(root);
  await removeWorkUnit({ project: root, id: c, reason: "El helper c ya no hace falta en el proyecto", sessionId: await planningSession(root) });
  assert.equal((await blockAuditState(root, BLOCK)).ready, "joint");
  const roja = await aceptar(root, { fallan: [SUITE] });
  assert.deepEqual([roja.verdict, roja.follow_ups.map((entry) => entry.kind)], ["FAIL", ["joint-failure"]]);
});

// FE1 (1.7.4): git ve lo movido como un borrado y un fichero nuevo. Lo nuevo de antes del run se descontaba siempre, y del movimiento se guardaba el borrado.
for (const scm of ["git", "none"]) {
  test(`FE1: lo movido antes de abrir el run se guarda entero, el brief lo nombra y no queda nada fuera (scm ${scm})`, async (t) => {
    const { root, units } = await bloque(t, `movido-${scm}`, { scm });
    const [unit, conCambios] = units;
    // Trabajo a medias de antes: en `a` se movió tal cual; en `b`, cambiándolo.
    await rm(join(root, "src/a/base.mjs")); await mkdir(join(root, "src/a/sub"), { recursive: true });
    await writeFile(join(root, "src/a/sub/base.mjs"), "export const a = 0;\n", "utf8");
    await rm(join(root, "src/b/base.mjs")); await writeFile(join(root, "src/b/otro.mjs"), "export const b = 'distinto';\n", "utf8");
    await startCodeRun({ project: root, workItemId: unit });
    const { prompt } = await developerBrief({ project: root, id: unit });
    assert.match(prompt, /Entra en tu entrega.*src\/a\/base\.mjs, src\/a\/sub\/base\.mjs\. Es trabajo a medias/);
    for (const entry of units) await entregar(root, entry, units);
    const auditado = await auditarBloque(root, units);
    assert.equal(auditado.verdict, "PASS", JSON.stringify(auditado.findings));
    assert.deepEqual(auditado.commits[unit].paths, ["src/a/base.mjs", "src/a/helper.mjs", "src/a/sub/base.mjs"]);
    assert.deepEqual(auditado.commits[conCambios].paths, ["src/b/base.mjs", "src/b/helper.mjs", "src/b/otro.mjs"]);
    assert.deepEqual(auditado.units.filter((entry) => entry.left_out), []);
    assert.deepEqual((await scmFor(root).workingTreePaths()).filter((path) => path.startsWith("src/")), []);
  });
}

test("FE1: un archivo suelto sin nada más sigue fuera del commit, y lo dicen el brief y el veredicto", async (t) => {
  const { root, units } = await bloque(t, "suelto");
  const [unit] = units;
  await writeFile(join(root, "src/a/apunte.txt"), "del propietario\n", "utf8");
  await startCodeRun({ project: root, workItemId: unit });
  assert.match((await developerBrief({ project: root, id: unit })).prompt, /Se queda fuera si no lo cambias: src\/a\/apunte\.txt/);
  for (const entry of units) await entregar(root, entry, units);
  const auditado = await auditarBloque(root, units);
  assert.equal(auditado.verdict, "PASS", JSON.stringify(auditado.findings));
  assert.deepEqual(auditado.commits[unit].paths, ["src/a/helper.mjs"]);
  assert.deepEqual(auditado.units.map((entry) => [entry.unit, entry.left_out ?? null]), [[unit, ["src/a/apunte.txt"]], [units[1], null], [units[2], null]]);
  const registro = JSON.parse(await readFile(join(root, auditado.record), "utf8"));
  assert.deepEqual(registro.entries.at(-1).units[0].left_out, ["src/a/apunte.txt"]);
});
