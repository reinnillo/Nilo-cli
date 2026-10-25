import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { unitFile } from "#work/unit-ref";
import { claimBlock, claimWorkItem } from "#work/claims";
import { getWorkItem, updateWorkItem } from "#work/work-items";
import { createDelegation, startAgentSession } from "#agents/agents";
import { recordDeveloperRound, startCodeRun } from "#execution/code-run";
import { auditBlock } from "#execution/block-audit";
import { blockAuditState } from "#work/block-state";
import { nextAction } from "#work/next";
import { adoptWorkStore } from "#work/store-journal";
import { CODE_UNIT, FAIL_CHECK, PASS_CHECK, delegar, ejecuta, gitIn } from "./support/code-cycle.mjs";
import { addAuthorizedWorkItem, updateAuthorizedUnit } from "./support/planning.mjs";

/**
 * Dependencias dentro de un bloque (12.3.0).
 *
 * Una unit de código sólo llega a DONE con el PASS de su bloque, y el bloque no
 * se audita mientras una de sus units de código no haya entregado. Si una unit
 * dependía de una hermana del bloque y la dependencia sólo se cumplía en DONE,
 * cada una esperaba a la otra y nada lo destrababa. Dentro del bloque, una
 * dependencia de código se cumple con su entrega; entre bloques, o con una unit
 * general de por medio, sigue exigiendo DONE. El bloque se audita una sola vez,
 * se commitea en orden de dependencias y lo construido sobre una dependencia que
 * vuelve a desarrollo se juzga de nuevo con ella.
 */

process.env.NILO_HOME = join(tmpdir(), `nilo-home-block-deps-${process.pid}`);

const INITIATIVE = "bloque-dependencias";
const AUDITOR = "aud-dependencias";
const REASON = "La unit se construye sobre lo que entrega su hermana";

const DESARROLLO = { phaseTitle: "Construcción", phaseKind: "desarrollo", phaseDeliverable: "Los helpers construidos",
  phaseExitCriteria: "Sus units están en DONE" };

function codeUnit(letra) {
  const area = `src/${letra}/**`;
  return { ...CODE_UNIT, title: `Construir el helper ${letra}`,
    scope: { read_paths: ["src/**"], write_paths: [area], forbidden_paths: [], max_files_changed: 5 },
    implementation_guidance: { ...CODE_UNIT.implementation_guidance, references: [`src/${letra}/base.mjs`] } };
}

/**
 * Un proyecto git con `bloques` (listas de letras, una unit de código por letra)
 * en una fase, y `depende` (`letra → letras`) escrito con `work:update`, como lo
 * haría el planner. Devuelve las units por letra y la referencia de cada bloque.
 */
async function proyecto(t, name, { bloques = [["a", "b", "c"]], depende = {} } = {}) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-block-deps-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, name);
  for (const letra of bloques.flat()) await mkdir(join(created, "src", letra), { recursive: true });
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Bloque con dependencias" }), { baseline: false });
  const configPath = join(created, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.quality.validations = ["unit", "integration", "build"].map((category) => ({ id: category, category, scope: "src", command: "node --version" }));
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  const root = await resolveProject(created);
  const unit = {};
  const refs = [];
  for (const [numero, letras] of bloques.entries()) {
    for (const [index, letra] of letras.entries()) {
      const block = `B-00${numero}`;
      const placement = index > 0 ? { phase: "P-000", block }
        : numero === 0 ? { ...DESARROLLO, blockTitle: "Helpers del bloque", blockScope: ["src/**"] }
          : { phase: "P-000", blockTitle: `Helpers del bloque ${numero}`, blockScope: ["src/**"] };
      const spec = codeUnit(letra);
      const item = await addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, goal: `Construir el helper ${letra} de forma verificable`,
        kind: "code", risk: "medium", readSet: spec.scope.read_paths, writeSet: spec.scope.write_paths, acceptance: spec.acceptance.checks,
        tests: [spec.acceptance.test_command], codeUnit: spec, assignedRole: "developer", ...placement });
      unit[letra] = item.id;
      await writeFile(join(root, "src", letra, "base.mjs"), `export const ${letra} = 0;\n`, "utf8");
    }
    refs.push(`${INITIATIVE}/B-00${numero}`);
  }
  for (const [letra, sobre] of Object.entries(depende)) await relink(root, unit[letra], sobre.map((otra) => unit[otra]));
  gitIn(root, ["init"]); gitIn(root, ["config", "user.email", "h@e.invalid"]); gitIn(root, ["config", "user.name", "H"]);
  gitIn(root, ["add", "."]); gitIn(root, ["commit", "-m", "baseline"]);
  return { root, unit, blocks: refs };
}

