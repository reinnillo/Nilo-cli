import test from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { unitFile } from "#work/unit-ref";
import { claimBlock, claimWorkItem } from "#work/claims";
import { getWorkItem, updateWorkItem } from "#work/work-items";
import { createDelegation, startAgentSession } from "./support/simulated-delegation.mjs";
import { readCodeRun, recordDeveloperRound, startCodeRun } from "#execution/code-run";
import { auditBlock } from "#execution/block-audit";
import { blockAuditState } from "#work/block-state";
import { nextAction } from "#work/next";
import { adoptWorkStore } from "#work/store-journal";
import { CODE_UNIT, FAIL_CHECK, PASS_CHECK, delegar, ejecuta, gitIn } from "./support/code-cycle.mjs";
import { addAuthorizedWorkItem, updateAuthorizedUnit } from "./support/planning.mjs";

/**
 * Dependencias dentro de un bloque (12.3.0).
 *
 * Dentro del bloque, una dependencia de código se cumple con su entrega: la
 * hermana empieza sin esperar el veredicto. Entre bloques, o con una unit
 * general de por medio, sigue exigiendo DONE. Cada entrega se juzga cuando lo que
 * usa está cerrado o se juzga con ella (VF2, 1.7.0), se commitea en orden de
 * dependencias y lo construido sobre una dependencia que vuelve a desarrollo se
 * juzga de nuevo con ella.
 */

process.env.NILO_HOME = join(tmpdir(), `nilo-home-block-deps-${process.pid}`);

const INITIATIVE = "bloque-dependencias";
const AUDITOR = "aud-dependencias";
const REASON = "La unit se construye sobre lo que entrega su hermana";

const DESARROLLO = { phaseTitle: "Construcción", phaseKind: "desarrollo", phaseDeliverable: "Los helpers construidos",
  phaseExitCriteria: "Sus units están en DONE" };

function codeUnit(letra, comparte = []) {
  const area = `src/${letra}/**`;
  return { ...CODE_UNIT, title: `Construir el helper ${letra}`,
    scope: { read_paths: ["src/**"], write_paths: [area, ...comparte], forbidden_paths: [], max_files_changed: 5 },
    implementation_guidance: { ...CODE_UNIT.implementation_guidance, references: [`src/${letra}/base.mjs`] } };
}

/**
 * Un proyecto git con `bloques` (listas de letras, una unit de código por letra)
 * en una fase, y `depende` (`letra → letras`) escrito con `work:update`, como lo
 * haría el planner. `comparten` (`letra → patrones`) suma rutas al write-set de
 * esa unit, para que se pise con otra. Devuelve las units por letra y la
 * referencia de cada bloque.
 */
async function proyecto(t, name, { bloques = [["a", "b", "c"]], depende = {}, comparten = {} } = {}) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-block-deps-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, name);
  for (const letra of bloques.flat()) await mkdir(join(created, "src", letra), { recursive: true });
  await mkdir(join(created, "src", "comun"), { recursive: true });
  await writeFile(join(created, "src", "comun", "runner.mjs"), "export const pasos = [];\n", "utf8");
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
      const spec = codeUnit(letra, comparten[letra]);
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

const RUNNER = "src/comun/runner.mjs";
const relink = (root, id, dependsOn) => updateAuthorizedUnit({ project: root, id, spec: { depends_on: dependsOn }, reason: REASON });
const rutaDe = (unit, id) => `src/${Object.keys(unit).find((letra) => unit[letra] === id)}/helper.mjs`;

/**
 * El developer de la unit la reclama (abre el run en la primera ronda), escribe en su write-set sin commitear y registra la entrega.
 * Con `comun`, además añade una línea suya a `src/comun/runner.mjs`, el fichero que se pisa con sus hermanas.
 */
