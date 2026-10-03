import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { auditRound, developerBrief, openDebuggingTask, readCodeRun, recordDebuggerRound, recordDeveloperRound, reopenCodeRun, startCodeRun } from "#execution/code-run";
import { getWorkItem } from "#work/work-items";
import { CODE_UNIT, DIAGNOSIS, FAIL_CHECK, PASS_CHECK, UNIT, claimVivo, delegar, ejecuta, gitIn, proyecto, reclamar, runnerDePrueba } from "./support/code-cycle.mjs";
import { addAuthorizedWorkItem } from "./support/planning.mjs";
import { claimWorkItem, releaseClaim } from "#work/claims";
import { harnessPaths } from "#core/paths";
import { briefFlash, startFlash } from "#work/flash";
import { pendingCertification } from "#work/certification";
import { candidateChanges } from "#quality/candidate-plan";
import { projectForAgent } from "#cli/agent-output";
import { verifyDiffScope } from "#execution/code-unit";
import { nextAction } from "#work/next";
import { checkCliCommand } from "#cli/cli";

/**
 * Matriz del alcance del candidato (5.21.0, #65).
 *
 * El contrato «la unit sólo cambia write_paths» es del candidato, lo que la unit
 * entregó desde su base, no de la ronda. El gate medía la ronda: con la ronda
 * anterior ya commiteada, devolver a la base una ruta fuera de alcance salía como
 * violación, y dejarla como estaba pasaba. Cada fila entrega por la API pública y
 * mira el veredicto de alcance que registra la ronda y el que aplica la auditoría.
 */

process.env.NILO_HOME = join(tmpdir(), `nilo-home-candidate-scope-${process.pid}`);

const FUERA = "app/App.jsx";

/** Proyecto con una ruta fuera del write-set ya en la base, como el router del issue. */
async function conRutaFuera(t, name) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-candidate-scope-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, name);
  await escribirRutas(root, { [FUERA]: "export const rutas = [];\n" });
  gitIn(root, ["add", FUERA]); gitIn(root, ["commit", "-m", "router en la base"]);
  return { root, base: gitIn(root, ["rev-parse", "HEAD"]) };
}

async function escribirRutas(root, files) {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content, "utf8");
  }
}

function commitear(root, message) {
  gitIn(root, ["add", "-A", "--", "src", "app"]);
  if (gitIn(root, ["status", "--porcelain", "--", "src", "app"])) gitIn(root, ["commit", "-m", message]);
}

/** Registra la entrega de la ronda abierta con el claim y la delegación del developer. */
async function entregar(root, filesChanged) {
  if ((await claimVivo(root))?.role !== "developer") await reclamar(root, "developer");
  const claim = await claimVivo(root);
  const run = await recordDeveloperRound({ project: root, id: UNIT, agentId: claim.owner, claimId: claim.claim_id,
    delegationId: await delegar(root, claim.owner, "developer"),
    response: { summary: `Entrega de la ronda sobre ${filesChanged.join(", ")}`, files_changed: filesChanged, assumptions: [],
      direct_tests: [{ command: "node --version", exit_code: 0, stdout: "v", stderr: "" }] } });
  return run.rounds.at(-1);
}

async function auditar(root, result) {
  if ((await claimVivo(root))?.role !== "auditor") await reclamar(root, "auditor");
  const claim = await claimVivo(root);
  return auditRound({ project: root, id: UNIT, agentId: claim.owner, claimId: claim.claim_id, delegationId: await delegar(root, claim.owner, "auditor"),
    checkResults: [result === "PASS" ? PASS_CHECK : FAIL_CHECK], runCommand: ejecuta({ exitCode: result === "PASS" ? 0 : 1 }) });
}

const fuera = (round) => round.developer.scope_verification.violations.map((violation) => violation.path ?? violation.kind);

/** Ronda 1: la unit toca el router, fuera de su write-set, y la auditoría falla por alcance. */
async function rondaFueraDeAlcance(root, { commit }) {
  await startCodeRun({ project: root, workItemId: UNIT });
  await escribirRutas(root, { "src/vista.mjs": "export const vista = 1;\n", [FUERA]: "export const rutas = ['/vista'];\n" });
  if (commit) commitear(root, "ronda 1: vista y enlace de ruta");
  const primera = await entregar(root, ["src/vista.mjs", FUERA]);
  assert.deepEqual(fuera(primera), [FUERA], "la ronda 1 queda fuera de alcance");
  const tras = await auditar(root, "FAIL");
  assert.equal(tras.state, "DEVELOPING", "un fallo de alcance con presupuesto vuelve al developer");
}

test("devolver a la base una ruta fuera de alcance ya commiteada no es un cambio del candidato", async (t) => {
  const { root, base } = await conRutaFuera(t, "revert-commiteado");
  await rondaFueraDeAlcance(root, { commit: true });
  gitIn(root, ["checkout", base, "--", FUERA]);
  commitear(root, "ronda 2: el router vuelve a la base");
  const segunda = await entregar(root, [FUERA]);
  assert.deepEqual(segunda.developer.diff.changed_paths, [FUERA], "la ronda sí tocó el router");
  assert.equal(segunda.developer.scope_verification.ok, true, "pero el candidato ya no lo cambia");
  assert.deepEqual(segunda.developer.scope_paths, ["src/vista.mjs"]);
  assert.equal(segunda.developer.scope_base, base);
  assert.equal(segunda.pending_scope_failure, undefined);
  assert.equal((await auditar(root, "PASS")).state, "COMPLETED", "la auditoría aplica el mismo alcance");
});

test("una ruta fuera de alcance commiteada en una ronda sigue fallando en la siguiente si nadie la revierte", async (t) => {
  const { root, base } = await conRutaFuera(t, "violacion-commiteada");
  await rondaFueraDeAlcance(root, { commit: true });
  await escribirRutas(root, { "src/vista.mjs": "export const vista = 2;\n" });
  commitear(root, "ronda 2: sólo la vista");
  const segunda = await entregar(root, ["src/vista.mjs"]);
  assert.deepEqual(segunda.developer.diff.changed_paths, ["src/vista.mjs"]);
  assert.deepEqual(fuera(segunda), [FUERA], "el candidato sigue cambiando el router");
  const [violacion] = segunda.pending_scope_failure.failures;
  assert.match(violacion.recommendation, new RegExp(`git checkout ${base} -- ${FUERA}`), "la salida es volver a la base");
});

test("lo que la ronda anterior dejó sin commitear fuera de alcance sigue siendo del candidato", async (t) => {
  const { root } = await conRutaFuera(t, "violacion-sin-commitear");
  await rondaFueraDeAlcance(root, { commit: false });
  await escribirRutas(root, { "src/vista.mjs": "export const vista = 2;\n" });
  const segunda = await entregar(root, ["src/vista.mjs"]);
  assert.ok(segunda.developer.diff.pre_existing_dirty.includes(FUERA), "la ronda no lo tocó");
  assert.deepEqual(fuera(segunda), [FUERA], "pero lo entregó la ronda 1 y sigue fuera de la base");
});

