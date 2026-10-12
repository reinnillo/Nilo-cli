import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import { buildInstallPlan, applyInstallPlan } from "#install/install";
import { addWorkItem, updateWorkItem } from "#work/work-items";
import { buildConsumerStatus } from "#ui/consumer-status";
import * as consumerStatusModule from "#ui/consumer-status";
import { archiveDoneWork, writeWorkPlan } from "#work/work-plan";
import { addAuthorizedWorkItem, removeAuthorizedUnit, writeAuthorizedWorkPlan } from "./support/planning.mjs";

const execFile = promisify(execFileCallback);

async function fixture() {
  const parent = await mkdtemp(join(tmpdir(), "nilo-consumer-status-"));
  const root = join(parent, "project");
  await mkdir(root);
  // Sin repositorio, como lo instalaría init (S3, 12.1.0): retirar una unit mide su reserva con el proveedor del proyecto.
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Consumer status", scm: "none" }));
  await addAuthorizedWorkItem({ project: root, id: "UNIT-ALPHA", goal: "Implementar la primera unit del estado local", kind: "general", assignedRole: "planner", risk: "low", readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["Funciona"], tests: ["node --test"], initiativeId: "init-status" });
  await addAuthorizedWorkItem({ project: root, id: "UNIT-BRAVO", goal: "Implementar la segunda unit del estado local", kind: "general", assignedRole: "planner", risk: "medium", readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["Funciona"], tests: ["node --test"], dependsOn: ["UNIT-ALPHA"], initiativeId: "init-status" });
  await writeAuthorizedWorkPlan({ project: root, plan: { $schema: "../schema/work-plan.schema.json", schema_version: "2.0.0", initiatives: [{ id: "init-status", title: "Título no público", status: "READY", phases: [{ title: "Fase no pública", kind: "planeacion", status: "READY", blocks: [{ title: "Bloque no público", status: "READY", units: [
    { title: "Nodo no público", status: "READY", work_item_id: "UNIT-ALPHA" },
    { title: "Nodo no público", status: "READY", work_item_id: "UNIT-BRAVO" },
  ] }] }] }] } });
  return { root, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

async function treeBytes(root, relative = ".Nilo/work") {
  const base = join(root, relative);
  const entries = await readdir(base, { withFileTypes: true });
  const values = [];
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    const path = join(base, entry.name);
    const child = `${relative}/${entry.name}`;
    if (entry.isDirectory()) values.push(...await treeBytes(root, child));
    else values.push([child, await readFile(path, "utf8")]);
  }
  return values;
}

// Una initiative con una unit en el historial y otra viva tiene dos árboles y es
// una sola: la proyección los unía como dos initiatives con el mismo id y se
// declaraba inválida. Retirar una unit (10.0.0) lo produce en cada initiative viva.
test("una initiative con units archivadas y vivas es una sola; la retirada no está en el plan", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  await updateWorkItem(data.root, "UNIT-ALPHA", { status: "DONE" });
  await archiveDoneWork({ project: data.root });
  const partial = await buildConsumerStatus(data.root);
  assert.deepEqual(partial.initiatives.map((entry) => entry.id), ["init-status"]);
  assert.deepEqual(partial.initiatives[0].phases[0].units.map((unit) => [unit.id, unit.status]), [["UNIT-ALPHA", "DONE"], ["UNIT-BRAVO", "READY"]]);
  assert.equal(partial.summary.units_done, 1);

  await removeAuthorizedUnit({ project: data.root, id: "UNIT-BRAVO", reason: "La replanificación deja la unit sin sentido" });
  const removed = await buildConsumerStatus(data.root);
  assert.deepEqual(removed.initiatives[0].phases[0].units.map((unit) => unit.id), ["UNIT-ALPHA"]);
  assert.deepEqual(removed.summary.completion, { numerator: 1, denominator: 1 }, "la retirada no cuenta como pendiente");
  assert.ok(!Object.hasOwn(removed.summary.by_status, "REMOVED"), "el schema publicado del estado no cambia");
});

