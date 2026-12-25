import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { roleBrief } from "#agents/briefs";
import { acceptBlock } from "#execution/block-audit";
import { developerBrief, readCodeRun, recordDeveloperRound, startCodeRun } from "#execution/code-run";
import { blockAuditState } from "#work/block-state";
import { claimWorkItem } from "#work/claims";
import { interfaceErrors, interfaceHash } from "#work/interface-shape";
import { declareInterface, removeInterface } from "#work/interfaces";
import { nextAction } from "#work/next";
import { getWorkItem, updateWorkItem } from "#work/work-items";
import { showWorkItem } from "#work/work-show";
import { projectChecks } from "#knowledge/inspection";
import { listQualityValidations, removeQualityValidation } from "#quality/quality-validations";
import { archiveDoneWork, readWorkPlan, verifyWorkTree, writeWorkPlan } from "#work/work-plan";
import { readArchivedTree, readInitiativeTree } from "#work/unit-placement";
import { removeWorkUnit } from "#work/work-remove";
import { splitInitiative } from "#work/work-split";
import { createDelegation, startAgentSession } from "./support/simulated-delegation.mjs";
import { addAuthorizedWorkItem, planningSession } from "./support/planning.mjs";

process.env.NILO_HOME = join(tmpdir(), `nilo-home-interfaces-${process.pid}`);
const git = (root, args) => execFileSync("git", args, { cwd: root, stdio: "pipe", encoding: "utf8" });
const INITIATIVE = "tarjetas-corte";
const field = (name, extra = {}) => ({ name, type: "string", required: true, ...extra });
const REQUEST = [field("card_id"), field("cut_date", { type: "date", description: "la calcula el servicio de tarjetas" })];
const RESPONSE = [field("status")];

/** Dos units de código del mismo bloque, una que ofrece y otra que usa, en un repo con un commit. */
async function fixture(t, { risk = "medium", phases = false } = {}) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-interfaces-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "project");
  for (const side of ["core", "cards"]) await mkdir(join(created, "src", side), { recursive: true });
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Interfaces" }));
  const root = await resolveProject(created);
  const units = [];
  for (const [index, side] of ["core", "cards"].entries()) {
    await writeFile(join(root, "src", side, "base.mjs"), "export const base = 0;\n", "utf8");
    const codeUnit = { title: `Servicio ${side}`, objective: { outcome: `El servicio ${side} habla con el otro`, non_goals: [] },
      scope: { read_paths: [`src/${side}/**`], write_paths: [`src/${side}/**`], forbidden_paths: [], max_files_changed: 4 },
      contract: { inputs: [], outputs: ["El endpoint"], invariants: ["No cambia lo demás"], edge_cases: [] },
      implementation_guidance: { required: [], forbidden: [], references: [] }, acceptance: { checks: [`Responde ${side}`], test_command: "node --version" } };
    const item = await addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, goal: `Construir el servicio ${side} de forma verificable`, kind: "code", risk,
      readSet: codeUnit.scope.read_paths, writeSet: codeUnit.scope.write_paths, acceptance: codeUnit.acceptance.checks, tests: ["node --version"], codeUnit,
      assignedRole: "developer", ...(index && !phases ? { phase: "P-000", block: "B-000" }
        : { phaseTitle: index ? "Desarrollo del uso" : "Desarrollo", phaseKind: "desarrollo", blockTitle: index ? "Uso" : "Servicios", blockScope: ["src/**"] }) });
    units.push(item.id);
  }
  git(root, ["init"]); git(root, ["config", "user.email", "h@e.invalid"]); git(root, ["config", "user.name", "H"]);
  git(root, ["add", "-A"]); git(root, ["commit", "-m", "base"]);
  const [provides, consumer] = units;
  const sessionId = await planningSession(root);
  const spec = { id: "corte-tarjeta", provides, consumes: [consumer], request: REQUEST, response: RESPONSE };
  const declare = (value = spec, reason) => declareInterface({ project: root, initiative: INITIATIVE, spec: value, reason, sessionId });
  return { root, provides, consumer, sessionId, spec, declare, tree: async () => (await readInitiativeTree(root, INITIATIVE)).tree };
}