test("revertir sin commitear lo que la ronda anterior dejó fuera de alcance deja el candidato dentro", async (t) => {
  const { root } = await conRutaFuera(t, "revert-sin-commitear");
  await rondaFueraDeAlcance(root, { commit: false });
  gitIn(root, ["checkout", "HEAD", "--", FUERA]);
  const segunda = await entregar(root, ["src/vista.mjs"]);
  assert.equal(segunda.developer.scope_verification.ok, true);
  assert.deepEqual(segunda.developer.scope_paths, ["src/vista.mjs"]);
});

test("un fichero ajeno sucio al abrir el run no es del candidato aunque cambie la base", async (t) => {
  const { root } = await conRutaFuera(t, "ajeno-sucio");
  await writeFile(join(root, "NOTAS.md"), "recordatorio del propietario\n", "utf8");
  await startCodeRun({ project: root, workItemId: UNIT });
  await escribirRutas(root, { "src/vista.mjs": "export const vista = 1;\n" });
  commitear(root, "ronda 1");
  const primera = await entregar(root, ["src/vista.mjs"]);
  assert.equal(primera.developer.scope_verification.ok, true);
  assert.deepEqual(primera.developer.scope_paths, ["src/vista.mjs"]);
});

test("el límite de ficheros es del candidato, no de la ronda", async (t) => {
  const { root } = await conRutaFuera(t, "limite-acumulado");
  await startCodeRun({ project: root, workItemId: UNIT });
  const lote = (from) => Object.fromEntries([0, 1, 2].map((index) => [`src/f${from + index}.mjs`, `export const f = ${from + index};\n`]));
  await escribirRutas(root, lote(0)); commitear(root, "ronda 1");
  assert.equal((await entregar(root, Object.keys(lote(0)))).developer.scope_verification.ok, true);
  await auditar(root, "FAIL");
  await escribirRutas(root, lote(3)); commitear(root, "ronda 2");
  const segunda = await entregar(root, Object.keys(lote(3)));
  assert.equal(segunda.developer.scope_verification.changed_count, 6);
  assert.deepEqual(fuera(segunda), ["max-files-changed"], "seis ficheros superan los cinco de la unit");
});

/** El run termina FAILED: el propietario descarta el candidato sin certificarlo. */
async function fallarRun(root) {
  await reclamar(root, "debugger");
  await openDebuggingTask({ project: root, id: UNIT });
  const claim = await claimVivo(root);
  await recordDebuggerRound({ project: root, id: UNIT, agentId: claim.owner, claimId: claim.claim_id,
    delegationId: await delegar(root, claim.owner, "debugger"), diagnosis: DIAGNOSIS, outcome: "FAILED" });
  assert.equal((await readCodeRun(root, UNIT)).state, "FAILED");
}

test("#65: un run nuevo sobre uno sin certificar hereda su base, y devolver a ella el router pasa el alcance", async (t) => {
  const { root, base } = await conRutaFuera(t, "run-nuevo-hereda");
  await rondaFueraDeAlcance(root, { commit: true });
  await entregar(root, [FUERA]);
  assert.equal((await auditar(root, "FAIL")).state, "ESCALATED");
  await fallarRun(root);
  const anterior = await readCodeRun(root, UNIT);
  // Otra unit mergea entre los dos runs, fuera del write-set: no es del candidato.
  await escribirRutas(root, { "lib/otro.mjs": "export const otro = 1;\n" });
  gitIn(root, ["add", "lib/otro.mjs"]); gitIn(root, ["commit", "-m", "otra unit"]);

  const nuevo = await startCodeRun({ project: root, workItemId: UNIT });
  assert.deepEqual(nuevo.inherited, { run_id: anterior.run_id, base_commit: base, delivered_paths: [FUERA, "src/vista.mjs"] });
  assert.match(nuevo.transitions[0].reason, new RegExp(`hereda la base ${base.slice(0, 12)}`));
  gitIn(root, ["checkout", base, "--", FUERA]);
  commitear(root, "el router vuelve a la base original de la unit");
  const ronda = await entregar(root, [FUERA]);
  assert.equal(ronda.developer.scope_base, base, "el alcance se mide desde la base de la unit, no desde el candidato fallido");
  assert.deepEqual(ronda.developer.scope_paths, ["src/vista.mjs"]);
  assert.equal(ronda.developer.scope_verification.ok, true);
});

test("#65: un run abierto antes de 5.21.0, sin lo heredado, no corta la cadena hasta la base de la unit", async (t) => {
  const { root, base } = await conRutaFuera(t, "cadena-anterior");
  await rondaFueraDeAlcance(root, { commit: true });
  await entregar(root, [FUERA]);
  await auditar(root, "FAIL");
  await fallarRun(root);
  // El run del issue: abierto con 5.20.2 sobre el candidato fallido, sin `inherited`.
  const intermedio = await startCodeRun({ project: root, workItemId: UNIT });
  const runPath = join(root, ".Nilo", "runtime", "code-runs", `${UNIT}.json`);
  const legado = JSON.parse(await readFile(runPath, "utf8"));
  delete legado.inherited;
  await writeFile(runPath, JSON.stringify(legado), "utf8");
  gitIn(root, ["checkout", base, "--", FUERA]);
  commitear(root, "el router vuelve a la base original de la unit");
  const medidaDesdeElFallido = await entregar(root, [FUERA]);
  assert.deepEqual(fuera(medidaDesdeElFallido), [FUERA], "sin lo heredado, el revert se mide contra el candidato fallido");
  await auditar(root, "FAIL");
  await entregar(root, []);
  await auditar(root, "FAIL");
  await fallarRun(root);

  const nuevo = await startCodeRun({ project: root, workItemId: UNIT });
  assert.equal(nuevo.inherited.run_id, intermedio.run_id);
  assert.equal(nuevo.inherited.base_commit, base, "la base es la del primer run sin certificar, no la del intermedio");
  const ronda = await entregar(root, []);
  assert.equal(ronda.developer.scope_verification.ok, true);
  assert.deepEqual(ronda.developer.scope_paths, ["src/vista.mjs"]);
});

test("un run nuevo sobre uno certificado empieza en el HEAD", async (t) => {
  const { root } = await conRutaFuera(t, "run-nuevo-certificado");
  await startCodeRun({ project: root, workItemId: UNIT });
  await escribirRutas(root, { "src/vista.mjs": "export const vista = 1;\n" });
  commitear(root, "ronda 1");
  await entregar(root, ["src/vista.mjs"]);
  if ((await claimVivo(root))?.role !== "auditor") await reclamar(root, "auditor");
  const claim = await claimVivo(root);
  const pasado = await auditRound({ project: root, id: UNIT, agentId: claim.owner, claimId: claim.claim_id,
    delegationId: await delegar(root, claim.owner, "auditor"), checkResults: [PASS_CHECK], runner: runnerDePrueba() });
  assert.equal(pasado.rounds.at(-1).audit.certification.status, "CERTIFIED");
  const nuevo = await startCodeRun({ project: root, workItemId: UNIT });
  assert.equal(nuevo.inherited, undefined);
  assert.equal(nuevo.base_commit, gitIn(root, ["rev-parse", "HEAD"]));
});