const relink = (root, id, dependsOn) => updateAuthorizedUnit({ project: root, id, spec: { depends_on: dependsOn }, reason: REASON });
const rutaDe = (unit, id) => `src/${Object.keys(unit).find((letra) => unit[letra] === id)}/helper.mjs`;

/** El developer de la unit la reclama (abre el run en la primera ronda), escribe en su write-set sin commitear y registra la entrega. */
async function entregar(root, unit, id, { contenido = 1 } = {}) {
  const developer = `dev-${id.slice(-5)}`;
  if (!(await exists(unitFile(harnessPaths(root).codeRuns, id)))) await startCodeRun({ project: root, workItemId: id });
  const claim = await reclamar(root, id, developer);
  const path = rutaDe(unit, id);
  await writeFile(join(root, path), `export const helper = ${contenido};\n`, "utf8");
  return recordDeveloperRound({ project: root, id, agentId: developer, claimId: claim.claim_id,
    delegationId: await delegar(root, developer, "developer", id),
    response: { summary: `Construido ${path}`, files_changed: [path], assumptions: [],
      direct_tests: [{ command: "node --version", exit_code: 0, stdout: "v", stderr: "" }] } });
}

const reclamar = (root, id, developer = `dev-${id.slice(-5)}`) => claimWorkItem({ project: root, id, owner: developer, role: "developer", ttlSeconds: 900 });

/** El auditor toma el bloque con su delegación y lo juzga: PASS salvo las units de `fallan`. */
async function auditar(root, block, { fallan = [] } = {}) {
  const session = await startAgentSession({ project: root, provider: "claude", supportsSubagents: true });
  const delegacion = await createDelegation({ project: root, sessionId: session.session_id, block, role: "auditor", agentId: AUDITOR,
    objective: "Auditar el bloque entero contra la unión de write-sets", skillDecision: { mode: "none", reason: "Sin skills para auditar" } });
  const claim = await claimBlock({ project: root, block, owner: AUDITOR, role: "auditor" });
  const checkResults = (await blockAuditState(root, block)).awaiting.map((id) => ({ unit: id, ...(fallan.includes(id) ? FAIL_CHECK : PASS_CHECK) }));
  return auditBlock({ project: root, block, agentId: AUDITOR, claimId: claim.claim_id, delegationId: delegacion.delegation_id, checkResults, runCommand: ejecuta() });
}

const estado = async (root, id) => (await getWorkItem(root, id)).item.status;
const lanzables = async (root) => (await nextAction({ project: root })).launch;

test("una cadena a → b → c dentro de un bloque se lanza y entrega sin intervención, y se audita una sola vez", async (t) => {
  // a depende de b y b de c: el orden del árbol es el contrario al de construcción.
  const { root, unit, blocks: [block] } = await proyecto(t, "cadena", { depende: { a: ["b"], b: ["c"] } });
  const { a, b, c } = unit;
  await startAgentSession({ project: root, provider: "claude", supportsSubagents: true, workItemId: c });
  const antes = await lanzables(root);
  assert.deepEqual(antes.units.map((entry) => entry.unit), [c]);
  assert.deepEqual(antes.waiting.map((entry) => [entry.unit, entry.reason, entry.on]), [[a, "depends_on", [b]], [b, "depends_on", [c]]]);
  await startCodeRun({ project: root, workItemId: b });
  await assert.rejects(reclamar(root, b), new RegExp(`depende de ${c} en estado READY`), "sin entregar, la dependencia retiene");

  await entregar(root, unit, c);
  const tras = await lanzables(root);
  assert.deepEqual(tras.units.map((entry) => entry.unit), [b], "la entrega de c en el bloque libera a b");
  assert.deepEqual(tras.waiting.map((entry) => [entry.unit, entry.on]), [[a, [b]]]);
  await entregar(root, unit, b);
  await entregar(root, unit, a);
  assert.equal((await blockAuditState(root, block)).ready, "audit");

  const auditado = await auditar(root, block);
  assert.equal(auditado.verdict, "PASS");
  for (const id of [a, b, c]) assert.equal(await estado(root, id), "DONE");
});