test("estado consumidor deriva progreso, fase y dependencias sin texto ni rutas", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const before = await treeBytes(data.root);
  const report = await buildConsumerStatus(data.root);
  const after = await treeBytes(data.root);

  assert.deepEqual(after, before, "consultar no debe mutar la cola ni sus vistas");
  assert.equal(report.schema_version, "2.0.0");
  assert.equal(report.project.name, "Consumer status");
  assert.equal(report.current.status, "READY");
  assert.deepEqual(report.summary, { units_total: 2, units_done: 0, units_remaining: 2, completion: { numerator: 0, denominator: 2 }, by_status: { READY: 2, IN_PROGRESS: 0, AWAITING_AUDIT: 0, AWAITING_SECURITY_RETEST: 0, BLOCKED: 0, DONE: 0 }, blocked_units: 0 });
  assert.deepEqual(report.initiatives[0].phases[0].units.map((unit) => unit.id), ["UNIT-ALPHA", "UNIT-BRAVO"]);
  assert.deepEqual(report.dependencies, [{ from: "UNIT-BRAVO", to: "UNIT-ALPHA", type: "DEPENDS_ON" }]);
  assert.equal(report.summary.blocked_units, 0);
  const rendered = JSON.stringify(report);
  for (const forbidden of ["Implementar la primera", "Título no público", "Fase no pública", "queue/", data.root]) assert.ok(!rendered.includes(forbidden), `no debe exponer ${forbidden}`);
  assert.equal(typeof consumerStatusModule.buildConsumerStatus, "function");
  assert.deepEqual(Object.keys(consumerStatusModule), ["buildConsumerStatus"]);
});

test("fase activa, bloqueos y progreso se derivan de las units canónicas", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  await updateWorkItem(data.root, "UNIT-ALPHA", { status: "IN_PROGRESS" });
  let report = await buildConsumerStatus(data.root);
  assert.equal(report.current.status, "IN_PROGRESS");
  await updateWorkItem(data.root, "UNIT-BRAVO", { status: "BLOCKED" });
  report = await buildConsumerStatus(data.root);
  assert.equal(report.summary.blocked_units, 1);
  for (const id of ["UNIT-ALPHA", "UNIT-BRAVO"]) await updateWorkItem(data.root, id, { status: "DONE" });
  await archiveDoneWork({ project: data.root });
  report = await buildConsumerStatus(data.root);
  assert.deepEqual(report.current, { work_item_id: null, status: "IDLE" });
  assert.deepEqual(report.summary.completion, { numerator: 2, denominator: 2 });
  assert.equal(report.summary.units_remaining, 0);
});

test("inconsistencias canónicas se rechazan explícitamente", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const unitPath = join(data.root, ".Nilo", "work", "queue", "init-status", "units", "unit-bravo.json");
  const item = JSON.parse(await readFile(unitPath, "utf8"));
  item.depends_on = ["UNIT-MISSING"];
  await writeFile(unitPath, `${JSON.stringify(item, null, 2)}\n`);
  await assert.rejects(buildConsumerStatus(data.root), /STATUS_SOURCE_(INVALID|INCONSISTENT)/);
});

test("proyecto sin Harness devuelve error tipado", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-no-status-")); t.after(() => rm(parent, { recursive: true, force: true }));
  await assert.rejects(buildConsumerStatus(parent), /HARNESS_NOT_INSTALLED/);
});

test("prioridad completa de current y resumen 0/0", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-empty-status-")); t.after(() => rm(parent, { recursive: true, force: true }));
  await applyInstallPlan(await buildInstallPlan({ project: parent, name: "Empty" }));
  const empty = await buildConsumerStatus(parent);
  assert.deepEqual(empty.current, { work_item_id: null, status: "IDLE" });
  assert.deepEqual(empty.summary.completion, { numerator: 0, denominator: 0 });
});

test("CLI status:consumer no muta y los errores no filtran texto de fuente", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const before = await treeBytes(data.root);
  const productRoot = resolve(import.meta.dirname, "..");
  const result = await execFile(process.execPath, [join(productRoot, "bin", "nilo.mjs"), "status:consumer", "--project", data.root], { cwd: productRoot });
  assert.equal(JSON.parse(result.stdout).$schema, "./schema/consumer-status.schema.json");
  assert.deepEqual(await treeBytes(data.root), before);
  await writeFile(join(data.root, ".Nilo", "work", "work-plan.json"), "C:/secret/should-never-leak");
  await assert.rejects(buildConsumerStatus(data.root), (error) => error.code === "STATUS_SOURCE_INVALID" && !error.message.includes("secret") && !error.message.includes("C:/"));
});