test("un run nuevo no hereda una base que la historia ya no contiene", async (t) => {
  const { root, base } = await conRutaFuera(t, "run-nuevo-reescrito");
  await rondaFueraDeAlcance(root, { commit: true });
  await entregar(root, [FUERA]);
  await auditar(root, "FAIL");
  await fallarRun(root);
  gitIn(root, ["reset", "--hard", `${base}~1`]);
  await escribirRutas(root, { "src/otra-base.mjs": "export const otra = 1;\n" });
  gitIn(root, ["add", "src/otra-base.mjs"]); gitIn(root, ["commit", "-m", "historia reescrita"]);
  const nuevo = await startCodeRun({ project: root, workItemId: UNIT });
  assert.equal(nuevo.inherited, undefined);
});

// #71 — en una rama compartida, lo que entregó otra unit no es del candidato.

const HERMANA = "UNIT-HERMANA";

/** Proyecto con una unit hermana de código cuyo write-set es `web/**`, fuera del de la unit. */
async function conHermana(t, name) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-candidate-scope-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, name);
  await addAuthorizedWorkItem({ project: root, id: HERMANA, goal: "Unit hermana que entrega la web", kind: "code",
    readSet: ["web/**"], writeSet: ["web/**"], acceptance: [PASS_CHECK.check], tests: ["node --version"], assignedRole: "developer",
    codeUnit: { ...CODE_UNIT, id: HERMANA, scope: { ...CODE_UNIT.scope, read_paths: ["web/**"], write_paths: ["web/**"], max_files_changed: 10 } } });
  gitIn(root, ["add", "-A"]);
  if (gitIn(root, ["status", "--porcelain"])) gitIn(root, ["commit", "-m", "hermana planificada"]);
  return root;
}

/** La hermana abre su run, commitea sus ficheros en la misma rama y registra la entrega con su claim y su delegación. */
async function hermanaEntrega(root, files) {
  await startCodeRun({ project: root, workItemId: HERMANA });
  const claim = await claimWorkItem({ project: root, id: HERMANA, owner: "dev-hermana", role: "developer", ttlSeconds: 900 });
  await escribirRutas(root, files);
  gitIn(root, ["add", "-A", "--", "web"]); gitIn(root, ["commit", "-m", "la hermana mergea la web"]);
  const delegationId = `delegacion-hermana-${Date.now()}`;
  const directory = join(harnessPaths(root).runtime, "agents", "delegations");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, `${delegationId}.json`), JSON.stringify({ delegation_id: delegationId, work_item_id: HERMANA,
    agent_id: "dev-hermana", to_role: "developer", status: "DISPATCHED", dispatched_at: new Date().toISOString() }), "utf8");
  const run = await recordDeveloperRound({ project: root, id: HERMANA, agentId: "dev-hermana", claimId: claim.claim_id, delegationId,
    response: { summary: "La hermana entrega su parte de la web", files_changed: Object.keys(files), assumptions: [],
      direct_tests: [{ command: "node --version", exit_code: 0, stdout: "v", stderr: "" }] } });
  assert.equal(run.rounds.at(-1).developer.scope_verification.ok, true,
    `la entrega de la hermana cae en su propio write-set: ${JSON.stringify(run.rounds.at(-1).developer.scope_verification.violations)}`);
}

function commitearSrc(root, message) {
  gitIn(root, ["add", "-A", "--", "src"]); gitIn(root, ["commit", "-m", message]);
}

/** Deja el run de la unit como lo escribía una versión anterior a 8.0.1, sin `scope_foreign` en sus entregas. */
async function sinAtribucionRegistrada(root) {
  const path = join(harnessPaths(root).codeRuns, `${UNIT}.json`);
  const run = JSON.parse(await readFile(path, "utf8"));
  for (const round of run.rounds) delete round.developer?.scope_foreign;
  for (const round of run.debug_rounds) delete round.scope_foreign;
  await writeFile(path, JSON.stringify(run), "utf8");
}

const web = (count) => Object.fromEntries(Array.from({ length: count }, (_, index) => [`web/pantalla${index}.jsx`, `export const p = ${index};\n`]));

test("#71: lo que otra unit entregó en la ventana de la ronda no es del candidato", async (t) => {
  const root = await conHermana(t, "hermana-ventana");
  await startCodeRun({ project: root, workItemId: UNIT });
  await hermanaEntrega(root, web(6));
  await escribirRutas(root, { "src/vista.mjs": "export const vista = 1;\n" });
  commitearSrc(root, "ronda 1 de la unit");
  const ronda = await entregar(root, ["src/vista.mjs"]);
  assert.ok(ronda.developer.diff.changed_paths.includes("web/pantalla0.jsx"), "el rango sigue registrando lo que contiene");
  assert.deepEqual(ronda.developer.scope_paths, ["src/vista.mjs"]);
  assert.equal(ronda.developer.scope_verification.ok, true);
});

test("#71: un run nuevo que hereda de un archivado lo que otra unit entregó no lo cuenta, con --base/--head limpios", async (t) => {
  const root = await conHermana(t, "hermana-herencia");
  await startCodeRun({ project: root, workItemId: UNIT });
  await hermanaEntrega(root, web(6));
  await escribirRutas(root, { "src/vista.mjs": "export const vista = 1;\n" });
  commitearSrc(root, "ronda 1 de la unit");
  await entregar(root, ["src/vista.mjs"]);
  await auditar(root, "FAIL");
  await entregar(root, []);
  assert.equal((await auditar(root, "FAIL")).state, "ESCALATED");
  await fallarRun(root);
  // El run del issue se archivó con 5.21.1, antes de que cada entrega registrara lo que atribuye a otro (8.0.1).
  await sinAtribucionRegistrada(root);

  const nuevo = await startCodeRun({ project: root, workItemId: UNIT });
  assert.ok(nuevo.inherited.delivered_paths.includes("web/pantalla0.jsx"), "el run archivado arrastró la entrega de la hermana");
  const base = gitIn(root, ["rev-parse", "HEAD"]);
  const propios = Object.fromEntries([1, 2, 3, 4].map((index) => [`src/informe${index}.mjs`, `export const i = ${index};\n`]));
  await escribirRutas(root, propios);
  commitearSrc(root, "ronda del run nuevo");
  const head = gitIn(root, ["rev-parse", "HEAD"]);
  if ((await claimVivo(root))?.role !== "developer") await reclamar(root, "developer");
  const claim = await claimVivo(root);
  const run = await recordDeveloperRound({ project: root, id: UNIT, agentId: claim.owner, claimId: claim.claim_id,
    delegationId: await delegar(root, claim.owner, "developer"), base, head,
    response: { summary: "Entrega del run nuevo con un rango limpio", files_changed: Object.keys(propios), assumptions: [],
      direct_tests: [{ command: "node --version", exit_code: 0, stdout: "v", stderr: "" }] } });
  const ronda = run.rounds.at(-1).developer;
  assert.deepEqual(ronda.scope_paths, [...Object.keys(propios), "src/vista.mjs"].sort());
  assert.equal(ronda.scope_verification.ok, true, "ni forbidden-path ni max-files-changed por la web de la hermana");
});