async function deliver(root, unit, side, { extra = {}, content = 1, text = `export const endpoint = ${content};\n` } = {}) {
  if (!(await readCodeRun(root, unit).catch(() => null))) await startCodeRun({ project: root, workItemId: unit });
  const owner = `dev-${side}`;
  const claim = await claimWorkItem({ project: root, id: unit, owner, role: "developer", ttlSeconds: 900 });
  const session = await startAgentSession({ project: root, provider: "claude", workItemId: unit });
  const delegation = await createDelegation({ project: root, sessionId: session.session_id, id: unit, role: "developer", agentId: owner, objective: "Construir su lado" });
  await writeFile(join(root, "src", side, "endpoint.mjs"), text, "utf8");
  const send = (more = extra) => recordDeveloperRound({ project: root, id: unit, agentId: owner, claimId: claim.claim_id, delegationId: delegation.delegation_id,
    response: { summary: `Construido el lado ${side}`, files_changed: [`src/${side}/endpoint.mjs`], assumptions: [],
      direct_tests: [{ command: "node --version", exit_code: 0, stdout: "v", stderr: "" }], ...more } });
  return { send };
}

const pass = async () => ({ exit_code: 0, stdout: "ok", stderr: "", duration_ms: 1 });

test("CT1: una interfaz vale con sus dos lados y sus campos, y cada incumplimiento se dice", () => {
  const placed = new Set(["x-pedido/U-000", "x-pedido/U-001"]);
  const good = { id: "pago", provides: "x-pedido/U-000", consumes: ["x-pedido/U-001"], request: REQUEST, response: [] };
  const errors = (change) => interfaceErrors({ id: "x-pedido", interfaces: [{ ...good, ...change }] }, { placed, nextUnit: 3 });
  assert.deepEqual(errors({}), []);
  assert.deepEqual(errors({ consumes: ["x-pedido/U-002"] }), [], "una unit archivada, que tuvo ese número, sigue siendo un lado");
  for (const [change, expected] of [
    [{ provides: undefined }, /no dice qué unit la ofrece/], [{ consumes: [] }, /no dice qué units la usan/],
    [{ consumes: ["x-pedido/U-003"] }, /nombra x-pedido\/U-003, que no es una unit/], [{ provides: "otra-cosa/U-000" }, /nombra otra-cosa\/U-000/],
    [{ consumes: ["x-pedido/U-000"] }, /la misma unit más de una vez/], [{ request: [], response: [] }, /no lleva ningún campo/],
    [{ request: [field("a"), field("a", { required: false })] }, /request repite el campo a/], [{ response: [{ name: "a", type: "string" }] }, /response\[0\] lleva name, type y required/],
    [{ request: "cuatro campos" }, /request es la lista de sus campos/], [{ notas: "x" }, /no admite notas/], [{ id: "" }, /id válido/],
  ]) assert.match(errors(change).join("\n"), expected, JSON.stringify(change));
  const twice = interfaceErrors({ id: "x-pedido", interfaces: [good, good] }, { placed, nextUnit: 3 });
  assert.match(twice.join("\n"), /pago está dos veces/);
  assert.equal(interfaceHash(good), interfaceHash({ ...good, consumes: ["x-pedido/U-002"] }), "otro consumidor no cambia lo que se pasan");
});

test("CT1: se escribe una vez en el árbol y los dos lados la reciben en su brief, igual", async (t) => {
  const data = await fixture(t);
  const { root, provides, consumer, spec } = data;
  await assert.rejects(data.declare({ ...spec, consumes: [`${INITIATIVE}/U-009`] }), /INTERFACE-UNIT-UNKNOWN: .*U-009/);
  assert.equal((await data.tree()).interfaces, undefined, "un rechazo no deja nada escrito");
  assert.equal((await data.declare()).status, "declared");
  const before = await readFile(join(root, ".Nilo", "work", "queue", INITIATIVE, "initiative.json"), "utf8");
  assert.equal((await data.declare()).status, "unchanged");
  assert.equal(await readFile(join(root, ".Nilo", "work", "queue", INITIATIVE, "initiative.json"), "utf8"), before);
  await verifyWorkTree({ project: root });

  const lines = [];
  for (const [unit, own] of [[provides, /la ofreces tú y la usa/], [consumer, /la usas tú y la ofrece/]]) {
    await startCodeRun({ project: root, workItemId: unit });
    const { prompt } = await developerBrief({ project: root, id: unit });
    assert.match(prompt, own);
    assert.match(prompt, /cut_date: date, obligatorio — la calcula el servicio de tarjetas/);
    lines.push(prompt.split("\n").filter((line) => line.startsWith("    - ")).join("\n"));
    const audited = await roleBrief({ project: root, role: "auditor", id: unit });
    assert.equal(audited.interfaces[0].request[1], "cut_date: date, obligatorio — la calcula el servicio de tarjetas");
    assert.equal((await getWorkItem(root, unit)).item.interfaces, undefined, "la unit no guarda ninguna copia");
  }
  assert.equal(lines[0], lines[1]);
});

