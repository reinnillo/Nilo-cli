import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { NEXT_TIME_BUDGET_MS, syncAgentIntegration } from "#agents/hooks";
import { harnessPaths } from "#core/paths";
import { ARCHIVED_SUFFIX } from "#core/archive-marks";
import { listDelegations } from "#agents/delegation-store";
import { listExternalRuns } from "#agents/external-runs";
import { blockRunsToSettle, liveBlockRun, liveBlockRuns, readBlockRun, unsettledBlockRuns, writeBlockRun } from "#work/block-runs";
import { settleStaleBlockRuns } from "#work/block-run-settle";
import { listUnattended } from "#autonomy/unattended-store";
import { archiveDoneWork, readStreams } from "#work/work-plan";
import { pauseStreams } from "#work/stream-pause";
import { answerExplorationOffer } from "#knowledge/exploration-offer";
import { updateRecordPath } from "#runtime/update-record";
import { SESION_HISTORICA, proyectoGrande } from "./support/large-project.mjs";

/**
 * Una decisión de `next` paga lo vivo, no la historia del proyecto (N1, 1.0.25).
 * En el proyecto del propietario el hook de contexto cortaba `next` a los 10 s
 * (#102, #107 y otra vez con 1.0.24): con 251 initiatives, 1.174 delegaciones,
 * 546 sesiones y 374 runs, cada decisión leía todo eso para quedarse con lo
 * vivo. La invariante es que las lecturas de `next` no crecen con lo asentado:
 * contar lecturas es determinista, y falla con el código de 1.0.24 (6.521
 * lecturas con 1.000 registros por almacén, frente a 520 sin historia).
 */

process.env.NILO_HOME = join(tmpdir(), `nilo-home-next-history-${process.pid}`);

const HISTORY = 400;
// El hook se mide con la historia con la que 1.0.24 ya pasaba de la mitad del presupuesto (8 s en local).
const HOOK_HISTORY = 1_000;
const UNITS = 8;
const CLI = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
const FS_READS = new URL("./support/fs-reads.mjs", import.meta.url).href;

async function lecturas(root, args) {
  const { stdout, stderr } = await new Promise((resolve, reject) => {
    execFile(process.execPath, ["--import", FS_READS, CLI, ...args, "--project", root],
      { env: { ...process.env, NILO_AGENT: "1" }, maxBuffer: 16 * 1024 * 1024 },
      (error, out, err) => (error ? reject(error) : resolve({ stdout: out, stderr: err })));
  });
  const reads = Number(/NILO_FS_READS=(\d+)/.exec(stderr)?.[1]);
  assert.ok(Number.isFinite(reads), `la precarga no informó las lecturas: ${stderr}`);
  return { payload: JSON.parse(stdout), reads };
}

/** Lo que decide `next`, sin lo que depende del reloj ni de la ruta del proyecto. */
const decision = (payload) => ({ next: payload.next?.do, in_flight: payload.in_flight?.length, blocks: payload.blocks?.length,
  out_of_band: payload.work_store?.out_of_band?.length ?? 0 });

/** La misma sesión en los dos proyectos que se comparan, y puede delegar: el paso de la unit libre es delegarla (VF3, 1.7.0). */
async function mismaSesion(root) {
  const sessions = join(harnessPaths(root).runtime, "agents", "sessions");
  await mkdir(sessions, { recursive: true });
  await writeFile(join(sessions, `${SESION_HISTORICA}.json`), JSON.stringify({ session_id: SESION_HISTORICA, default_role: "orchestrator", provider: "claude",
    started_at: new Date().toISOString(), purpose: "work", subagent_capability: { state: "reported_available", runtime: "claude-code" } }));
}

