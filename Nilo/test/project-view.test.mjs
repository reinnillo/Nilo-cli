import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { exists, resolveProject } from "#core/paths";
import { CODE_RUN_STATES, LEGAL_TRANSITIONS } from "#execution/code-run";
import { listDelegations } from "#agents/delegation-store";
import { writeExternalRun } from "#agents/external-runs";
import { listHumanGates, readHumanGate } from "#work/human-gate";
import { runCli } from "#cli/cli";
import { getWorkItem, listWorkItems } from "#work/work-items";
import { takeLease } from "#agents/relay-state";
import { nextAction } from "#work/next";
import { setInitiativePriority } from "#work/work-plan";
import { appendBlockEntry } from "#work/block-record";
import { composeContract, writeArchitectureContract } from "#quality/architecture";
import { VIEW_SECTIONS, projectView } from "#view/project-view";
import { FIXTURE_PLACEMENT, addAuthorizedWorkItem, declareHumanGateAsPlanner, withClosedSibling } from "./support/planning.mjs";
import { UNIT, auditar, entregar, proyecto } from "./support/code-cycle.mjs";
import { classifiedFixture } from "./support/exploration.mjs";
import { pageView } from "./support/view-page.mjs";

const now = await pageView("now.js", "NowView");

/**
 * La vista del proyecto (M1, 18.1.0) es un solo modelo compuesto con los
 * lectores de los comandos: dice lo mismo que `next`, `work:list`,
 * `delegation:list` y `human-gate:list` sobre el mismo disco, y no escribe nada.
 */

