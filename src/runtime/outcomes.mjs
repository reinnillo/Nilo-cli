import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { readJson } from "#core/json";
import { exists, harnessPaths } from "#core/paths";
import { readRunDocuments } from "#execution/routing-trace";
import { readBlockRecord, recordedBlocks } from "#work/block-record";
import { initiativeTrees } from "#work/work-plan";
import { unitKey } from "#work/unit-ref";
import { totalTokens } from "#runtime/usage-formats";

/**
 * Los resultados del flujo (G1, 22.4.1), leídos de sus dueños en un solo sitio:
 * `nilo metrics` y la matriz del Observatorio los consumen y no tienen otra
 * definición. Hasta 22.4.0 había tres: `nilo metrics` sacaba la primera
 * auditoría de la historia del auditor por unit, la matriz del registro de
 * bloque, y `metrics:subagents` la suya; con el mismo filtro daban cifras
 * distintas, y `metrics` daba duración 0 sin datos.
 *
 * - `units`: el estado, el riesgo y el bloque de cada unit (el árbol de su initiative).
 * - `rounds`: las rondas de cada run de código de cada unit.
 * - `firstAudit`: el veredicto del primer juicio de cada bloque, del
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
        for (const node of block.units ?? []) units.set(node.work_item_id, { status: items.get(node.work_item_id)?.status ?? node.status, risk: items.get(node.work_item_id)?.risk ?? null, block: `${tree.id}/${block.id}` });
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
    // Un bloque se juzga por partes (VF2, 1.7.0): pasó a la primera si pasó la primera vez de cada una de sus units.
    const seen = new Set();
    let first = null;
    for (const entry of done) {
      const units = (entry.units ?? []).map((unit) => unit.unit);
      if (first === null || (first === "PASS" && units.some((unit) => !seen.has(unit)))) first = entry.verdict;
      for (const unit of units) seen.add(unit);
    }
    firstAudit.set(ref, first);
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

/**
 * Las medidas de cada unit (M1, 22.5.0), sobre este mismo lector y el registro
 * de consumo: la duración activa (la suma de lo medido en sus ejecuciones), sus
 * rondas, sus reintentos (redelegaciones de un mismo rol e intentos externos),
 * las auditorías de su bloque y la primera, y lo que gastó, con el perfil, el
 * ejecutor, el proveedor, el modelo y el rol de cada ejecución. Lo que no se
 * midió es `null`.
 */
export function unitMeasures(outcomes, entries, { delegations = [], externalRuns = [] } = {}) {
  const byUnit = new Map();
  const touch = (unit) => byUnit.get(unit) ?? byUnit.set(unit, []).get(unit);
  for (const entry of entries) for (const unit of new Set([entry.unit, ...(entry.units ?? [])].filter(Boolean))) touch(unit).push(entry);
  for (const unit of outcomes.units.keys()) touch(unit);
  const measures = new Map();
  for (const [unit, group] of byUnit) {
    const durations = group.map((entry) => entry.duration_ms).filter(Number.isFinite);
    const measured = group.filter((entry) => entry.tokens);
    const costs = group.map((entry) => entry.cost_usd).filter(Number.isFinite);
    const rounds = outcomes.rounds.get(unit) ?? [];
    const block = outcomes.units.get(unit)?.block ?? null;
    const roleDelegations = new Map();
    for (const delegation of delegations.filter((entry) => entry.work_item_id === unit || (entry.work_item_ids ?? []).includes(unit))) {
      roleDelegations.set(delegation.to_role, (roleDelegations.get(delegation.to_role) ?? 0) + 1);
    }
    const attempts = externalRuns.filter((run) => run.work_item_id === unit && !run.role_run).length;
    const distinct = (field) => [...new Set(group.map((entry) => entry[field] ?? null))].sort((left, right) => String(left).localeCompare(String(right)));
    measures.set(unit, {
      status: outcomes.units.get(unit)?.status ?? null, done: outcomes.units.get(unit)?.status === "DONE",
      duration_ms: durations.length ? durations.reduce((sum, value) => sum + value, 0) : null,
      rounds: rounds.length ? Math.max(...rounds) : null,
      retries: { redelegations: [...roleDelegations.values()].reduce((sum, count) => sum + Math.max(0, count - 1), 0), external_attempts: Math.max(0, attempts - 1) },
      audits: block ? (outcomes.audits.get(block) ?? []).length : 0, first_audit: block ? outcomes.firstAudit.get(block) ?? null : null,
      executions: group.length, measured: measured.length,
      tokens: measured.length ? measured.reduce((sum, entry) => sum + totalTokens(entry.tokens), 0) : null,
      cost_usd: costs.length ? costs.reduce((sum, value) => sum + value, 0) : null,
      profiles: distinct("profile"), executors: distinct("executor"), providers: distinct("provider"), models: distinct("model"), roles: distinct("role"),
      period: group.length ? { from: group.map((entry) => entry.recorded_at).sort()[0], to: group.map((entry) => entry.recorded_at).sort().at(-1) } : null,
    });
  }
  return measures;
}

/**
 * La comparación de perfiles o de ejecutores (M1, 22.5.0): por grupo, cuántas
 * units y en qué periodo (el tamaño de la muestra), y las medias de las units
 * terminadas. No mezcla lo incompatible: una unit trabajada con dos valores
 * cuenta en `mixto`; una sin ninguna ejecución medida va en `sin-medir`; las que
 * siguen en curso se cuentan, pero no entran en las medias «hasta terminar».
 */
export function compareMeasures(measures, field) {
  const groups = new Map();
  for (const [unit, measure] of measures) {
    if (!measure.executions) continue;
    const values = measure[field].filter((value) => value !== null);
    const name = !measure.measured ? "sin-medir" : values.length > 1 ? "mixto" : values[0] ?? (field === "profiles" ? "sin-perfil" : "sin-ejecutor");
    (groups.get(name) ?? groups.set(name, []).get(name)).push([unit, measure]);
  }
  const mean = (values) => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null);
  return Object.fromEntries([...groups.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([name, group]) => {
    const done = group.filter(([, measure]) => measure.done).map(([, measure]) => measure);
    const audited = done.filter((measure) => measure.first_audit);
    const periods = group.map(([, measure]) => measure.period).filter(Boolean);
    return [name, { units: group.length, done_units: done.length, in_progress: group.length - done.length,
      period: periods.length ? { from: periods.map((period) => period.from).sort()[0], to: periods.map((period) => period.to).sort().at(-1) } : null,
      duration_ms: mean(done.map((measure) => measure.duration_ms).filter(Number.isFinite)),
      rounds: mean(done.map((measure) => measure.rounds).filter(Number.isFinite)),
      retries: mean(done.map((measure) => measure.retries.redelegations + measure.retries.external_attempts)),
      first_pass: { audits: audited.length, rate: audited.length ? audited.filter((measure) => measure.first_audit === "PASS").length / audited.length : null },
      tokens_per_done_unit: mean(done.map((measure) => measure.tokens).filter(Number.isFinite)),
      cost_usd_per_done_unit: mean(done.map((measure) => measure.cost_usd).filter(Number.isFinite)) }];
  }));
}
