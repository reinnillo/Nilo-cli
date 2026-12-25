import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { claimWorkItem } from "#work/claims";
import { getWorkItem, updateWorkItem } from "#work/work-items";
import { addQuestions } from "#work/human-gate";
import { liveReservations } from "#work/reservations";
import { unitPosition } from "#work/unit-placement";
import { patternsIntersect } from "#execution/code-unit";
import { checkedNextAction as nextAction } from "./support/next-contract.mjs";
import { CODE_UNIT } from "./support/code-cycle.mjs";
import { addAuthorizedWorkItem, withClosedSibling } from "./support/planning.mjs";

/**
 * El lote lanzable (L4, 9.0.0): `next` da todas las units que el orchestrator
 * puede delegar a la vez —las `READY` de la fase abierta, sin dependencias
 * abiertas ni preguntas pendientes, con reservas disjuntas entre sí y con las
 * vivas— y las que esperan, con su motivo.
 */

process.env.NILO_HOME = join(tmpdir(), `nilo-home-launch-${process.pid}`);

async function proyecto(t, name) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-launch-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, name);
  await mkdir(created, { recursive: true });
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Lote" }));
  const root = await resolveProject(created);
  const git = (...args) => execFileSync("git", args, { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  git("init"); git("config", "user.email", "l@e.invalid"); git("config", "user.name", "L"); git("add", "."); git("commit", "-m", "base");
  return root;
}

/**
 * El bloque de desarrollo que comparten las units de código de cada prueba: un
 * bloque se lanza con al menos dos units (A3, 9.0.0), así que el lote se mide
 * sobre un bloque, no sobre los de una unit que saldrían de repartir por ámbito.
 */
async function desarrollo(root) {
  const tree = await readFile(join(root, ".Nilo", "work", "queue", "fixture", "initiative.json"), "utf8").then(JSON.parse, () => null);
  const phase = tree?.phases.find((entry) => entry.kind === "desarrollo");
  return phase ? { initiativeId: "fixture", phase: phase.id, block: phase.blocks[0].id }
    : { initiativeId: "fixture", phaseTitle: "Construcción", phaseKind: "desarrollo", blockTitle: "Construcción", blockScope: ["src/**"] };
}

/** Cada unit se juzga con su propia prueba: el lote de estas pruebas se decide por reservas, no por aceptación compartida (PL1). */
const propia = (id) => `node --test test/${id.toLowerCase()}.test.mjs`;

/** Una unit de código con su write-set, en el bloque de desarrollo de la prueba. */
async function codigo(root, id, writeSet, extra = {}) {
  return addAuthorizedWorkItem({ project: root, id, ...(await desarrollo(root)), goal: `Unit ${id} que trabaja ${writeSet.join(", ")}`, kind: "code", risk: "medium",
    readSet: writeSet, writeSet, acceptance: ["La suite termina en verde"], tests: [propia(id)], assignedRole: "developer",
    codeUnit: { ...CODE_UNIT, id, scope: { ...CODE_UNIT.scope, read_paths: writeSet, write_paths: writeSet, max_files_changed: 10 },
      acceptance: { ...CODE_UNIT.acceptance, test_command: propia(id) } }, ...extra });
}

/**
 * Una unit del planner: el fixture la coloca en una fase de planeación, que va
 * antes si se crea primero. Su bloque tiene una hermana ya cerrada, para que se lance.
 */
async function analisis(root, id) {
  const created = await addAuthorizedWorkItem({ project: root, id, goal: `Unit ${id} que analiza el problema antes de construir`, kind: "general", risk: "low",
    readSet: [`docs/${id}.md`], writeSet: [`docs/${id}.md`], acceptance: ["El análisis queda escrito"], tests: ["node --version"],
    assignedRole: "orchestrator", deliverable: "report" });
  await withClosedSibling(root, id);
  return created;
}

async function preguntar(root, unit) {
  const { initiative_id: initiative } = await getWorkItem(root, unit);
  await addQuestions(root, initiative, [{ header: "Proveedor", question: `¿Qué proveedor usa la parte ${unit.toLowerCase().replace(/^unit-/, "")}?`,
    options: [{ label: "Uno", description: "El primero" }, { label: "Otro", description: "El segundo" }], recommended: "Uno", affects: [unit] }],
  { source: "orchestrator" });
}

const ids = (entries) => (entries ?? []).map((entry) => entry.unit);

test("L4: el lote es de la fase abierta, y lo que pisa, depende o espera al propietario queda fuera con su motivo", async (t) => {
  const root = await proyecto(t, "escenario");
  await analisis(root, "UNIT-ANALISIS");
  await codigo(root, "UNIT-A", ["src/a/**"]);
  await codigo(root, "UNIT-B", ["src/b/**"]);
  await codigo(root, "UNIT-C", ["src/a/x.mjs"]);
  await codigo(root, "UNIT-D", ["src/d/**"], { dependsOn: ["UNIT-B"] });
  await codigo(root, "UNIT-E", ["src/e/**"]);
  await preguntar(root, "UNIT-E");

  // Mientras el análisis no se cierra, la fase de desarrollo no se abre.
  const antes = (await nextAction({ project: root })).launch;
  assert.deepEqual(ids(antes.units), ["UNIT-ANALISIS"]);
  // El análisis es del orchestrator (P3, 20.0.0): lo trabaja la sesión, sin delegarlo.
  assert.equal(antes.units[0].command, "nilo claim --id UNIT-ANALISIS --owner OWNER --role orchestrator");

  await updateWorkItem(root, "UNIT-ANALISIS", { status: "DONE" });
  const lote = (await nextAction({ project: root })).launch;
  assert.notEqual(lote.phase, antes.phase);
  assert.deepEqual(ids(lote.units), ["UNIT-A", "UNIT-B"]);
  assert.ok(lote.units.every((entry) => entry.prepare === undefined && entry.opens === undefined), "una orden por unit: delegarla abre su ciclo (VF3, 1.7.0)");
  assert.equal(lote.units[0].command, "nilo next --session-id SESSION", "sin sesión identificada no inventa un lanzamiento");
  assert.deepEqual(lote.waiting.map(({ cause: _cause, ...entry }) => entry), [
    { unit: "UNIT-C", reason: "reservation", with: "UNIT-A" },
    { unit: "UNIT-D", reason: "depends_on", on: ["UNIT-B"] },
    { unit: "UNIT-E", reason: "human-gate", questions: ["Q-001"] },
  ]);
  assert.deepEqual(lote.waiting.map(({ cause }) => [cause.code, cause.evidence]), [["reservation-conflict", { with: "UNIT-A" }],
    ["dependency-open", { on: ["UNIT-B"] }], ["human-gate", { questions: ["Q-001"] }]], "cada espera del lote, con su causa (F0, 1.8.0)");

  // A trabaja: sale del lote, y C sigue esperando a su reserva viva aunque A ya no esté en él.
  await claimWorkItem({ project: root, id: "UNIT-A", owner: "dev-a", role: "developer" });
  const despues = (await nextAction({ project: root })).launch;
  assert.deepEqual(ids(despues.units), ["UNIT-B"]);
  assert.deepEqual(despues.waiting[0], { unit: "UNIT-C", reason: "reservation", with: "UNIT-A", cause: { code: "reservation-conflict", evidence: { with: "UNIT-A" } } });
});

// La invariante, sobre árboles generados: write-sets que se solapan o no,
// dependencias, units ya reclamadas o cerradas y preguntas pendientes.

const AREAS = ["src/a/**", "src/b/**", "src/a/x.mjs", "src/c/**", "src/b/y.mjs", "src/d/**", "src/c/z.mjs"];

function generador(seed) {
  let state = seed;
  return () => { state = (state * 1103515245 + 12345) % 2147483648; return state / 2147483648; };
}

for (const seed of [3, 11, 42, 2026]) {
  test(`L4: en un árbol generado (semilla ${seed}) el lote es disjunto, de la fase abierta y completo`, async (t) => {
    const random = generador(seed);
    const root = await proyecto(t, `familia-${seed}`);
    const conAnalisis = random() < 0.3;
    if (conAnalisis) await analisis(root, "UNIT-ANALISIS");
    const units = [];
    for (let index = 0; index < 6; index += 1) {
      const id = `UNIT-${index}`;
      const dependsOn = units.length && random() < 0.3 ? [units[Math.floor(random() * units.length)]] : [];
      await codigo(root, id, [AREAS[Math.floor(random() * AREAS.length)]], dependsOn.length ? { dependsOn } : {});
      units.push(id);
    }
    for (const id of units) {
      const roll = random();
      if (roll < 0.2) await updateWorkItem(root, id, { status: "DONE" });
      else if (roll < 0.4) await claimWorkItem({ project: root, id, owner: `dev-${id}`, role: "developer" }).catch(() => null);
    }
    if (random() < 0.5) await preguntar(root, units[Math.floor(random() * units.length)]);

    const payload = await nextAction({ project: root });
    const lote = payload.launch;
    assert.ok(lote, "hay trabajo abierto, así que hay lote");
    const items = new Map();
    for (const id of [...(conAnalisis ? ["UNIT-ANALISIS"] : []), ...units]) items.set(id, (await getWorkItem(root, id)).item);
    const fase = async (id) => (await unitPosition(root, lote.initiative, id)).placement?.phase;
    const abiertas = [...items.values()].filter((item) => item.status !== "DONE");
    // La fase abierta es la de la primera unit sin cerrar en orden del árbol.
    assert.equal(lote.phase, conAnalisis && items.get("UNIT-ANALISIS").status !== "DONE" ? await fase("UNIT-ANALISIS") : await fase(abiertas.find((item) => item.kind === "code")?.id ?? abiertas[0].id));
    const vivas = await liveReservations(root);
    const lanzadas = lote.units.map((entry) => items.get(entry.unit));
    for (const item of lanzadas) {
      assert.equal(item.status, "READY", `${item.id} se lanza lista`);
      assert.equal(await fase(item.id), lote.phase, `${item.id} es de la fase abierta`);
      assert.ok((item.depends_on ?? []).every((dependency) => items.get(dependency).status === "DONE"), `${item.id} no tiene dependencias abiertas`);
      assert.ok(!vivas.some((entry) => entry.unit_id !== item.id && entry.patterns.some((reserved) => item.write_set.some((path) => patternsIntersect(path, reserved)))),
        `${item.id} no pisa ninguna reserva viva`);
    }
    for (const [index, left] of lanzadas.entries()) {
      for (const right of lanzadas.slice(index + 1)) {
        assert.ok(!left.write_set.some((a) => right.write_set.some((b) => patternsIntersect(a, b))), `${left.id} y ${right.id} salen juntas y se pisan`);
      }
    }
    // Completo: toda unit lista y sin claim de la fase abierta se lanza o espera con un motivo que se sostiene.
    const enLote = new Set([...ids(lote.units), ...ids(lote.waiting)]);
    const reclamadas = new Set(vivas.filter((entry) => entry.holder).map((entry) => entry.unit_id));
    for (const item of abiertas.filter((entry) => entry.status === "READY" && !reclamadas.has(entry.id))) {
      if ((await fase(item.id)) === lote.phase) assert.ok(enLote.has(item.id), `${item.id} está lista en la fase abierta y no aparece`);
    }
    for (const espera of lote.waiting ?? []) {
      if (espera.reason === "depends_on") assert.ok(espera.on.every((dependency) => items.get(dependency).status !== "DONE"));
      if (espera.reason === "reservation") {
        const otra = items.get(espera.with);
        assert.ok(otra.write_set.some((a) => items.get(espera.unit).write_set.some((b) => patternsIntersect(a, b))), `${espera.unit} espera a ${espera.with} sin pisarla`);
      }
    }
  });
}