async function parent(t) {
  const directory = await mkdtemp(join(tmpdir(), "nilo-vista-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function emptyProject(t) {
  const created = join(await parent(t), "vacio");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Vacio" }));
  return resolveProject(created);
}

/** Una unit de código entregada en un bloque con su hermana cerrada: el run espera al auditor. */
async function developing(t) {
  const root = await proyecto(await parent(t), "desarrollo");
  await withClosedSibling(root, UNIT);
  await entregar(root);
  return root;
}

/**
 * Ruta, tamaño y mtime de cada fichero de `.Nilo/`: lo que construir la vista
 * no puede cambiar. Desde RD2 (1.6.0) tampoco la caché de stat de las
 * instantáneas sin git: leer el árbol ya no la reescribe.
 */
async function footprint(root) {
  const entries = await readdir(join(root, ".Nilo"), { recursive: true, withFileTypes: true });
  const files = {};
  for (const entry of entries.filter((file) => file.isFile())) {
    const path = join(entry.parentPath, entry.name);
    const info = await stat(path);
    files[path] = `${info.size}:${info.mtimeMs}`;
  }
  return files;
}

/** El modelo dice lo mismo que los comandos sobre el mismo disco. */
async function agreesWithCommands(root, view) {
  const next = await nextAction({ project: root, observer: true });
  assert.deepEqual(view.now.next, next.next);
  assert.equal(view.now.active?.unit_id ?? null, next.active?.unit_id ?? null);
  const live = await listWorkItems(root);
  const shown = new Map(view.work.initiatives.flatMap((initiative) => initiative.phases.flatMap((phase) => phase.blocks.flatMap((block) => block.units)))
    .map((unit) => [unit.ref, unit.status]));
  for (const item of live) assert.equal(shown.get(item.id), item.status, item.id);
  assert.deepEqual(view.agents.delegations.map((delegation) => delegation.id).sort(),
    (await listDelegations(root)).map((delegation) => delegation.delegation_id).sort());
  assert.equal(view.gate.pending, (await listHumanGates({ project: root })).pending);
  assert.deepEqual(Object.keys(view.section_hash), [...VIEW_SECTIONS]);
}

test("un proyecto sin trabajo: la vista no tiene initiatives, ni preguntas, ni agentes, y dice el siguiente paso de next", async (t) => {
  const root = await emptyProject(t);
  const view = await projectView(root);
  assert.equal(view.project.name, "Vacio");
  assert.deepEqual(view.work.initiatives, []);
  assert.deepEqual(view.work.progress, { done: 0, closed: 0, total: 0 });
  assert.equal(view.flow.current, null);
  assert.deepEqual(view.flow.kinds.map((entry) => entry.kind), ["exploracion", "planeacion", "diseno", "desarrollo", "verificacion", "entrega"]);
  assert.ok(view.now.next.do);
  await agreesWithCommands(root, view);
  const page = now(view);
  assert.match(page, /<p class="next-do">Cuéntale al agente qué quieres construir\.<\/p>/, "«Siguiente paso» le habla al propietario");
  assert.doesNotMatch(page, /En otras sesiones/);
});

test("con el trabajo en manos de otra sesión, la página dice quién y qué, y no que esté todo hecho (EI3, 1.8.0)", async (t) => {
  const root = await developing(t);
  const { initiative_id: initiative } = await getWorkItem(root, UNIT);
  await takeLease(root, "S-otra", { initiative });
  const view = await projectView(root);
  assert.equal(view.now.elsewhere[0].initiative, initiative);
  const page = now(view);
  assert.equal(view.now.active.unit_id, UNIT, "quien mira ve en qué se trabaja, aunque lo lleve otra sesión");
  assert.ok(new RegExp('<h1 class="hero-line">([^<]*)').exec(page)[1].includes(view.now.active.goal), "dice en qué, con palabras y no con su número");
  assert.match(page, /En otras sesiones[\s\S]*Una sesión<\/b> trabaja en «[^»]+»: 1 tarea abierta/);
  await agreesWithCommands(root, view);
});

test("las partes siguen la prioridad y muestran el contrato y el último check de las apps afectadas", async (t) => {
  const root = await proyecto(await parent(t), "partes");
  for (const app of ["web", "admin"]) {
    await mkdir(join(root, "src", app), { recursive: true });
    await writeFile(join(root, "src", app, "package.json"), JSON.stringify({ name: app }));
  }
  await writeArchitectureContract(root, { ...composeContract(root, { directory: "src/web", ecosystem: "npm", architecture: "bulletproof-react" }),
    decided_by: { gate: "@proyecto", question_id: "Q-001", choice: "Bulletproof React", answered_at: new Date().toISOString() } });
  await addAuthorizedWorkItem({ project: root, initiativeId: "adelante", goal: "Documentar la entrega de las partes", kind: "general", risk: "low",
    readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["La entrega queda documentada"], tests: ["node --version"] });
  await setInitiativePriority({ project: root, initiativeId: "adelante", priority: 2 });
  // El archivo puede conservar la prioridad anterior aunque la activa ya no tenga ninguna.
  const archived = JSON.parse(await readFile(join(root, ".Nilo", "work", "queue", FIXTURE_PLACEMENT.initiativeId, "initiative.json"), "utf8"));
  await mkdir(join(root, ".Nilo", "work", "history", FIXTURE_PLACEMENT.initiativeId), { recursive: true });
  await writeFile(join(root, ".Nilo", "work", "history", FIXTURE_PLACEMENT.initiativeId, "initiative.json"), JSON.stringify({ ...archived, priority: 1 }));
  await appendBlockEntry(root, `${FIXTURE_PLACEMENT.initiativeId}/B-000`, { kind: "audit", at: "2026-01-01T00:00:00.000Z", verdict: "PASS",
    architecture_checks: [{ app: "src/web", exit_code: 0, units: [UNIT] }] });
  const view = await projectView(root);
  assert.deepEqual(view.work.parts.map((part) => part.id), ["adelante", FIXTURE_PLACEMENT.initiativeId]);
  const part = view.work.parts[1];
  assert.equal(part.progress.total, 1);
  assert.deepEqual(part.apps.map(({ app, architecture, check }) => [app, architecture, check?.exit_code ?? null]),
    [["src/admin", null, null], ["src/web", "bulletproof-react", 0]]);
  await appendBlockEntry(root, `${FIXTURE_PLACEMENT.initiativeId}/B-000`, { kind: "audit", at: "2026-01-02T00:00:00.000Z", verdict: "FAIL",
    architecture_checks: [{ app: "src/web", exit_code: 1, units: [UNIT] }] });
  assert.equal((await projectView(root)).work.parts[1].apps.find((app) => app.app === "src/web").check.exit_code, 1);
});

test("un bloque en desarrollo: la unit entregada con su run y su ronda, el avance del bloque y el flujo en desarrollo", async (t) => {
  const root = await developing(t);
  const before = await footprint(root);
  const view = await projectView(root);
  assert.deepEqual(await footprint(root), before, "construir la vista no escribe nada en .Nilo/");
  const [initiative] = view.work.initiatives;
  assert.equal(initiative.id, FIXTURE_PLACEMENT.initiativeId);
  const [block] = initiative.phases[0].blocks;
  assert.deepEqual(block.progress, { done: 1, closed: 1, total: 2 }, "la hermana archivada cuenta en el avance");
  const unit = block.units.find((entry) => entry.ref === UNIT);
  assert.equal(unit.status, "AWAITING_AUDIT");
  const { transitions, ...run } = unit.code_run;
  assert.deepEqual(run, { state: "AUDITING", round: 1, max_rounds: 3 });
  assert.deepEqual(transitions.map((entry) => [entry.from, entry.to]), [[null, "PENDING"], ["PENDING", "DEVELOPING"], ["DEVELOPING", "AUDITING"]],
    "las transiciones guardadas del run, en su orden");
  for (const node of block.units) assert.ok(await exists(join(root, node.source)), `${node.ref}: ${node.source}`);
  assert.deepEqual(view.work.run_machine, { states: CODE_RUN_STATES, transitions: LEGAL_TRANSITIONS });
  assert.deepEqual(view.flow.current, { initiative: initiative.id, phase: "P-000", kind: "desarrollo" });
  assert.equal(view.work.totals.AWAITING_AUDIT, 1);
  assert.equal(view.work.totals.DONE, 1);
  assert.ok(view.agents.delegations.some((delegation) => delegation.role === "developer" && delegation.unit === UNIT));
  await agreesWithCommands(root, view);
  assert.deepEqual((await projectView(root)).section_hash, view.section_hash, "sin cambios en disco, las huellas no cambian");
});

test("una auditoría en FAIL: el bloque lleva su último veredicto y el registro de auditorías lo cuenta", async (t) => {
  const root = await developing(t);
  await auditar(root, { result: "FAIL" });
  const view = await projectView(root);
  const record = view.audits.find((entry) => entry.block === `${FIXTURE_PLACEMENT.initiativeId}/B-000`);
  assert.equal(record.last.verdict, "FAIL");
  assert.deepEqual(record.last.culprits, [UNIT]);
  assert.equal(view.work.initiatives[0].phases[0].blocks[0].audit.verdict, "FAIL");
  await agreesWithCommands(root, view);
});

/** Los argumentos de un comando mostrado, como los parte la shell: comillas dobles y sus escapes. */
const shellWords = (command) => [...command.matchAll(/"((?:\\.|[^"\\])*)"|(\S+)/g)].map(([, quoted, bare]) => quoted?.replace(/\\(.)/g, "$1") ?? bare);

test("un Human-Gate abierto: la pregunta con sus opciones, su recomendada y el comando que la responde, y la señal en «ahora»", async (t) => {
  const root = await developing(t);
  const labels = ["Stripe", "Mercado Pago", 'El "otro" de $PAGO'];
  await declareHumanGateAsPlanner({ project: root, initiative: FIXTURE_PLACEMENT.initiativeId, questions: [{ header: "Pagos",
    question: "¿Qué proveedor de pagos usa el checkout?", options: labels.map((label) => ({ label, description: `Pagos con ${label}` })),
    recommended: "Stripe", affects: [UNIT] }] });
  const view = await projectView(root);
  assert.equal(view.now.signals.human_gate, 1);
  const [entry] = view.gate.initiatives;
  assert.match(entry.answer, /human-gate:answer --initiative/);
  const [question] = entry.questions;
  assert.equal(question.header, "Pagos");
  assert.deepEqual(question.options.map((option) => option.label), labels);
  assert.equal(question.recommended, "Stripe");
  assert.ok(question.opened_at);
  await agreesWithCommands(root, view);
  // El comando de cada opción, partido como lo parte la shell, elige esa opción y sólo esa.
  for (const option of question.options) {
    const words = shellWords(option.answer);
    assert.deepEqual(words.slice(0, 2), ["nilo", "human-gate:answer"]);
    assert.equal(words[words.indexOf("--question") + 1], question.id);
    assert.equal(words[words.indexOf("--choice") + 1], option.label);
  }
  const original = console.log;
  console.log = () => {};
  try { await runCli([...shellWords(question.options[2].answer).slice(1), "--project", root]); } finally { console.log = original; }
  const stored = (await readHumanGate(root, FIXTURE_PLACEMENT.initiativeId)).questions.find((entry) => entry.id === question.id);
  assert.equal(stored.answer.choice, labels[2]);
  const updated = await projectView(root);
  assert.deepEqual(updated.work.parts.find((part) => part.id === FIXTURE_PLACEMENT.initiativeId).decisions,
    [{ question: stored.question, answer: stored.answer }]);
  assert.ok(await exists(join(root, entry.source)), entry.source);
});

test("un proyecto recién explorado: los hallazgos por gravedad y la corrida, sin escribir nada", async (t) => {
  const { root } = await classifiedFixture(t);
  const before = await footprint(root);
  const view = await projectView(root);
  assert.deepEqual(await footprint(root), before);
  assert.equal(view.exploration.findings.length, 4);
  assert.deepEqual(view.exploration.by_severity, { critica: 0, alta: 2, media: 0, baja: 2 });
  assert.equal(view.exploration.runs.length, 1);
  assert.ok(view.exploration.findings.every((finding) => finding.title && finding.dimension));
  for (const finding of view.exploration.findings) assert.ok(await exists(join(root, finding.source)), finding.source);
  await agreesWithCommands(root, view);
});

test("los runs de otro proveedor salen junto a los subagentes: vivos, sin entregar y los últimos entregados, del registro y sin escribir nada (W1, 21.5.0)", async (t) => {
  const root = await emptyProject(t);
  const run = (run_id, fields) => writeExternalRun(root, { schema_version: "1.0.0", run_id, provider: "codex", initiative_id: "portada", access: "write",
    started_at: "2026-11-20T10:00:00.000Z", out: `.Nilo/runtime/external/${run_id}/out`, produced: [], timeout_minutes: 30, delivered_at: null, ...fields });
  await run("ext-v1-aaaaaa", { status: "COMPLETED", finished_at: "2026-11-20T10:05:00.000Z", delivered_at: "2026-11-20T10:06:00.000Z", produced: ["a.png"] });
  await run("ext-v2-bbbbbb", { status: "EXHAUSTED", finished_at: "2026-11-20T10:07:00.000Z", work_item_id: "portada/U-000" });
  await run("ext-v3-cccccc", { status: "RUNNING", started_at: new Date().toISOString(), heartbeat_at: new Date().toISOString() });
  await run("ext-v4-dddddd", { status: "FAILED", finished_at: "2026-11-20T10:09:00.000Z", delivered_at: "2026-11-20T10:10:00.000Z" });
  // Un run de antes de 21.5.0 no sabe si se entregó: va con los entregados.
  await run("ext-v0-eeeeee", { status: "COMPLETED", finished_at: "2026-11-19T10:05:00.000Z", started_at: "2026-11-19T10:00:00.000Z", delivered_at: undefined });
  const before = await footprint(root);
  const view = await projectView(root);
  assert.deepEqual(await footprint(root), before, "construir la vista no escribe");
  const shown = view.agents.external_runs;
  assert.deepEqual(shown.map((entry) => [entry.run, entry.status, entry.delivered ?? null]), [
    ["ext-v3-cccccc", "RUNNING", false], ["ext-v2-bbbbbb", "EXHAUSTED", false],
    ["ext-v4-dddddd", "FAILED", true], ["ext-v1-aaaaaa", "COMPLETED", true], ["ext-v0-eeeeee", "COMPLETED", null]]);
  assert.equal(shown[0].command, "nilo external:status --run ext-v3-cccccc --wait");
  assert.equal(typeof shown[0].heartbeat_age_s, "number");
  assert.equal(shown[1].command, "nilo external:status --run ext-v2-bbbbbb");
  assert.equal(shown[1].unit, "portada/U-000");
  assert.deepEqual(shown[3].produced, ["a.png"]);
  assert.equal(shown[3].source, ".Nilo/runtime/external/ext-v1-aaaaaa/run.json");
});