test("#71: una ruta que otra unit entregó y la unit cambió después sí es del candidato", async (t) => {
  const root = await conHermana(t, "hermana-despues");
  await startCodeRun({ project: root, workItemId: UNIT });
  await hermanaEntrega(root, web(1));
  await escribirRutas(root, { "src/vista.mjs": "export const vista = 1;\n", "web/pantalla0.jsx": "export const p = 'tocada por la unit';\n" });
  gitIn(root, ["add", "-A", "--", "src", "web"]); gitIn(root, ["commit", "-m", "la unit toca la web de la hermana"]);
  const ronda = await entregar(root, ["src/vista.mjs", "web/pantalla0.jsx"]);
  assert.deepEqual(fuera(ronda), ["web/pantalla0.jsx"]);
});

test("#71: un commit ajeno que ninguna unit registró sigue contando", async (t) => {
  const root = await conHermana(t, "ajeno-sin-registro");
  await startCodeRun({ project: root, workItemId: UNIT });
  await escribirRutas(root, { "web/manual.jsx": "export const m = 1;\n" });
  gitIn(root, ["add", "-A", "--", "web"]); gitIn(root, ["commit", "-m", "cambio manual sin unit"]);
  await escribirRutas(root, { "src/vista.mjs": "export const vista = 1;\n" });
  gitIn(root, ["add", "-A", "--", "src"]); gitIn(root, ["commit", "-m", "ronda 1 de la unit"]);
  const ronda = await entregar(root, ["src/vista.mjs"]);
  assert.deepEqual(fuera(ronda), ["web/manual.jsx"], "sin una entrega registrada no hay evidencia de que sea ajeno");
});

// #84 — units en paralelo en el mismo árbol: lo que otra escribe en curso no es del candidato.

/** La hermana abre su run y su developer la reclama, como la deja `next` al repartir un bloque en paralelo. */
async function hermanaEnCurso(root) {
  await startCodeRun({ project: root, workItemId: HERMANA });
  return claimWorkItem({ project: root, id: HERMANA, owner: "dev-hermana", role: "developer", ttlSeconds: 900 });
}

const ajenas = (round) => (round.developer.scope_foreign ?? []).map((entry) => `${entry.path}@${entry.owner}`);

test("#84: lo que una unit hermana escribe en curso, sin entregar ni commitear, no es del candidato", async (t) => {
  const root = await conHermana(t, "paralelo-sucio");
  await startCodeRun({ project: root, workItemId: UNIT });
  await hermanaEnCurso(root);
  await escribirRutas(root, { ...web(6), "src/vista.mjs": "export const vista = 1;\n" });
  const ronda = await entregar(root, ["src/vista.mjs"]);
  assert.ok(ronda.developer.diff.changed_paths.includes("web/pantalla0.jsx"), "el árbol sigue registrando lo que contiene");
  assert.deepEqual(ronda.developer.scope_paths, ["src/vista.mjs"]);
  assert.equal(ronda.developer.scope_verification.ok, true, "ni outside-write-paths ni max-files-changed por la web en curso de la hermana");
  assert.deepEqual(ajenas(ronda), Object.keys(web(6)).map((path) => `${path}@${HERMANA}`), "lo descontado queda declarado con su dueño");
});

test("#84: lo que la hermana commitea en la misma rama antes de entregarlo no es del candidato", async (t) => {
  const root = await conHermana(t, "paralelo-commit");
  await startCodeRun({ project: root, workItemId: UNIT });
  await hermanaEnCurso(root);
  await escribirRutas(root, web(6));
  gitIn(root, ["add", "-A", "--", "web"]); gitIn(root, ["commit", "-m", "la hermana commitea su parte antes de entregarla"]);
  await escribirRutas(root, { "src/vista.mjs": "export const vista = 1;\n" });
  commitearSrc(root, "ronda 1 de la unit");
  const ronda = await entregar(root, ["src/vista.mjs"]);
  assert.deepEqual(ronda.developer.scope_paths, ["src/vista.mjs"]);
  assert.equal(ronda.developer.scope_verification.ok, true);
});

test("#84: el run abierto de la hermana es dueño de su write-set aunque su claim ya no esté vivo", async (t) => {
  const root = await conHermana(t, "paralelo-sin-claim");
  await startCodeRun({ project: root, workItemId: UNIT });
  const claim = await hermanaEnCurso(root);
  await escribirRutas(root, web(2));
  await releaseClaim({ project: root, id: HERMANA, claimId: claim.claim_id, owner: claim.owner });
  await escribirRutas(root, { "src/vista.mjs": "export const vista = 1;\n" });
  const ronda = await entregar(root, ["src/vista.mjs"]);
  assert.equal(ronda.developer.scope_verification.ok, true);
  assert.deepEqual(ajenas(ronda), Object.keys(web(2)).map((path) => `${path}@${HERMANA}`));
});

test("#84: un run nuevo no hereda lo que su run anterior registró como de otro", async (t) => {
  const root = await conHermana(t, "paralelo-herencia");
  await startCodeRun({ project: root, workItemId: UNIT });
  await hermanaEnCurso(root);
  await escribirRutas(root, { ...web(2), "src/vista.mjs": "export const vista = 1;\n" });
  const primera = await entregar(root, ["src/vista.mjs"]);
  assert.deepEqual(ajenas(primera), Object.keys(web(2)).map((path) => `${path}@${HERMANA}`));
  await auditar(root, "FAIL");
  await entregar(root, []);
  assert.equal((await auditar(root, "FAIL")).state, "ESCALATED");
  await fallarRun(root);
  const nuevo = await startCodeRun({ project: root, workItemId: UNIT });
  assert.deepEqual(nuevo.inherited.delivered_paths, ["src/vista.mjs"], "lo de la hermana quedó atribuido a ella al registrarse");
});