test("N1: las lecturas de next no crecen con la historia asentada del proyecto", async (t) => {
  const vivo = await proyectoGrande(t, { units: UNITS });
  const historico = await proyectoGrande(t, { units: UNITS, history: HISTORY });
  // El archivado marca lo asentado: corre al cerrar cada unit y en `upgrade`.
  await archiveDoneWork({ project: historico });
  for (const root of [vivo, historico]) await mismaSesion(root);
  const args = ["next", "--compact", "--session-id", SESION_HISTORICA];
  const base = await lecturas(vivo, args);
  const conHistoria = await lecturas(historico, args);
  t.diagnostic(`next: ${base.reads} lecturas sin historia, ${conHistoria.reads} con ${HISTORY} registros por almacén`);
  assert.match(decision(base.payload).next, /^Delegar /);
  assert.deepEqual(decision(conHistoria.payload), decision(base.payload), "la historia no cambia la decisión");
  assert.ok(conHistoria.reads - base.reads <= 10,
    `next hizo ${conHistoria.reads} lecturas con historia y ${base.reads} sin ella: lo asentado no debe leerse en cada decisión`);
});

test("N1: con un frente en pausa, next tampoco lee la historia del frente (FRE2)", async (t) => {
  const vivo = await proyectoGrande(t, { units: UNITS });
  const historico = await proyectoGrande(t, { units: UNITS, history: HISTORY });
  await archiveDoneWork({ project: historico });
  // El frente de lo vivo, con su historia archivada, queda en pausa en los dos. La propuesta de explorar ya está contestada:
  // se anota una sola vez, donde hay trabajo terminado, y esa escritura no es de cada decisión (EI1, 1.8.0).
  for (const root of [vivo, historico]) {
    await mismaSesion(root);
    await answerExplorationOffer({ project: root, answer: "later", env: {} });
    const [stream] = (await readStreams(root)).streams;
    await pauseStreams({ project: root, streams: stream.id, env: {} });
  }
  const args = ["next", "--compact", "--session-id", SESION_HISTORICA];
  const base = await lecturas(vivo, args);
  const conHistoria = await lecturas(historico, args);
  t.diagnostic(`next con un frente en pausa: ${base.reads} lecturas sin historia, ${conHistoria.reads} con ${HISTORY} registros`);
  assert.ok(conHistoria.payload.paused_streams?.length, "next enseña el frente en pausa");
  assert.ok(conHistoria.reads - base.reads <= 10,
    `next hizo ${conHistoria.reads} lecturas con historia y ${base.reads} sin ella: el avance del frente en pausa no debe leer el historial`);
});

test("N1: el resumen de una sesión que aún no dice a qué viene tampoco lee la historia (SES1)", async (t) => {
  const vivo = await proyectoGrande(t, { units: UNITS });
  const historico = await proyectoGrande(t, { units: UNITS, history: HISTORY });
  await archiveDoneWork({ project: historico });
  const nueva = "sesion-sin-proposito";
  for (const root of [vivo, historico]) {
    await writeFile(join(harnessPaths(root).runtime, "agents", "sessions", `${nueva}.json`),
      JSON.stringify({ session_id: nueva, default_role: "orchestrator", provider: "claude", started_at: new Date().toISOString(), purpose: null }));
  }
  const args = ["next", "--compact", "--session-id", nueva];
  const base = await lecturas(vivo, args);
  const conHistoria = await lecturas(historico, args);
  t.diagnostic(`resumen: ${base.reads} lecturas sin historia, ${conHistoria.reads} con ${HISTORY} registros`);
  assert.equal(conHistoria.payload.session_purpose?.state, "sin propósito");
  assert.deepEqual(conHistoria.payload.summary.streams.map((stream) => stream.id), base.payload.summary.streams.map((stream) => stream.id));
  assert.ok(conHistoria.reads - base.reads <= 10,
    `el resumen hizo ${conHistoria.reads} lecturas con historia y ${base.reads} sin ella: lo asentado no debe leerse en cada turno`);
});