async function entregar(root, unit, id, { contenido = 1, comun = false, soloComun = false } = {}) {
  const developer = `dev-${id.slice(-5)}`;
  if (!(await exists(unitFile(harnessPaths(root).codeRuns, id)))) await startCodeRun({ project: root, workItemId: id });
  const claim = await reclamar(root, id, developer);
  const path = rutaDe(unit, id);
  if (!soloComun) await writeFile(join(root, path), `export const helper = ${contenido};\n`, "utf8");
  if (comun) await appendFile(join(root, RUNNER), `pasos.push(${JSON.stringify(`${id}-${contenido}`)});\n`, "utf8");
  return recordDeveloperRound({ project: root, id, agentId: developer, claimId: claim.claim_id,
    delegationId: await delegar(root, developer, "developer", id),
    response: { summary: `Construido ${path}`, files_changed: soloComun ? [RUNNER] : comun ? [path, RUNNER] : [path], assumptions: [],
      direct_tests: [{ command: "node --version", exit_code: 0, stdout: "v", stderr: "" }] } });
}

const reclamar = (root, id, developer = `dev-${id.slice(-5)}`) => claimWorkItem({ project: root, id, owner: developer, role: "developer", ttlSeconds: 900 });

/** El auditor toma el bloque con su delegación y lo juzga: PASS salvo las units de `fallan`. */
async function auditar(root, block, { fallan = [] } = {}) {
  const session = await startAgentSession({ project: root, provider: "claude" });
  const delegacion = await createDelegation({ project: root, sessionId: session.session_id, block, role: "auditor", agentId: AUDITOR,
    objective: "Auditar el bloque entero contra la unión de write-sets" });
  const claim = await claimBlock({ project: root, block, owner: AUDITOR, role: "auditor" });
  const checkResults = (await blockAuditState(root, block)).awaiting.map((id) => ({ unit: id, ...(fallan.includes(id) ? FAIL_CHECK : PASS_CHECK) }));
  return auditBlock({ project: root, block, agentId: AUDITOR, claimId: claim.claim_id, delegationId: delegacion.delegation_id, checkResults, runCommand: ejecuta() });
}

/** Las rutas de cada commit desde la base, del más antiguo al más nuevo. */
function commitsDesde(root, base) {
  return gitIn(root, ["rev-list", "--reverse", `${base}..HEAD`]).split("\n").filter(Boolean)
    .map((sha) => gitIn(root, ["show", "--name-only", "--format=", sha]).split("\n").filter(Boolean));
}

/** Un pre-commit que rechaza el commit que contiene `ruta`. */
async function hookQueRechaza(root, ruta) {
  await writeFile(join(root, ".git", "hooks", "pre-commit"),
    `#!/bin/sh\nif git diff --cached --name-only | grep -q -e '${ruta}'; then echo "hook: lint rechaza el helper" >&2; exit 1; fi\nexit 0\n`,
    { encoding: "utf8", mode: 0o755 });
}

const estado = async (root, id) => (await getWorkItem(root, id)).item.status;
const lanzables = async (root) => (await nextAction({ project: root, observer: true })).launch;

test("una cadena a → b → c dentro de un bloque se lanza y entrega sin intervención, se audita una sola vez y se commitea en orden de dependencias", async (t) => {
  // a depende de b y b de c: el orden del árbol es el contrario al de construcción.
  const { root, unit, blocks: [block] } = await proyecto(t, "cadena", { depende: { a: ["b"], b: ["c"] } });
  const { a, b, c } = unit;
  const base = gitIn(root, ["rev-parse", "HEAD"]);
  await startAgentSession({ project: root, provider: "claude", workItemId: c });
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
  assert.deepEqual(commitsDesde(root, base), [["src/c/helper.mjs"], ["src/b/helper.mjs"], ["src/a/helper.mjs"]],
    "c antes que b y b antes que a: ningún commit lleva código que use lo que aún no está en la historia");
  for (const id of [a, b, c]) assert.equal(await estado(root, id), "DONE");
});