test("CT1: cambiarla con un lado entregado lo devuelve a desarrollo sin auditor ni gastar ronda, y vuelve a pasar al entregar de nuevo", async (t) => {
  for (const risk of ["medium", "high"]) {
    const data = await fixture(t, { risk });
    const { root, provides, consumer, spec, sessionId } = data;
    await data.declare();
    await (await deliver(root, provides, "core")).send();
    const block = `${INITIATIVE}/B-000`;
    assert.equal((await blockAuditState(root, block)).units[0].interfaces_changed, undefined);
    const changed = { ...spec, request: [...REQUEST, field("submission_deadline", { type: "date" })] };
    await assert.rejects(data.declare(changed), /reason/, "un cambio dice por qué");
    const updated = await data.declare(changed, "Faltaba la fecha límite de envío");
    assert.equal(updated.interface.changes[0].previous.request.length, 2);
    const state = await blockAuditState(root, block);
    assert.deepEqual([state.units[0].closer, state.units[0].interfaces_changed], ["acceptance", ["corte-tarjeta"]], `${risk}: no hay nada que un auditor pueda juzgar`);
    const step = (await nextAction({ project: root, observer: true })).next;
    assert.match(step.do, new RegExp(`Devolver ${provides} a desarrollo`));
    assert.match(step.command, /^nilo code:block:accept /);

    let executed = 0;
    const result = await acceptBlock({ project: root, block, sessionId, runCommand: async () => { executed += 1; return pass(); } });
    assert.equal(result.verdict, "FAIL");
    assert.equal(executed, 0, "no se corre la aceptación de una entrega vencida");
    const run = await readCodeRun(root, provides);
    assert.deepEqual([run.state, run.round, run.max_rounds], ["DEVELOPING", 2, 4], "la ronda no se le descuenta");
    assert.equal(run.rounds[0].audit.failures[0].cause, "interface-changed");
    assert.match((await developerBrief({ project: root, id: provides })).prompt, /submission_deadline: date/);
    await (await deliver(root, provides, "core", { content: 2 })).send();
    assert.equal((await blockAuditState(root, block)).units[0].interfaces_changed, undefined);
    assert.equal((await readCodeRun(root, consumer).catch(() => null)), null);
  }
});

test("CT1: si cambia mientras se trabaja, la entrega dice que vio los campos de ahora", async (t) => {
  const data = await fixture(t);
  const { root, provides, spec } = data;
  await data.declare();
  const { send } = await deliver(root, provides, "core");
  const { mark } = await data.declare({ ...spec, response: [...RESPONSE, field("code", { type: "integer" })] }, "La respuesta lleva un código");
  await assert.rejects(send(), /CODE-DELIVERY-INTERFACE-CHANGED: corte-tarjeta .*nilo brief --role developer/);
  await assert.rejects(send({ interfaces: ["corte-tarjeta@000000000000"] }), /CODE-DELIVERY-INTERFACE-CHANGED/);
  assert.ok((await developerBrief({ project: root, id: provides })).prompt.includes(mark), "la marca sólo la da el brief de ahora");
  const run = await send({ interfaces: [mark] });
  assert.equal(run.rounds[0].developer.interfaces[0].sha256.slice(0, 12), mark.split("@")[1]);
});