test("#84: una unit general con el claim vivo es dueña de su write-set", async (t) => {
  const root = await conHermana(t, "paralelo-general");
  await addAuthorizedWorkItem({ project: root, id: "UNIT-DOCS", goal: "Unit general que redacta la guía", readSet: ["docs/**"],
    writeSet: ["docs/**"], acceptance: ["La guía existe"], tests: ["node --version"], assignedRole: "developer" });
  gitIn(root, ["add", "-A"]); if (gitIn(root, ["status", "--porcelain"])) gitIn(root, ["commit", "-m", "unit general planificada"]);
  await startCodeRun({ project: root, workItemId: UNIT });
  await claimWorkItem({ project: root, id: "UNIT-DOCS", owner: "dev-docs", role: "developer", ttlSeconds: 900 });
  await escribirRutas(root, { "docs/guia.md": "# Guía\n", "src/vista.mjs": "export const vista = 1;\n" });
  const ronda = await entregar(root, ["src/vista.mjs"]);
  assert.equal(ronda.developer.scope_verification.ok, true);
  assert.deepEqual(ajenas(ronda), ["docs/guia.md@UNIT-DOCS"]);
});

test("#84: un flash abierto es dueño de las rutas de su brief", async (t) => {
  const root = await conHermana(t, "paralelo-flash");
  await startCodeRun({ project: root, workItemId: UNIT });
  const flash = await startFlash({ project: root, request: "El banner de la portada muestra un precio viejo" });
  await briefFlash({ project: root, id: flash.id, agentId: "orq-flash", instruction: "Corrige el precio del banner de la portada",
    paths: ["web/banner.jsx"], test: "node --version", deploy: "node --version" });
  await escribirRutas(root, { "web/banner.jsx": "export const precio = 10;\n", "src/vista.mjs": "export const vista = 1;\n" });
  const ronda = await entregar(root, ["src/vista.mjs"]);
  assert.equal(ronda.developer.scope_verification.ok, true);
  assert.deepEqual(ajenas(ronda), [`web/banner.jsx@${flash.id}`]);
});

test("#84: lo que está en el write-set propio es siempre del candidato, aunque otro run abierto lo declare", async (t) => {
  const root = await conHermana(t, "paralelo-solapado");
  const COMPARTIDA = "UNIT-COMPARTIDA";
  await addAuthorizedWorkItem({ project: root, id: COMPARTIDA, goal: "Unit que también escribe en src/comun", kind: "code",
    readSet: ["src/comun/**"], writeSet: ["src/comun/**"], acceptance: [PASS_CHECK.check], tests: ["node --version"], assignedRole: "developer",
    codeUnit: { ...CODE_UNIT, id: COMPARTIDA, scope: { ...CODE_UNIT.scope, read_paths: ["src/comun/**"], write_paths: ["src/comun/**"] } } });
  gitIn(root, ["add", "-A"]); if (gitIn(root, ["status", "--porcelain"])) gitIn(root, ["commit", "-m", "unit solapada planificada"]);
  await startCodeRun({ project: root, workItemId: COMPARTIDA });
  await startCodeRun({ project: root, workItemId: UNIT });
  await escribirRutas(root, Object.fromEntries([0, 1, 2, 3, 4, 5].map((index) => [`src/comun/f${index}.mjs`, `export const f = ${index};\n`])));
  const ronda = await entregar(root, ["src/comun/f0.mjs"]);
  assert.deepEqual(fuera(ronda), ["max-files-changed"], "seis ficheros del write-set propio cuentan aunque otro run los declare");
  assert.deepEqual(ajenas(ronda), []);
});

test("#84: con la hermana en curso, lo que no es de nadie sigue fuera de alcance", async (t) => {
  const root = await conHermana(t, "paralelo-huerfano");
  await startCodeRun({ project: root, workItemId: UNIT });
  await hermanaEnCurso(root);
  await escribirRutas(root, { ...web(1), "lib/huerfano.mjs": "export const h = 1;\n", "src/vista.mjs": "export const vista = 1;\n" });
  const ronda = await entregar(root, ["src/vista.mjs"]);
  assert.deepEqual(fuera(ronda), ["lib/huerfano.mjs"]);
  assert.deepEqual(ajenas(ronda), [`web/pantalla0.jsx@${HERMANA}`]);
});

test("#84: la certificación del PASS no espera a que la hermana commitee lo suyo", async (t) => {
  const root = await conHermana(t, "paralelo-certifica");
  await startCodeRun({ project: root, workItemId: UNIT });
  await hermanaEnCurso(root);
  await escribirRutas(root, { ...web(2), "src/vista.mjs": "export const vista = 1;\n" });
  commitearSrc(root, "ronda 1 de la unit");
  await entregar(root, ["src/vista.mjs"]);
  await reclamar(root, "auditor");
  const claim = await claimVivo(root);
  const pasado = await auditRound({ project: root, id: UNIT, agentId: claim.owner, claimId: claim.claim_id,
    delegationId: await delegar(root, claim.owner, "auditor"), checkResults: [PASS_CHECK], runner: runnerDePrueba() });
  const certification = pasado.rounds.at(-1).audit.certification;
  assert.equal(certification.status, "CERTIFIED", `certificación: ${certification.code}: ${certification.detail}`);
});

test("#84: una entrega registrada antes de 8.0.1, que arrastró lo de la hermana, certifica sin esperar a que ella commitee", async (t) => {
  const root = await conHermana(t, "paralelo-certifica-legado");
  await startCodeRun({ project: root, workItemId: UNIT });
  await hermanaEnCurso(root);
  await escribirRutas(root, { ...web(2), "src/vista.mjs": "export const vista = 1;\n" });
  commitearSrc(root, "ronda 1 de la unit");
  await entregar(root, ["src/vista.mjs"]);
  await sinAtribucionRegistrada(root);
  await reclamar(root, "auditor");
  const claim = await claimVivo(root);
  const pasado = await auditRound({ project: root, id: UNIT, agentId: claim.owner, claimId: claim.claim_id,
    delegationId: await delegar(root, claim.owner, "auditor"), checkResults: [PASS_CHECK], runner: runnerDePrueba() });
  const certification = pasado.rounds.at(-1).audit.certification;
  assert.equal(certification.status, "CERTIFIED", `certificación: ${certification.code}: ${certification.detail}`);
});

test("#84: que la hermana siga escribiendo lo suyo no invalida el PASS pendiente de certificar", async (t) => {
  const root = await conHermana(t, "paralelo-huella");
  await startCodeRun({ project: root, workItemId: UNIT });
  await hermanaEnCurso(root);
  await escribirRutas(root, { ...web(1), "src/vista.mjs": "export const vista = 1;\n" });
  await entregar(root, ["src/vista.mjs"]);
  const pasado = await auditar(root, "PASS");
  assert.equal(pasado.state, "COMPLETED");
  assert.deepEqual(pasado.rounds.at(-1).audit.candidate.files.map((file) => file.path), ["src/vista.mjs"], "la huella es la del candidato");
  await escribirRutas(root, { "web/pantalla0.jsx": "export const p = 'la hermana sigue';\n" });
  const pendiente = await pendingCertification(root, UNIT);
  assert.equal(pendiente.ok, true, `${pendiente.code}: ${pendiente.detail}`);
});