test("work:update admite que una unit ya entregada dependa de una hermana entregada del bloque, y el commit las ordena", async (t) => {
  // Hasta 12.3.0 la dependencia se rechazaba: la unit ya había pasado el control de su claim y la hermana no estaba en DONE.
  const { root, unit, blocks: [block] } = await proyecto(t, "update-entregada", { bloques: [["a", "b"]] });
  const { a, b } = unit;
  const base = gitIn(root, ["rev-parse", "HEAD"]);
  await entregar(root, unit, b);
  await entregar(root, unit, a);
  assert.equal(await estado(root, a), "AWAITING_AUDIT");
  const { item } = await relink(root, a, [b]);
  assert.deepEqual(item.depends_on, [b]);
  assert.equal((await auditar(root, block)).verdict, "PASS");
  assert.deepEqual(commitsDesde(root, base), [["src/b/helper.mjs"], ["src/a/helper.mjs"]]);
});

// Un rechazo en cualquier eslabón: lo que depende de él no se commitea sin él y espera a juzgarse con su corrección.
for (const rechazada of ["c", "b", "a"]) {
  test(`un hook que rechaza el commit de ${rechazada} en la cadena a → b → c retiene lo que depende de ella y commitea lo anterior`, async (t) => {
    const { root, unit, blocks: [block] } = await proyecto(t, `rechazo-${rechazada}`, { depende: { a: ["b"], b: ["c"] } });
    const base = gitIn(root, ["rev-parse", "HEAD"]);
    const orden = ["c", "b", "a"];
    for (const letra of orden) await entregar(root, unit, unit[letra]);
    await hookQueRechaza(root, `src/${rechazada}/helper.mjs`);
    const anteriores = orden.slice(0, orden.indexOf(rechazada));
    const dependientes = orden.slice(orden.indexOf(rechazada) + 1);

    const auditado = await auditar(root, block);
    assert.deepEqual([auditado.verdict, auditado.culprits], ["FAIL", [unit[rechazada]]]);
    assert.deepEqual(commitsDesde(root, base), anteriores.map((letra) => [`src/${letra}/helper.mjs`]));
    for (const letra of anteriores) assert.equal(await estado(root, unit[letra]), "DONE", `${letra} se commitea y se cierra`);
    const culpable = await readCodeRun(root, unit[rechazada]);
    assert.deepEqual([culpable.state, culpable.round], ["DEVELOPING", 2]);
    for (const letra of dependientes) {
      const run = await readCodeRun(root, unit[letra]);
      assert.deepEqual([run.state, run.round, run.rounds[0].audit.result, run.rounds[0].audit.block.held], ["AUDITING", 1, "PASS", true],
        `${letra} se construyó sobre ${rechazada}: no se commitea sin ella ni gasta ronda, y espera a juzgarse con su corrección`);
      assert.equal(await estado(root, unit[letra]), "AWAITING_AUDIT");
      assert.equal(auditado.commits?.[unit[letra]], undefined, `${letra} no intenta su commit`);
      assert.equal(auditado.units.find((entry) => entry.unit === unit[letra]).held, true);
    }

    // La corrección de la culpable vuelve a juntar el bloque: una auditoría juzga lo que queda y lo commitea en orden.
    await rm(join(root, ".git", "hooks", "pre-commit"));
    await entregar(root, unit, unit[rechazada], { contenido: 2 });
    const segunda = await auditar(root, block);
    assert.equal(segunda.verdict, "PASS");
    assert.deepEqual(commitsDesde(root, base), orden.map((letra) => [`src/${letra}/helper.mjs`]));
    for (const letra of orden) assert.equal(await estado(root, unit[letra]), "DONE");
  });
}