test("work:update admite que una unit ya entregada dependa de una hermana entregada del bloque", async (t) => {
  // Hasta 12.3.0 la dependencia se rechazaba: la unit ya había pasado el control de su claim y la hermana no estaba en DONE.
  const { root, unit } = await proyecto(t, "update-entregada", { bloques: [["a", "b"]] });
  const { a, b } = unit;
  await entregar(root, unit, b);
  await entregar(root, unit, a);
  assert.equal(await estado(root, a), "AWAITING_AUDIT");
  const { item } = await relink(root, a, [b]);
  assert.deepEqual(item.depends_on, [b]);
});

test("una dependencia en otro bloque sigue exigiendo DONE: la entrega no basta hasta el PASS de su bloque", async (t) => {
  const { root, unit, blocks: [primero] } = await proyecto(t, "otro-bloque", { bloques: [["a", "b"], ["c", "d"]], depende: { c: ["a"] } });
  const { a, b, c } = unit;
  await entregar(root, unit, a);
  await startCodeRun({ project: root, workItemId: c });
  await assert.rejects(reclamar(root, c), new RegExp(`depende de ${a} en estado AWAITING_AUDIT`));
  await entregar(root, unit, b);
  assert.equal((await auditar(root, primero)).verdict, "PASS");
  assert.equal((await reclamar(root, c)).role, "developer", "con el bloque de a en PASS, c se reclama");
});

test("con una unit general de por medio la regla no cambia: una dependencia general, o una unit general que depende, exigen DONE", async (t) => {
  const { root, unit } = await proyecto(t, "general");
  const { a, b } = unit;
  const general = await addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, goal: "Anotar lo que aprendió el bloque",
    kind: "general", risk: "low", readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["Quedan anotadas"], tests: ["node --version"],
    assignedRole: "planner" });
  // Un árbol anterior al estándar de fases puede tener una unit general en un bloque de código.
  const treePath = join(harnessPaths(root).queue, INITIATIVE, "initiative.json");
  const tree = JSON.parse(await readFile(treePath, "utf8"));
  const nodos = tree.phases.flatMap((phase) => phase.blocks);
  const origen = nodos.find((node) => node.units.some((entry) => entry.work_item_id === general.id));
  const nodo = origen.units.find((entry) => entry.work_item_id === general.id);
  origen.units = origen.units.filter((entry) => entry !== nodo);
  nodos.find((node) => node.id === "B-000").units.push(nodo);
  await writeFile(treePath, JSON.stringify(tree, null, 2), "utf8");
  await adoptWorkStore(root);

  await updateWorkItem(root, general.id, { status: "AWAITING_AUDIT" });
  await relink(root, b, [general.id]);
  await startCodeRun({ project: root, workItemId: b });
  await assert.rejects(reclamar(root, b), new RegExp(`depende de ${general.id} en estado AWAITING_AUDIT`), "una general entregada no es un candidato del bloque");

  await entregar(root, unit, a);
  await updateWorkItem(root, general.id, { status: "READY" });
  await relink(root, general.id, [a]);
  await assert.rejects(claimWorkItem({ project: root, id: general.id, owner: "plan-x", role: "planner", ttlSeconds: 60 }),
    new RegExp(`depende de ${a} en estado AWAITING_AUDIT`), "una general cierra sin la auditoría del bloque: no puede adelantarse a ella");
});

test("un ciclo dentro del bloque se rechaza sin escribir", async (t) => {
  const { root, unit: { a, b } } = await proyecto(t, "ciclo", { depende: { b: ["a"] } });
  await assert.rejects(relink(root, a, [b]), (error) => {
    assert.match(error.message, /^WORK-UPDATE-DEPENDENCY: 1 dependencia/);
    assert.match(error.errors[0], /cierra un ciclo de dependencias/);
    return true;
  });
  assert.deepEqual((await getWorkItem(root, a)).item.depends_on, []);
});