test("#84: un PASS de 8.0.0 cuya huella incluye lo de la hermana no se invalida porque ella siga escribiendo", async (t) => {
  const root = await conHermana(t, "paralelo-huella-legado");
  await startCodeRun({ project: root, workItemId: UNIT });
  await hermanaEnCurso(root);
  await escribirRutas(root, { ...web(1), "src/vista.mjs": "export const vista = 1;\n" });
  await entregar(root, ["src/vista.mjs"]);
  await auditar(root, "PASS");
  // Como la dejaba 8.0.0: la huella del PASS tomaba el diff entero de la ronda.
  const path = join(harnessPaths(root).codeRuns, `${UNIT}.json`);
  const run = JSON.parse(await readFile(path, "utf8"));
  const audit = run.rounds.at(-1).audit;
  audit.candidate.files = [...audit.candidate.files.filter((file) => file.path !== "web/pantalla0.jsx"), { path: "web/pantalla0.jsx",
    content_sha256: createHash("sha256").update(await readFile(join(root, "web/pantalla0.jsx"))).digest("hex") }];
  await writeFile(path, JSON.stringify(run), "utf8");
  await escribirRutas(root, { "web/pantalla0.jsx": "export const p = 'la hermana sigue';\n" });
  const pendiente = await pendingCertification(root, UNIT);
  assert.equal(pendiente.ok, true, `${pendiente.code}: ${pendiente.detail}`);
  await escribirRutas(root, { "src/vista.mjs": "export const vista = 2;\n" });
  assert.equal((await pendingCertification(root, UNIT)).code, "CERTIFICATION-CANDIDATE-CHANGED", "lo propio sí invalida el PASS");
});

test("#84: la ronda siguiente no le presenta al developer lo de la hermana como suyo", async (t) => {
  const root = await conHermana(t, "paralelo-brief");
  await startCodeRun({ project: root, workItemId: UNIT });
  await hermanaEnCurso(root);
  await escribirRutas(root, { ...web(1), "src/vista.mjs": "export const vista = 1;\n" });
  await entregar(root, ["src/vista.mjs"]);
  const salida = projectForAgent("code:run:develop", await readCodeRun(root, UNIT)).last_round.developer;
  assert.deepEqual(salida.changed_paths, ["src/vista.mjs"], "la salida de code:run sólo da lo propio como cambiado");
  assert.deepEqual(salida.foreign, [{ path: "web/pantalla0.jsx", owner: HERMANA }]);
  assert.equal((await auditar(root, "FAIL")).state, "DEVELOPING");
  const { prompt } = await developerBrief({ project: root, id: UNIT });
  const modificadas = prompt.split("\n").find((line) => line.startsWith("- Rutas modificadas:"));
  assert.equal(modificadas, "- Rutas modificadas: src/vista.mjs");
  assert.match(prompt, new RegExp(`web/pantalla0\\.jsx \\(${HERMANA}\\)`), "lo ajeno se nombra con su dueño para que no lo revierta");
});

test("#84: changes dice de quién es lo que el árbol tiene sin entregar", async (t) => {
  const root = await conHermana(t, "paralelo-changes");
  await startCodeRun({ project: root, workItemId: UNIT });
  await hermanaEnCurso(root);
  await escribirRutas(root, { ...web(1), "src/vista.mjs": "export const vista = 1;\n" });
  const changes = await candidateChanges(root, UNIT);
  assert.deepEqual(changes.undelivered.find((entry) => entry.path === "web/pantalla0.jsx"),
    { path: "web/pantalla0.jsx", in_scope: false, owner: HERMANA });
  assert.equal(changes.undelivered.find((entry) => entry.path === "src/vista.mjs").owner, undefined);
});

// #84 (8.1.0) — una entrega registrada con 8.0.0 no guarda a quién atribuyó lo ajeno: midió el árbol entero.

/** La última ronda del developer como la registraba 8.0.0: lo de la hermana en el alcance, sin atribuir, y el fallo armado. */
async function comoLaRegistraba800(root) {
  const path = join(harnessPaths(root).codeRuns, `${UNIT}.json`);
  const run = JSON.parse(await readFile(path, "utf8"));
  const round = run.rounds.at(-1);
  const delivery = round.developer;
  delivery.scope_paths = [...new Set([...delivery.scope_paths, ...(delivery.scope_foreign ?? []).map((entry) => entry.path)])].sort();
  delete delivery.scope_foreign;
  delivery.scope_verification = verifyDiffScope(delivery.scope_paths, run.unit.scope);
  if (delivery.scope_verification.ok) delete round.pending_scope_failure;
  else {
    round.pending_scope_failure = { reason: "scope", failures: delivery.scope_verification.violations.map((violation) => ({
      check: `alcance declarado de la unit (${violation.kind})`, expected: violation.expected, observed: violation.observed,
      evidence: `candidato con ${delivery.scope_verification.changed_count} ruta(s): ${delivery.scope_paths.join(", ")}`,
      constraint: `write_paths: ${run.unit.scope.write_paths.join(", ")}`, recommendation: `revierte ${violation.path ?? "el exceso"}`,
      detail: violation.detail })) };
  }
  await writeFile(path, JSON.stringify(run), "utf8");
  return round;
}

/** El run de la hermana termina sin entregar: ya no escribe, y lo suyo sigue sin commitear en el árbol. */
async function hermanaAbandona(root, claim) {
  await releaseClaim({ project: root, id: HERMANA, claimId: claim.claim_id, owner: claim.owner });
  const path = join(harnessPaths(root).codeRuns, `${HERMANA}.json`);
  const run = JSON.parse(await readFile(path, "utf8"));
  const at = new Date(Date.now() + 1000).toISOString();
  run.transitions.push({ from: run.state, to: "FAILED", event: "contract-amend", actor: "plan-a", reason: "la hermana se replanifica", at });
  run.state = "FAILED"; run.updated_at = at;
  await writeFile(path, JSON.stringify(run), "utf8");
}

test("#84: una ronda registrada con 8.0.0 que arrastró lo de la hermana en curso se audita sólo con lo suyo", async (t) => {
  const root = await conHermana(t, "legado-auditoria");
  await startCodeRun({ project: root, workItemId: UNIT });
  await hermanaEnCurso(root);
  await escribirRutas(root, { ...web(6), "src/vista.mjs": "export const vista = 1;\n" });
  await entregar(root, ["src/vista.mjs"]);
  const legado = await comoLaRegistraba800(root);
  assert.deepEqual(legado.developer.scope_verification.violations.map((violation) => violation.kind).sort(),
    ["max-files-changed", ...Array(6).fill("outside-write-paths")].sort(), "8.0.0 cargaba a la unit la web de la hermana");
  const auditado = await auditar(root, "PASS");
  assert.equal(auditado.state, "COMPLETED", "ni outside-write-paths ni max-files-changed por lo que la hermana escribía");
  const ronda = auditado.rounds.at(-1);
  assert.equal(ronda.audit.scope_verification.ok, true);
  assert.deepEqual(ronda.developer.scope_paths, ["src/vista.mjs"], "la entrega queda medida con lo suyo");
  assert.deepEqual(ajenas(ronda), Object.keys(web(6)).map((path) => `${path}@${HERMANA}`), "y con lo ajeno atribuido a su dueño");
  assert.equal(ronda.pending_scope_failure, undefined);
});