test("N1: el archivado marca sólo lo asentado y los listados completos lo siguen dando", async (t) => {
  const root = await proyectoGrande(t, { units: UNITS });
  const paths = harnessPaths(root);
  const at = new Date(Date.now() - 60_000).toISOString();
  const run = async (id, record) => {
    await mkdir(join(paths.runtime, "external", id), { recursive: true });
    await writeFile(join(paths.runtime, "external", id, "run.json"), JSON.stringify({ run_id: id, provider: "codex", started_at: at, ...record }));
  };
  // Una unit viva conserva sus runs terminados: su decisión los lee.
  await run("ext-viva-aaaaaa", { status: "COMPLETED", initiative_id: "fixture", work_item_id: "fixture/U-001", delivered_at: at });
  await run("ext-corre-bbbbbb", { status: "RUNNING", initiative_id: "otra", work_item_id: "otra/U-001", heartbeat_at: new Date().toISOString() });
  await run("ext-sinentregar-cccccc", { status: "COMPLETED", initiative_id: "otra", work_item_id: "otra/U-001", delivered_at: null });
  await run("ext-asentado-dddddd", { status: "FAILED", initiative_id: "otra", work_item_id: "otra/U-001", delivered_at: at });
  const unattended = async (id, record) => {
    await mkdir(join(paths.runtime, "unattended", id), { recursive: true });
    await writeFile(join(paths.runtime, "unattended", id, "session.json"), JSON.stringify({ session_id: id, started_at: at, ...record }));
  };
  await unattended("una-nombrada-aaaaaa", { status: "COMPLETED", announced_at: at });
  await unattended("una-sinnombrar-bbbbbb", { status: "COMPLETED" });
  const delegations = join(paths.runtime, "agents", "delegations");
  const abiertas = (await listDelegations(root)).filter((entry) => ["PREPARED", "DISPATCHED"].includes(entry.status)).length;
  const cerrada = { ...(await listDelegations(root))[0], delegation_id: "cerrada-1", status: "BLOCKED", completed_at: at };
  await writeFile(join(delegations, "cerrada-1.json"), JSON.stringify(cerrada));

  const { records } = await archiveDoneWork({ project: root });
  assert.deepEqual(records, { delegations: 1, external_runs: 1, block_runs: 0, unattended: 1 });
  const marcas = async (directory) => (await readdir(directory)).filter((name) => name.endsWith(ARCHIVED_SUFFIX)).sort();
  assert.deepEqual(await marcas(delegations), [`cerrada-1${ARCHIVED_SUFFIX}`]);
  assert.deepEqual(await marcas(join(paths.runtime, "external")), [`ext-asentado-dddddd${ARCHIVED_SUFFIX}`]);
  assert.deepEqual(await marcas(join(paths.runtime, "unattended")), [`una-nombrada-aaaaaa${ARCHIVED_SUFFIX}`]);
  // Idempotente: lo marcado no se vuelve a abrir ni a marcar.
  assert.deepEqual((await archiveDoneWork({ project: root })).records, { delegations: 0, external_runs: 0, block_runs: 0, unattended: 0 });

  // Lo que lee una decisión salta lo marcado; el listado completo es el de siempre.
  assert.equal((await listDelegations(root, { includeArchived: false })).length, abiertas);
  assert.ok((await listDelegations(root)).some((entry) => entry.delegation_id === "cerrada-1"));
  assert.deepEqual((await listExternalRuns(root, {}, { includeArchived: false })).map((entry) => entry.run_id).sort(),
    ["ext-corre-bbbbbb", "ext-sinentregar-cccccc", "ext-viva-aaaaaa"]);
  assert.equal((await listExternalRuns(root)).length, 4);
  assert.deepEqual((await listUnattended(root, { includeArchived: false })).map((entry) => entry.session_id), ["una-sinnombrar-bbbbbb"]);
  assert.equal((await listUnattended(root)).length, 2);
});

