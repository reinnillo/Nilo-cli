import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { auditRound, openDebuggingTask, readCodeRun, recordDebuggerRound, recordDeveloperRound, startCodeRun } from "#execution/code-run";
import { DIAGNOSIS, FAIL_CHECK, PASS_CHECK, UNIT, claimVivo, delegar, ejecuta, gitIn, proyecto, reclamar } from "./support/code-cycle.mjs";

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