test("#84: la atribución de una ronda de 8.0.0 se decide con quien escribía al registrarla, aunque ya no escriba", async (t) => {
  const root = await conHermana(t, "legado-momento");
  await startCodeRun({ project: root, workItemId: UNIT });
  const claim = await hermanaEnCurso(root);
  await escribirRutas(root, { ...web(2), "src/vista.mjs": "export const vista = 1;\n" });
  await entregar(root, ["src/vista.mjs"]);
  await comoLaRegistraba800(root);
  await hermanaAbandona(root, claim);
  const auditado = await auditar(root, "PASS");
  assert.equal(auditado.state, "COMPLETED", "al registrarse, la web era de la hermana en curso");
  assert.deepEqual(ajenas(auditado.rounds.at(-1)), Object.keys(web(2)).map((path) => `${path}@${HERMANA}`));
});

test("#84: en una ronda de 8.0.0, lo que no escribía nadie al registrarla sigue fuera de alcance", async (t) => {
  const root = await conHermana(t, "legado-huerfano");
  await startCodeRun({ project: root, workItemId: UNIT });
  await hermanaEnCurso(root);
  await escribirRutas(root, { ...web(1), "lib/huerfano.mjs": "export const h = 1;\n", "src/vista.mjs": "export const vista = 1;\n" });
  await entregar(root, ["src/vista.mjs"]);
  await comoLaRegistraba800(root);
  const auditado = await auditar(root, "PASS");
  assert.equal(auditado.state, "DEVELOPING", "el huérfano reprueba el alcance");
  const ronda = auditado.rounds.at(-1);
  assert.deepEqual(ronda.audit.scope_verification.violations.map((violation) => violation.path ?? violation.kind), ["lib/huerfano.mjs"]);
  assert.deepEqual(ajenas(ronda), [`web/pantalla0.jsx@${HERMANA}`]);
});

// #84 (8.1.0) — la ronda que gastó un FAIL de alcance de 8.0.0 por lo de la hermana se devuelve.

/** La última ronda, registrada y auditada como lo hacía 8.0.0: FAIL por el alcance que medía el árbol entero. */
async function falloDeAlcanceDe800(root) {
  const round = await comoLaRegistraba800(root);
  assert.ok(round.pending_scope_failure, "8.0.0 armaba el fallo de alcance");
  const path = join(harnessPaths(root).codeRuns, `${UNIT}.json`);
  const run = JSON.parse(await readFile(path, "utf8"));
  const target = run.rounds.at(-1);
  const at = new Date().toISOString();
  const budget = run.round < run.max_rounds;
  target.audit = { agent_id: "aud-800", result: "FAIL", checks: [], failures: target.pending_scope_failure.failures, commands: [],
    scope_verification: target.developer.scope_verification,
    classification: { class: "LOCAL_IMPLEMENTATION", origin: "derived", basis: "el diff incumple el write-set", evidence_refs: ["audit.scope_verification"] },
    recovery: budget ? { class: "LOCAL_IMPLEMENTATION", action: "retry", route: "developer", actor: "developer", consumes_round: true }
      : { class: "LOCAL_IMPLEMENTATION", action: "escalate", route: "debugger", actor: "debugger", consumes_round: false },
    recorded_at: at };
  run.transitions.push({ from: "AUDITING", to: budget ? "DEVELOPING" : "ESCALATED", event: "audit-fail", actor: "aud-800", reason: "fallo de alcance", at });
  run.state = budget ? "DEVELOPING" : "ESCALATED";
  if (budget) run.round += 1;
  else run.escalation = { created_at: at, recovery: target.audit.recovery };
  await writeFile(path, JSON.stringify(run), "utf8");
  await soltarClaim(root);
  return run;
}

async function soltarClaim(root) {
  const claim = await claimVivo(root);
  if (claim) await releaseClaim({ project: root, id: UNIT, claimId: claim.claim_id, owner: claim.owner });
}

const devolver = (root, round, extra = {}) => reopenCodeRun({ project: root, id: UNIT, agentId: "orq-a", round,
  reason: "HARNESS-SCOPE-FALSE-POSITIVE", ...extra });

test("#84: la ronda que un FAIL de alcance de 8.0.0 gastó por lo de la hermana en curso se devuelve", async (t) => {
  const root = await conHermana(t, "devolver-ronda");
  await startCodeRun({ project: root, workItemId: UNIT });
  await hermanaEnCurso(root);
  await escribirRutas(root, { ...web(6), "src/vista.mjs": "export const vista = 1;\n" });
  await entregar(root, ["src/vista.mjs"]);
  const fallido = await falloDeAlcanceDe800(root);
  assert.equal(fallido.state, "DEVELOPING");
  assert.equal(fallido.round, 2, "la unit está en su última ronda sin defecto propio");

  const devuelto = await devolver(root, 1);
  assert.equal(devuelto.state, "DEVELOPING");
  assert.equal(devuelto.round, 2);
  assert.equal(devuelto.max_rounds, 3, "la ronda gastada por el arnés no cuenta para el presupuesto");
  assert.equal(devuelto.rounds[0].voided.reason, "HARNESS-SCOPE-FALSE-POSITIVE");
  const registro = devuelto.round_returns.at(-1);
  assert.equal(registro.round, 1);
  assert.equal(registro.agent_id, "orq-a");
  assert.equal(registro.audit.agent_id, "aud-800", "cita la auditoría que gastó la ronda");
  assert.equal(registro.remeasured.verification.ok, true);
  assert.deepEqual(registro.remeasured.foreign.map((entry) => entry.owner), Array(6).fill(HERMANA));
  assert.equal((await readCodeRun(root, UNIT)).max_rounds, 3, "persistido");
});

test("#84: devolver la ronda que agotó el presupuesto reabre el desarrollo de una unit escalada", async (t) => {
  const root = await conHermana(t, "devolver-escalada");
  await startCodeRun({ project: root, workItemId: UNIT });
  await hermanaEnCurso(root);
  await escribirRutas(root, { ...web(6), "src/vista.mjs": "export const vista = 1;\n" });
  await entregar(root, ["src/vista.mjs"]);
  await falloDeAlcanceDe800(root);
  await entregar(root, ["src/vista.mjs"]);
  const escalado = await falloDeAlcanceDe800(root);
  assert.equal(escalado.state, "ESCALATED");

  const devuelto = await devolver(root, 2);
  assert.equal(devuelto.state, "DEVELOPING", "con presupuesto, el fallo de alcance era un reintento del developer");
  assert.equal(devuelto.round, 3);
  assert.equal(devuelto.max_rounds, 3);
  assert.equal(devuelto.escalation, null);
  assert.equal(devuelto.round_returns.at(-1).escalation.recovery.route, "debugger", "la escalación anulada queda en el registro");
  assert.equal((await getWorkItem(root, UNIT)).item.status, "READY", "la unit vuelve a manos del developer");
  const segunda = await devolver(root, 1);
  assert.equal(segunda.max_rounds, 4, "cada ronda gastada por el arnés se devuelve una vez");
  await assert.rejects(devolver(root, 1), /CODE-RUN-REOPEN-NOT-APPLICABLE: .*ya se devolvió/);
});