test("VL1: un juicio de bloque terminado se marca y se salta; el que corre se ve y el cortado se asienta", async (t) => {
  const root = await proyectoGrande(t, { units: UNITS });
  const now = Date.now(), at = (ago) => new Date(now - ago).toISOString();
  const directory = join(harnessPaths(root).runtime, "block-runs");
  const marcas = async () => (await readdir(directory)).filter((name) => name.endsWith(ARCHIVED_SUFFIX)).map((name) => name.slice(0, -ARCHIVED_SUFFIX.length)).sort();
  const run = (id, record) => ({ run_id: `blk-${id}`, kind: "accept", block: "fixture/B-000", units: [], claim_id: null, started_at: at(3_600_000), heartbeat_at: at(3_600_000), ...record });
  // Terminado por una versión anterior: está escrito y no lleva marca.
  await mkdir(join(directory, "blk-viejo-aaaaaa"), { recursive: true });
  await writeFile(join(directory, "blk-viejo-aaaaaa", "run.json"), JSON.stringify(run("viejo-aaaaaa", { status: "COMPLETED" })));
  await writeBlockRun(root, run("corre-bbbbbb", { status: "RUNNING", heartbeat_at: at(0) }));
  await writeBlockRun(root, run("cortado-cccccc", { status: "RUNNING" }));
  assert.deepEqual((await liveBlockRuns(root)).map((entry) => entry.run_id), ["blk-corre-bbbbbb"]);
  assert.deepEqual((await unsettledBlockRuns(root)).map((entry) => entry.run_id), ["blk-cortado-cccccc"]);
  assert.equal(await blockRunsToSettle(root), true);
  assert.deepEqual((await settleStaleBlockRuns(root)).map((entry) => entry.run_id), ["blk-cortado-cccccc"]);
  assert.deepEqual(await marcas(), ["blk-cortado-cccccc", "blk-viejo-aaaaaa"]);
  assert.equal(await blockRunsToSettle(root), false, "asentado una vez, no hay nada más que hacer");
  assert.equal((await readBlockRun(root, "blk-viejo-aaaaaa")).status, "COMPLETED", "por su id se lee como siempre");
  // Se dio por muerto y volvió a latir: la máquina durmió y su supervisor sigue.
  await writeBlockRun(root, run("cortado-cccccc", { status: "RUNNING", heartbeat_at: at(0), started_at: at(7_200_000) }));
  assert.equal((await liveBlockRun(root, "fixture/B-000")).run_id, "blk-cortado-cccccc");
  await writeBlockRun(root, run("corre-bbbbbb", { status: "FAILED" }));
  assert.deepEqual(await marcas(), ["blk-corre-bbbbbb", "blk-viejo-aaaaaa"]);
});

test("N1: una initiative viva borrada por fuera de los comandos sigue saliendo como fuera de banda", async (t) => {
  const root = await proyectoGrande(t, { units: UNITS });
  await rm(join(harnessPaths(root).queue, "fixture"), { recursive: true, force: true });
  const { payload } = await lecturas(root, ["next", "--compact"]);
  assert.ok(payload.work_store?.out_of_band?.length > 0, "el diario de la initiative dice que falta lo que se borró");
});

test("N1: el hook de SessionStart entrega el estado de un proyecto con historia dentro de la mitad del presupuesto de reloj", async (t) => {
  const root = await proyectoGrande(t, { units: UNITS, history: HOOK_HISTORY });
  await archiveDoneWork({ project: root });
  await syncAgentIntegration({ project: root, apply: true });
  // La consulta de versiones de hoy ya está hecha: el arranque no lanza otra ni sale a la red.
  await mkdir(process.env.NILO_HOME, { recursive: true });
  await writeFile(updateRecordPath(), JSON.stringify({ latest: null, checked_at: new Date().toISOString() }));
  const started = Date.now();
  const stdout = await new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [join(root, ".Nilo", "hooks", "claude-context-hook.mjs")], { cwd: root },
      (error, out) => (error ? reject(error) : resolve(out)));
    child.stdin.end(JSON.stringify({ hook_event_name: "SessionStart", source: "startup", session_id: SESION_HISTORICA }));
  });
  const elapsed = Date.now() - started;
  const response = JSON.parse(stdout);
  t.diagnostic(`hook SessionStart: ${elapsed} ms de reloj con ${HOOK_HISTORY} registros por almacén`);
  assert.equal(response.systemMessage, undefined, `el hook no recalculó el estado: ${response.systemMessage}`);
  assert.match(response.hookSpecificOutput.additionalContext, /nilo-state/);
  assert.ok(elapsed < NEXT_TIME_BUDGET_MS / 2, `el hook tardó ${elapsed} ms; el techo es ${NEXT_TIME_BUDGET_MS / 2} ms, la mitad del presupuesto`);
});
