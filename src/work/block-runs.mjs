import { randomBytes } from "node:crypto";
import { noteDeadline } from "#core/operation-inputs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { ARCHIVED_SUFFIX, archivedIds, markArchived } from "#core/archive-marks";
import { readJson, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths } from "#core/paths";
import { forgetScopedRead, scopedList, scopedRead, scopedText } from "#core/read-scope";
import { HEARTBEAT_MS } from "#core/processes";
import { STALE_AFTER_MS } from "#agents/external-runs";
import { t } from "#core/texts";

/**
 * El almacén de los runs de bloque (BL2, 1.3.0): la aceptación y la auditoría
 * de un bloque corren desacopladas del agente que las pide, con su registro,
 * su latido y el claim del bloque a su nombre.
 *
 * Hasta 1.2.x vivían lo que vivía el comando del agente: un host que cortaba
 * el comando o un turno que terminaba dejaba el bloque tomado o soltaba el
 * claim del auditor a mitad de la suite. El latido y el plazo para darlo por
 * muerto son los de los runs externos (`HEARTBEAT_MS`, `STALE_AFTER_MS`): una
 * sola regla para todo lo que Nilo deja corriendo solo.
 *
 * El almacén sólo crece y cada decisión sólo quiere los que corren: el que
 * termina queda marcado (`#core/archive-marks`) y se salta sin abrirlo, y lo que
 * corre se lee una vez por decisión, no una por bloque (VL1, 1.8.4).
 */

export const BLOCK_RUN_HEARTBEAT_MS = HEARTBEAT_MS;
export const BLOCK_RUN_STALE_AFTER_MS = STALE_AFTER_MS;

const directory = (root) => join(harnessPaths(root).runtime, "block-runs");
const openKey = (root) => `open-block-runs:${root}`;
export const newBlockRunId = () => `blk-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;

/** El directorio de un run: su registro y el log de su supervisor. */
export function blockRunDirectory(root, runId) {
  if (!/^blk-[a-z0-9]+-[a-f0-9]{6}$/.test(String(runId ?? ""))) throw new Error(t`BLOCK-RUN-UNKNOWN: «${runId}» no es el id de un run de bloque (blk-…)`);
  return join(directory(root), runId);
}

export async function writeBlockRun(root, record) {
  await writeJsonAtomic(join(blockRunDirectory(root, record.run_id), "run.json"), record);
  // Uno dado por muerto puede volver a latir (la máquina durmió): mientras corra no lleva marca.
  if (record.status === "RUNNING") await rm(join(directory(root), `${record.run_id}${ARCHIVED_SUFFIX}`), { force: true });
  else await markArchived(directory(root), record.run_id);
  forgetScopedRead(`list:${directory(root)}`);
  forgetScopedRead(openKey(root));
  return record;
}

/** Un `RUNNING` sin latido reciente, tal como se lee: su supervisor murió. No escribe nada. */
export function withStaleCut(run, { now = Date.now() } = {}) {
  if (run.status !== "RUNNING") return run;
  const beat = Date.parse(run.heartbeat_at ?? run.started_at);
  if (Number.isFinite(beat) && now - beat < BLOCK_RUN_STALE_AFTER_MS) { noteDeadline(beat + BLOCK_RUN_STALE_AFTER_MS); return run; }
  return { ...run, status: "INTERRUPTED", finished_at: new Date(now).toISOString(), interrupted: { by: "heartbeat", last_heartbeat: run.heartbeat_at ?? null } };
}

/** El registro tal como está escrito, o null si no existe. */
export async function readBlockRunRecord(root, runId) {
  const path = join(blockRunDirectory(root, runId), "run.json");
  return (await exists(path)) ? readJson(path) : null;
}

/** El run como se lee: un `RUNNING` sin latido sale cortado. */
export async function readBlockRun(root, runId, { now = Date.now() } = {}) {
  const run = await readBlockRunRecord(root, runId);
  if (!run) throw new Error(t`BLOCK-RUN-UNKNOWN: no hay un run de bloque ${runId} en este proyecto`);
  return withStaleCut(run, { now });
}

/** Lo que no lleva marca: el texto de los que constan RUNNING y los ids de los terminados por marcar (los de antes de 1.8.4). */
function openRecords(root) {
  return scopedRead(openKey(root), async () => {
    const entries = await scopedList(directory(root));
    const archived = archivedIds(entries);
    const pending = entries.filter((entry) => entry.isDirectory() && !archived.has(entry.name));
    const running = [], unmarked = [];
    for (let offset = 0; offset < pending.length; offset += 32) {
      const texts = await Promise.all(pending.slice(offset, offset + 32).map(({ name }) => scopedText(join(directory(root), name, "run.json"))));
      for (const text of texts.filter(Boolean)) {
        const run = JSON.parse(text);
        if (run.status === "RUNNING") running.push({ text, at: String(run.started_at) });
        else unmarked.push(run.run_id);
      }
    }
    return { running: running.sort((left, right) => left.at.localeCompare(right.at)).map(({ text }) => text), unmarked };
  });
}

/** Los runs que constan RUNNING, del más antiguo al más reciente, sin el corte. */
const runningRecords = async (root) => (await openRecords(root)).running.map((text) => JSON.parse(text));

/** Si queda algo que asentar: un run que murió sin cerrarse o uno terminado sin su marca. */
export async function blockRunsToSettle(root) {
  return (await openRecords(root)).unmarked.length > 0 || (await unsettledBlockRuns(root)).length > 0;
}

/** Marca los terminados que aún no lo están (los de antes de 1.8.4). Devuelve cuántos. */
export async function archiveSettledBlockRuns(root) {
  const { unmarked } = await openRecords(root);
  for (const id of unmarked) await markArchived(directory(root), id);
  if (unmarked.length) { forgetScopedRead(`list:${directory(root)}`); forgetScopedRead(openKey(root)); }
  return unmarked.length;
}

/** Los runs vivos (RUNNING con latido reciente). */
export async function liveBlockRuns(root, { now = Date.now() } = {}) {
  return (await runningRecords(root)).filter((run) => withStaleCut(run, { now }).status === "RUNNING");
}

/** Un run vivo del bloque, si lo hay: algo suyo se está juzgando ahora. */
export async function liveBlockRun(root, block, { now = Date.now() } = {}) {
  return (await liveBlockRuns(root, { now })).find((run) => run.block === block) ?? null;
}

/**
 * El run vivo del bloque que va antes que `run`, o null si es su turno. Los de un
 * bloque juzgan de uno en uno (VF2, 1.7.0): el último en cerrar es quien hace la
 * comprobación conjunta, y dos a la vez se darían por no ser el último.
 */
export async function blockRunAhead(root, run, { now = Date.now() } = {}) {
  const order = (entry) => `${entry.started_at} ${entry.run_id}`;
  return (await liveBlockRuns(root, { now })).find((entry) => entry.block === run.block && entry.run_id !== run.run_id && order(entry) < order(run)) ?? null;
}

/** Los claims que son de un run vivo: nadie más los suelta mientras late. */
export async function liveBlockRunClaims(root, { now = Date.now() } = {}) {
  return new Set((await liveBlockRuns(root, { now })).map((run) => run.claim_id).filter(Boolean));
}

/** Los runs que murieron sin cerrarse y aún no se asentaron: su claim sigue a su nombre. */
export async function unsettledBlockRuns(root, { now = Date.now() } = {}) {
  return (await runningRecords(root)).filter((run) => withStaleCut(run, { now }).status !== "RUNNING");
}