test("CT1: archivar un lado y reescribir el árbol la conservan; con un lado cerrado los campos no cambian, y retirar o partir un lado se niega", async (t) => {
  const data = await fixture(t);
  const { root, provides, consumer, spec, sessionId } = data;
  await data.declare();
  const plan = await readWorkPlan(root);
  const without = structuredClone(plan);
  delete without.initiatives[0].interfaces;
  without.initiatives[0].title = "Corte de tarjetas";
  await writeWorkPlan({ project: root, plan: without, sessionId });
  assert.equal((await data.tree()).interfaces[0].id, "corte-tarjeta", "un árbol que no la nombra no la borra");
  const other = structuredClone(plan);
  other.initiatives[0].interfaces[0].request = [];
  await assert.rejects(writeWorkPlan({ project: root, plan: other, sessionId }), /INTERFACE-VIA-COMMAND/);
  await assert.rejects(removeWorkUnit({ project: root, id: consumer, reason: "Ya no hace falta este lado", sessionId }), /interfaz corte-tarjeta.*la usa.*work:interface/s);
  await assert.rejects(splitInitiative({ project: root, initiative: INITIATIVE, units: "U-001", title: "Otra parte", initiativePurpose: "Separar el otro lado",
    initiativeRelease: "El otro lado", sessionId }), /WORK-SPLIT-REFUSED[\s\S]*interfaz corte-tarjeta/);

  await updateWorkItem(root, provides, { status: "DONE" });
  await archiveDoneWork({ project: root });
  assert.equal((await data.tree()).interfaces[0].provides, provides, "la archivada sigue siendo su lado");
  assert.equal((await readArchivedTree(root, INITIATIVE)).interfaces[0].id, "corte-tarjeta");
  await verifyWorkTree({ project: root });
  const changed = { ...spec, response: [] };
  await assert.rejects(data.declare(changed, "La respuesta va vacía"), new RegExp(`INTERFACE-SIDE-CLOSED: ${provides} ya se cerró`));
  const taker = await addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, goal: "Tomar el lado que ofrece el corte", kind: "general", assignedRole: "orchestrator",
    risk: "low", readSet: ["docs/**"], writeSet: ["docs/corte.md"], acceptance: ["Queda escrito"], tests: ["node --version"],
    phaseTitle: "Planeación", phaseKind: "planeacion", blockTitle: "Relevo", blockScope: ["docs/**"] });
  assert.equal((await data.declare({ ...changed, provides: taker.id }, "Otra unit toma el lado cerrado")).status, "updated");
  assert.equal((await removeInterface({ project: root, initiative: INITIATIVE, id: "corte-tarjeta", sessionId })).status, "removed");
  assert.deepEqual((await data.tree()).interfaces, []);
  await assert.rejects(removeInterface({ project: root, initiative: INITIATIVE, id: "corte-tarjeta", sessionId }), /INTERFACE-UNKNOWN/);
});

// CT2: el caso de T4 en miniatura. Quien ofrece rechaza campos de más; quien usa envía uno que nadie le pidió.
const CHECK = "node contract.mjs";
const CONTRACT = `import { accept } from "./src/core/endpoint.mjs";
import { payload } from "./src/cards/endpoint.mjs";
const extra = Object.keys(payload).filter((key) => !accept.includes(key));
if (extra.length) { console.error("422: campos de más " + extra.join(", ")); process.exit(1); }
`;
const SIDE = { core: 'export const accept = ["card_id", "cut_date"];\n', extra: 'export const payload = { card_id: "1", cut_date: "2026-12-06", source: "cards" };\n',
  good: 'export const payload = { card_id: "1", cut_date: "2026-12-06" };\n' };

async function withContract(t, options) {
  const data = await fixture(t, options);
  await writeFile(join(data.root, "contract.mjs"), CONTRACT, "utf8");
  git(data.root, ["add", "contract.mjs"]); git(data.root, ["commit", "-m", "prueba de contrato"]);
  const accept = (block = `${INITIATIVE}/B-000`) => acceptBlock({ project: data.root, block, sessionId: data.sessionId });
  const contracts = async () => (await listQualityValidations(data.root)).validations.filter((entry) => entry.category === "contrato");
  return { ...data, accept, contracts };
}

test("CT2: cada lado pasa por su cuenta, y la prueba de contrato reprueba a quien envía de más; sin ella, los dos se cerraban", async (t) => {
  for (const check of [undefined, CHECK]) {
    const data = await withContract(t);
    const { root, provides, consumer, spec } = data;
    await data.declare({ ...spec, ...(check ? { check } : {}) });
    // Otra unit sigue abierta: la initiative no se archiva al cerrarse los dos lados.
    await addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, goal: "Escribir la guía del corte", kind: "general", assignedRole: "orchestrator",
      risk: "low", readSet: ["docs/**"], writeSet: ["docs/corte.md"], acceptance: ["Queda escrita"], tests: ["node --version"],
      phaseTitle: "Planeación", phaseKind: "planeacion", blockTitle: "Guía", blockScope: ["docs/**"] });
    await (await deliver(root, provides, "core", { text: SIDE.core })).send();
    await (await deliver(root, consumer, "cards", { text: SIDE.extra })).send();
    const result = await data.accept();
    if (!check) { assert.equal(result.verdict, "PASS"); assert.deepEqual(await data.contracts(), []); continue; }
    assert.deepEqual([result.verdict, result.culprits], ["FAIL", [consumer]]);
    assert.equal((await getWorkItem(root, provides)).item.status, "DONE");
    assert.match(result.findings.map((entry) => JSON.stringify(entry)).join(" "), /422: campos de más source/, "la salida es la evidencia");
    assert.deepEqual(await data.contracts(), [], "con un lado abierto no queda nada en el proyecto");
    await (await deliver(root, consumer, "cards", { text: SIDE.good })).send();
    const fixed = await data.accept();
    assert.equal(fixed.verdict, "PASS");
    const id = `contrato.${INITIATIVE}.corte-tarjeta`;
    assert.deepEqual(fixed.contracts, [id]);
    assert.deepEqual(await data.contracts(), [{ id, category: "contrato", scope: ".", command: CHECK, interface: `${INITIATIVE}/corte-tarjeta` }]);
    assert.ok((await projectChecks(root)).some((entry) => entry.id === `validacion:${id}` && entry.command === CHECK), "inspect también la corre");
    await verifyWorkTree({ project: root });

    // Ya es del proyecto: cambiar la prueba cambia la misma, y retirarla sólo la retira el propietario.
    await assert.rejects(data.declare({ ...spec, response: [], check: CHECK }, "La respuesta va vacía"), /INTERFACE-SIDE-CLOSED/);
    const moved = await data.declare({ ...spec, check: `${CHECK} --todo` });
    assert.equal(moved.validation, id);
    assert.deepEqual((await data.contracts()).map((entry) => entry.command), [`${CHECK} --todo`]);
    await removeQualityValidation({ project: root, id, apply: true });
    await data.declare({ ...spec, check: CHECK });
    assert.deepEqual(await data.contracts(), [], "la que se retiró no vuelve por cambiar la interfaz");
  }
});

