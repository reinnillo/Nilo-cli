import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { readJson } from "#core/json";
import { exists, harnessPaths } from "#core/paths";
import { readRunDocuments } from "#execution/routing-trace";
import { readBlockRecord, recordedBlocks } from "#work/block-record";
import { initiativeTrees } from "#work/work-plan";
import { unitKey } from "#work/unit-ref";

/**
 * Los resultados del flujo (G1, 22.4.1), leídos de sus dueños en un solo sitio:
 * `nilo metrics` y la matriz del Observatorio los consumen y no tienen otra
 * definición. Hasta 22.4.0 había tres: `nilo metrics` sacaba la primera
 * auditoría de la historia del auditor por unit, la matriz del registro de
 * bloque, y `metrics:subagents` la suya; con el mismo filtro daban cifras
 * distintas, y `metrics` daba duración 0 sin datos.
 *
 * - `units`: el estado y el bloque de cada unit (el árbol de su initiative).
 * - `rounds`: las rondas de cada run de código de cada unit.
 * - `firstAudit`: el veredicto de la primera auditoría de cada bloque, del
 *   registro de bloque (su dueño desde 9.0.0). Una unit anterior a 9.0.0 sin
 *   registro queda sin auditoría de bloque: no se infiere de su historia.
 * - `audits`: cada auditoría de cada bloque, con quién la hizo.
 * - `durations`: la duración activa medida de cada unit (la suma de lo que
 *   midieron sus eventos), o `null` si nada se midió: nunca 0.
 * - `histories`: la historia de cada unit, de la que salen las de arriba.
 *
 * Lo que no se midió es `null`, nunca 0.
 */
export async function readOutcomes(root, { id = null } = {}) {
  const [histories, { trees, items }, documents, blocks] = await Promise.all([unitHistories(root, { id }), initiativeTrees(root), readRunDocuments(root, { id }), recordedBlocks(root)]);
  const units = new Map();
  for (const tree of trees) {
    for (const phase of tree.phases ?? []) {
      for (const block of phase.blocks ?? []) {
        for (const node of block.units ?? []) units.set(node.work_item_id, { status: items.get(node.work_item_id)?.status ?? node.status, block: `${tree.id}/${block.id}` });
      }
    }
  }
  const rounds = new Map();
  for (const document of documents) {
    if (Number.isFinite(document.round) && document.round > 0) (rounds.get(document.unit_id) ?? rounds.set(document.unit_id, []).get(document.unit_id)).push(document.round);
  }
  const firstAudit = new Map();
  const audits = new Map();
  for (const ref of blocks) {
    const done = (await readBlockRecord(root, ref)).entries.filter((entry) => entry.kind === "audit" && entry.verdict);
    if (!done.length) continue;
    firstAudit.set(ref, done[0].verdict);
    audits.set(ref, done.map((entry) => ({ verdict: entry.verdict, auditor: entry.auditor ?? null })));
  }
  const durations = new Map(histories.map((history) => {
    const measured = (history.events ?? []).map((event) => event.duration_ms).filter(Number.isFinite);
    return [history.work_item_id, measured.length ? measured.reduce((sum, value) => sum + value, 0) : null];
  }));
  return { histories, units, rounds, firstAudit, audits, durations };
}

/** Las historias por unit, de la carpeta de eventos y de la del archivo; una sola vez cada una. */
async function unitHistories(root, { id = null } = {}) {
  const paths = harnessPaths(root);
  const histories = [];
  const seen = new Set();
  for (const directory of [paths.workHistoryEvents, paths.history]) {
    if (!(await exists(directory))) continue;
    for (const name of (await readdir(directory)).filter((entry) => entry.endsWith(".json") && (!id || entry === `${unitKey(id)}.json`)).sort()) {
      if (seen.has(name)) continue;
      histories.push(await readJson(join(directory, name)));
      seen.add(name);
    }
  }
  return histories;
}

const average = (values) => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null);

/** Las rondas de los runs de estas units: cuántos runs y su media, o `null` sin runs. */
export function roundsOf(outcomes, unitIds) {
  const runs = unitIds.flatMap((unit) => outcomes.rounds.get(unit) ?? []);
  return { runs: runs.length, avg: average(runs) };
}

/** Los bloques de estas units (y los nombrados) con primera auditoría, y cuántos la pasaron. */
export function firstPassOf(outcomes, { units = [], blocks = [] } = {}) {
  const refs = [...new Set([...blocks, ...units.map((unit) => outcomes.units.get(unit)?.block)].filter(Boolean))].filter((ref) => outcomes.firstAudit.has(ref));
  const passed = refs.filter((ref) => outcomes.firstAudit.get(ref) === "PASS").length;
  return { audits: refs.length, passed, rate: refs.length ? passed / refs.length : null };
}

/** Las auditorías que hicieron estos agentes: cuántas juzgaron (PASS o FAIL) y cuántas pasaron. */
export function auditsBy(outcomes, agentIds) {
  const agents = new Set(agentIds.filter(Boolean));
  const judged = [...outcomes.audits.values()].flat().filter((entry) => agents.has(entry.auditor) && ["PASS", "FAIL"].includes(entry.verdict));
  const passed = judged.filter((entry) => entry.verdict === "PASS").length;
  return { count: judged.length, passed, rate: judged.length ? passed / judged.length : null };
}