test("un FAIL de la dependencia deja seguir a la hermana que ya construyó sobre ella y retiene a la que aún no empezó", async (t) => {
  // b y c dependen de a.
  const { root, unit, blocks: [block] } = await proyecto(t, "fail-dependencia", { depende: { b: ["a"], c: ["a"] } });
  const { a, b, c } = unit;
  await startAgentSession({ project: root, provider: "claude", workItemId: a });
  for (const id of [a, b, c]) await entregar(root, unit, id);
  const primera = await auditar(root, block, { fallan: [a, b] });
  assert.deepEqual([primera.verdict, [...primera.culprits].sort()], ["FAIL", [a, b].sort()]);
  assert.equal((await readCodeRun(root, a)).state, "DEVELOPING");
  const retenida = await readCodeRun(root, c);
  assert.deepEqual([retenida.state, retenida.rounds[0].audit.block.held], ["AUDITING", true], "c se construyó sobre a: espera a juzgarse con su corrección");

  // El planner añade al bloque d, que también depende de a: no empezó, así que a en desarrollo la retiene.
  const spec = codeUnit("d");
  await mkdir(join(root, "src", "d"), { recursive: true });
  const d = (await addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, goal: "Construir el helper d de forma verificable",
    kind: "code", risk: "medium", readSet: spec.scope.read_paths, writeSet: spec.scope.write_paths, acceptance: spec.acceptance.checks,
    tests: [spec.acceptance.test_command], codeUnit: spec, assignedRole: "developer", phase: "P-000", block: "B-000", dependsOn: [a] })).id;
  const conD = { ...unit, d };
  await startCodeRun({ project: root, workItemId: d });
  await assert.rejects(reclamar(root, d), new RegExp(`depende de ${a} en estado READY`));
  const lote = await lanzables(root);
  assert.ok(lote.waiting.some((entry) => entry.unit === d && entry.reason === "depends_on" && entry.on.includes(a)), JSON.stringify(lote));

  // b ya construyó sobre a: su developer la retoma aunque a esté otra vez en desarrollo.
  await entregar(root, conD, b, { contenido: 2 });
  await entregar(root, conD, a, { contenido: 2 });
  // Con a entregada de nuevo, d empieza.
  await entregar(root, conD, d);
  const segunda = await auditar(root, block);
  assert.equal(segunda.verdict, "PASS");
  for (const id of [a, b, c, d]) assert.equal(await estado(root, id), "DONE");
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
    assignedRole: "orchestrator" });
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
  await assert.rejects(claimWorkItem({ project: root, id: general.id, owner: "plan-x", role: "orchestrator", ttlSeconds: 60 }),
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


/**
 * Hermanas del bloque que se pisan (21.1.0, #90; VF2, 1.7.0). La reserva de una
 * unit que entregó la protege hasta que se cierra, también de su hermana: se
 * juzga sola, así que se cierra sin esperarla, y la hermana parte de lo ya
 * commiteado. Sólo si las dos entregaron ya sobre los mismos ficheros se juzgan
 * juntas y la reserva sin titular de una no retiene a la otra.
 */
const pisaRunner = (letras, patron = RUNNER) => Object.fromEntries(letras.map((letra) => [letra, [patron]]));
const lanzadas = async (root) => (await lanzables(root)).units.map((entry) => entry.unit);
/** Lo que el lote dice de una unit que espera los ficheros de otra, con su causa (F0, 1.8.0). */
const reservada = (unit, other) => ({ unit, reason: "reservation", with: other, cause: { code: "reservation-conflict", evidence: { with: other } } });

const esperando = async (root, id) => (await lanzables(root)).waiting.find((entry) => entry.unit === id) ?? null;

async function cerrarBloque(root, block, ids) {
  const auditado = await auditar(root, block);
  assert.deepEqual([auditado.verdict, auditado.culprits], ["PASS", []], JSON.stringify(auditado.units));
  for (const id of ids) assert.equal(await estado(root, id), "DONE");
  assert.equal(gitIn(root, ["status", "--porcelain", "--", "src"]), "", "el bloque commitea todo lo que entregaron sus units");
  return auditado;
}

/** El auditor cierra lo entregado (`ids`) con el resto del bloque aún abierto. */
async function cerrarEntrega(root, block, ids) {
  const auditado = await auditar(root, block);
  assert.deepEqual([auditado.verdict, auditado.units.map((entry) => entry.unit)], ["PASS", ids]);
  for (const id of ids) assert.equal(await estado(root, id), "DONE");
}

for (const [caso, comparten] of [["la misma ruta", pisaRunner(["a", "b"])],
  ["un patrón que cubre la ruta de la otra", { a: ["src/comun/**"], b: [RUNNER] }]]) {
  test(`una hermana que depende de otra y pisa su write-set (${caso}) espera a que se cierre y parte de lo commiteado`, async (t) => {
    const { root, unit, blocks: [block] } = await proyecto(t, `pisa-${comparten.a[0].length}`, { bloques: [["a", "b"]], depende: { b: ["a"] }, comparten });
    const { a, b } = unit;
    const base = gitIn(root, ["rev-parse", "HEAD"]);
    await startAgentSession({ project: root, provider: "claude", workItemId: a });
    await entregar(root, unit, a, { comun: true });
    assert.equal(await estado(root, a), "AWAITING_AUDIT");
    assert.deepEqual(await esperando(root, b), reservada(b, a));
    await cerrarEntrega(root, block, [a]);
    assert.deepEqual(await lanzadas(root), [b], "cerrada a, b se lanza");
    await entregar(root, unit, b, { comun: true });
    await cerrarBloque(root, block, [a, b]);
    assert.deepEqual(commitsDesde(root, base).map((paths) => [...paths].sort()), [[RUNNER, "src/a/helper.mjs"].sort(), [RUNNER, "src/b/helper.mjs"].sort()],
      "cada commit lleva sólo lo de su unit");
  });
}

test("una cadena a → b → c que pisa la misma ruta avanza cierre a cierre", async (t) => {
  const { root, unit, blocks: [block] } = await proyecto(t, "pisa-cadena", { depende: { b: ["a"], c: ["b"] }, comparten: pisaRunner(["a", "b", "c"]) });
  const { a, b, c } = unit;
  await startAgentSession({ project: root, provider: "claude", workItemId: a });
  await entregar(root, unit, a, { comun: true });
  await cerrarEntrega(root, block, [a]);
  assert.deepEqual(await lanzadas(root), [b]);
  await entregar(root, unit, b, { comun: true });
  await cerrarEntrega(root, block, [b]);
  assert.deepEqual(await lanzadas(root), [c]);
  await entregar(root, unit, c, { comun: true });
  await cerrarBloque(root, block, [a, b, c]);
});

test("dos hermanas que ya entregaron sobre la misma ruta (un almacén anterior a 1.7.0) se juzgan juntas, y la culpable puede corregirla", async (t) => {
  const { root, unit, blocks: [block] } = await proyecto(t, "pisa-fail", { bloques: [["a", "b"]], depende: { b: ["a"] }, comparten: pisaRunner(["a", "b"]) });
  const { a, b } = unit;
  await entregar(root, unit, a, { comun: true });
  // Hasta 1.6.x b escribía sobre la entrega de a sin que se hubiera cerrado.
  await updateWorkItem(root, a, { status: "DONE" });
  await entregar(root, unit, b, { comun: true });
  await updateWorkItem(root, a, { status: "AWAITING_AUDIT" });
  const primera = await auditar(root, block, { fallan: [a] });
  assert.deepEqual([primera.verdict, primera.culprits], ["FAIL", [a]]);
  assert.equal((await readCodeRun(root, b)).state, "AUDITING", "b espera a juzgarse con la corrección de a");
  assert.deepEqual(await lanzadas(root), [a], "la reserva de b, que espera sin titular, no retiene a la culpable");
  await entregar(root, unit, a, { contenido: 2, comun: true });
  await cerrarBloque(root, block, [a, b]);
});

// NV1 (1.8.0): el commit de la primera se llevaba el fichero entero, el de la segunda no tenía nada que guardar
// («nothing to commit») y su PASS pasaba a FAIL, con el consejo de corregir un hook que no existía.
async function entregadasALaVez(t, name, letras) {
  const { root, unit, blocks: [block] } = await proyecto(t, name, { bloques: [letras], depende: Object.fromEntries(letras.slice(1).map((letra, index) => [letra, [letras[index]]])), comparten: pisaRunner(letras) });
  const ids = letras.map((letra) => unit[letra]);
  for (const id of ids) { await entregar(root, unit, id, { comun: true, soloComun: true }); await updateWorkItem(root, id, { status: "DONE" }); }
  for (const id of ids) await updateWorkItem(root, id, { status: "AWAITING_AUDIT" });
  return { root, block, ids };
}

for (const letras of [["a", "b"], ["a", "b", "c"]]) {
  test(`NV1: ${letras.length} units aprobadas juntas que sólo cambian el mismo fichero acaban DONE, y las demás citan el commit de la primera`, async (t) => {
    const { root, block, ids } = await entregadasALaVez(t, `comun-${letras.length}`, letras);
    const base = gitIn(root, ["rev-parse", "HEAD"]);
    const auditado = await cerrarBloque(root, block, ids);
    const head = gitIn(root, ["rev-parse", "HEAD"]);
    assert.deepEqual(commitsDesde(root, base), [[RUNNER]], "un solo commit, y ninguno vacío");
    assert.deepEqual(auditado.commits[ids[0]], { sha: head, paths: [RUNNER] });
    for (const id of ids.slice(1)) {
      assert.deepEqual(auditado.commits[id], { carried_by: { unit: ids[0], sha: head } });
      assert.deepEqual((await readCodeRun(root, id)).rounds.at(-1).audit.unit_commit, { sha: head, paths: [], carried_by: ids[0] });
    }
  });
}

test("NV1: si un hook rechaza de verdad a la primera, sigue reprobando y la que depende de ella espera", async (t) => {
  const { root, block, ids: [a, b] } = await entregadasALaVez(t, "comun-hook", ["a", "b"]);
  await hookQueRechaza(root, RUNNER);
  const auditado = await auditar(root, block);
  assert.deepEqual([auditado.verdict, auditado.culprits, auditado.commits], ["FAIL", [a], { [a]: { rejected: true, paths: [RUNNER] } }]);
  assert.equal((await readCodeRun(root, b)).state, "AUDITING");
});

test("hermanas del bloque sin dependencia que se pisan no escriben a la vez, y la segunda parte de lo que se cerró de la primera", async (t) => {
  const { root, unit, blocks: [block] } = await proyecto(t, "pisa-hermanas", { bloques: [["a", "b"]], comparten: pisaRunner(["a", "b"]) });
  const { a, b } = unit;
  await startAgentSession({ project: root, provider: "claude", workItemId: a });
  assert.deepEqual(await lanzadas(root), [a]);
  assert.deepEqual(await esperando(root, b), reservada(b, a));
  await startCodeRun({ project: root, workItemId: a });
  await reclamar(root, a);
  await startCodeRun({ project: root, workItemId: b });
  await assert.rejects(reclamar(root, b), new RegExp(`RESERVATION-CONFLICT: el write-set de ${b} pisa la reserva viva de ${a}`),
    "con su developer trabajándola, la reserva de a retiene");
  assert.deepEqual(await esperando(root, b), reservada(b, a));
  await rm(unitFile(harnessPaths(root).claims, a));
  await entregar(root, unit, a, { comun: true });
  assert.deepEqual(await esperando(root, b), reservada(b, a));
  await cerrarEntrega(root, block, [a]);
  assert.deepEqual(await lanzadas(root), [b]);
  await entregar(root, unit, b, { comun: true });
  await cerrarBloque(root, block, [a, b]);
});

test("la misma pareja en bloques distintos sigue chocando: la entrega de otro bloque no es una base sobre la que construir", async (t) => {
  const { root, unit } = await proyecto(t, "pisa-bloques", { bloques: [["a", "b"], ["c"]], comparten: pisaRunner(["a", "c"]) });
  const { a, c } = unit;
  await entregar(root, unit, a, { comun: true });
  await startCodeRun({ project: root, workItemId: c });
  await assert.rejects(reclamar(root, c), new RegExp(`RESERVATION-CONFLICT: el write-set de ${c} pisa la reserva viva de ${a}`));
  assert.ok(!(await lanzadas(root)).includes(c));
});