test("CT2: quien usa la interfaz espera a quien la ofrece sin copiarlo en depends_on, y ni un ciclo ni una fase anterior se declaran", async (t) => {
  const data = await withContract(t, { phases: true });
  const { root, provides, consumer, spec } = data;
  await data.declare({ ...spec });
  assert.deepEqual((await showWorkItem({ project: root, id: consumer })).dependencies, [], "sin prueba no espera");
  await assert.rejects(data.declare({ ...spec, provides: consumer, consumes: [provides], check: CHECK }, "Al revés de como estaba"), /WORK-TREE-INTERFACE.*fase anterior/);
  const planner = { sessionId: data.sessionId };
  await updateWorkItem(root, provides, { depends_on: [consumer] }, planner);
  await assert.rejects(data.declare({ ...spec, check: CHECK }), /INTERFACE-CYCLE: .*ciclo de dependencias/);
  await updateWorkItem(root, provides, { depends_on: [] }, planner);
  await assert.rejects(data.declare({ ...spec, check: "npm test && rm -rf ." }), /sin shell/);
  await assert.rejects(data.declare({ ...spec, check: "nilo validate" }), /INTERFACE-INVALID/);
  await data.declare({ ...spec, check: CHECK });
  assert.deepEqual((await getWorkItem(root, consumer)).item.depends_on ?? [], []);
  assert.deepEqual((await showWorkItem({ project: root, id: consumer })).dependencies.map((entry) => [entry.id, entry.through]), [[provides, "interface"]]);
  assert.deepEqual((await showWorkItem({ project: root, id: provides })).dependents.map((entry) => entry.id), [consumer]);
  await assert.rejects(claimWorkItem({ project: root, id: consumer, owner: "dev-x", role: "developer", ttlSeconds: 900 }), new RegExp(`depende de ${provides}`));
  await removeInterface({ project: root, initiative: INITIATIVE, id: spec.id, sessionId: data.sessionId });
  assert.deepEqual((await showWorkItem({ project: root, id: consumer })).dependencies, []);
  assert.deepEqual(await data.contracts(), []);
});

test("CT2: si lo del otro lado no está en esta máquina, la prueba no se da por buena ni le gasta una ronda", async (t) => {
  const data = await withContract(t);
  const { root, provides, consumer, spec } = data;
  await data.declare({ ...spec, check: CHECK });
  await (await deliver(root, provides, "core", { text: SIDE.core })).send();
  assert.equal((await data.accept()).verdict, "PASS");
  await rm(join(root, "src", "core"), { recursive: true });
  git(root, ["add", "-A"]); git(root, ["commit", "-m", "sin el otro lado"]);
  await (await deliver(root, consumer, "cards", { text: SIDE.good })).send();
  const result = await data.accept();
  assert.notEqual(result.verdict, "PASS");
  const run = await readCodeRun(root, consumer);
  assert.equal(run.rounds[0].audit.failures[0].cause, "interface-side-missing");
  assert.equal(run.rounds[0].audit.classification.class, "INFRASTRUCTURE");
  assert.deepEqual(await data.contracts(), []);
});