test("#84: no se devuelve una ronda cuyo FAIL de alcance sostiene la regla de atribución", async (t) => {
  const root = await conHermana(t, "devolver-huerfano");
  await startCodeRun({ project: root, workItemId: UNIT });
  await hermanaEnCurso(root);
  await escribirRutas(root, { ...web(1), "lib/huerfano.mjs": "export const h = 1;\n", "src/vista.mjs": "export const vista = 1;\n" });
  await entregar(root, ["src/vista.mjs"]);
  await falloDeAlcanceDe800(root);
  const antes = await readFile(join(harnessPaths(root).codeRuns, `${UNIT}.json`), "utf8");
  await assert.rejects(devolver(root, 1), /CODE-RUN-REOPEN-NOT-APPLICABLE: .*lib\/huerfano\.mjs/);
  assert.equal(await readFile(join(harnessPaths(root).codeRuns, `${UNIT}.json`), "utf8"), antes, "no se escribió nada");
});

test("#84: no se devuelve una ronda con atribución registrada ni una que falló por la aceptación", async (t) => {
  const root = await conHermana(t, "devolver-no-aplica");
  await startCodeRun({ project: root, workItemId: UNIT });
  await hermanaEnCurso(root);
  await escribirRutas(root, { ...web(1), "lib/huerfano.mjs": "export const h = 1;\n", "src/vista.mjs": "export const vista = 1;\n" });
  await entregar(root, ["src/vista.mjs"]);
  assert.equal((await auditar(root, "PASS")).state, "DEVELOPING", "8.1.0 registró la atribución y el huérfano reprueba");
  await assert.rejects(devolver(root, 1), /CODE-RUN-REOPEN-NOT-APPLICABLE/);
  await rm(join(root, "lib"), { recursive: true, force: true });
  await entregar(root, ["src/vista.mjs"]);
  assert.equal((await auditar(root, "FAIL")).state, "ESCALATED");
  await assert.rejects(devolver(root, 2), /CODE-RUN-REOPEN-NOT-APPLICABLE: .*aceptación/);
});

test("#84: next propone devolver la ronda que gastó el arnés, con un comando que la CLI acepta", async (t) => {
  const root = await conHermana(t, "devolver-next");
  await startCodeRun({ project: root, workItemId: UNIT });
  const claim = await hermanaEnCurso(root);
  await escribirRutas(root, { ...web(6), "src/vista.mjs": "export const vista = 1;\n" });
  await entregar(root, ["src/vista.mjs"]);
  await falloDeAlcanceDe800(root);
  // La hermana sigue en DEVELOPING sin claim; la unit es la que tiene developer.
  await releaseClaim({ project: root, id: HERMANA, claimId: claim.claim_id, owner: claim.owner });
  await reclamar(root, "developer");
  const { next } = await nextAction({ project: root });
  assert.equal(next.command, `nilo code:run:reopen --id ${UNIT} --agent-id ID --round 1 --reason HARNESS-SCOPE-FALSE-POSITIVE`);
  assert.match(next.why, new RegExp(HERMANA));
  assert.equal(next.guide, "debugging");
  assert.equal(checkCliCommand(next.command.replace("--agent-id ID", "--agent-id orq-a")).ok, true);
  await devolver(root, 1);
  assert.doesNotMatch((await nextAction({ project: root })).next.command, /code:run:reopen/, "devuelta, next sigue con el ciclo");
});

test("#84: una ronda devuelta no cuenta como repetición ni en el dossier de escalación", async (t) => {
  const root = await conHermana(t, "devolver-repeticion");
  await startCodeRun({ project: root, workItemId: UNIT });
  const claim = await hermanaEnCurso(root);
  await escribirRutas(root, { ...web(6), "src/vista.mjs": "export const vista = 1;\n" });
  await entregar(root, ["src/vista.mjs"]);
  const fallida = (await falloDeAlcanceDe800(root)).rounds[0].audit.failures;
  await devolver(root, 1);
  // La hermana deja de escribir y su web sigue en el árbol: ahora sí reprueba, con el mismo check y observado.
  await hermanaAbandona(root, claim);
  await entregar(root, ["src/vista.mjs"]);
  const segunda = await auditar(root, "PASS");
  const auditoria = segunda.rounds.at(-1).audit;
  assert.ok(auditoria.failures.some((failure) => fallida.some((previa) => previa.check === failure.check && previa.observed === failure.observed)),
    "el fallo repite el de la ronda devuelta");
  assert.equal(auditoria.classification.class, "LOCAL_IMPLEMENTATION", "la ronda devuelta no hace de éste un REPEATED_FAILURE");
  assert.equal(segunda.state, "DEVELOPING", "con el presupuesto devuelto, la unit reintenta");
  await entregar(root, ["src/vista.mjs"]);
  const escalado = await auditar(root, "PASS");
  assert.equal(escalado.state, "ESCALATED");
  assert.deepEqual(escalado.escalation.audit_reports.map((report) => report.round), [2, 3], "el dossier no lista la ronda devuelta");
});

test("el debugger que devuelve a la base la ruta fuera de alcance no necesita autorización", async (t) => {
  const { root, base } = await conRutaFuera(t, "debugger-revert");
  await rondaFueraDeAlcance(root, { commit: true });
  await entregar(root, [FUERA]);
  assert.equal((await auditar(root, "FAIL")).state, "ESCALATED");
  await reclamar(root, "debugger");
  await openDebuggingTask({ project: root, id: UNIT });
  gitIn(root, ["checkout", base, "--", FUERA]);
  commitear(root, "debugger: el router vuelve a la base");
  const claim = await claimVivo(root);
  const run = await recordDebuggerRound({ project: root, id: UNIT, agentId: claim.owner, claimId: claim.claim_id,
    delegationId: await delegar(root, claim.owner, "debugger"), diagnosis: DIAGNOSIS, outcome: "AUDITING" });
  const vuelta = run.debug_rounds.at(-1);
  assert.equal(vuelta.scope_verification.ok, true);
  assert.deepEqual(vuelta.scope_paths, ["src/vista.mjs"]);
  assert.equal((await readCodeRun(root, UNIT)).state, "AUDITING");
});
