import { resolveProject } from "#core/paths";
import { listDelegations } from "#agents/delegation-store";
import { t } from "#core/texts";
import { readStageSummary, readStages } from "#runtime/timing-ledger";
import { isClosed } from "#work/unit-states";
import { initiativeTrees } from "#work/work-plan";

/**
 * `nilo diagnose` (T1, 1.8.0): en qué se fue el tiempo de una unit, de una initiative o
 * de un periodo, según las etapas que cada dueño registró (`#runtime/timing-ledger`).
 *
 * - El tiempo de reloj va del primer trabajo registrado hasta que se cierra, o hasta ahora.
 *   Lo que esperó en la cola antes de empezar va aparte (`queued_ms`).
 * - Dos etapas a la vez (agentes en paralelo, una herramienta dentro de un run) se unen, no
 *   se suman: por eso los tiempos por tipo pueden pasar juntos del total.
 * - `coverage` es la parte del reloj que explica alguna etapa. Lo demás es `unknown`, con sus
 *   huecos más largos y si alguien tenía la unit reservada entonces. No se dice por qué.
 * - Un claim y un ciclo de código dicen quién tenía la unit, no qué hacía: no cuentan como
 *   explicados. Una etapa que nunca se cerró tampoco: se nombra en `open`.
 */

/** Lo que explica tiempo, con las palabras de quien lo lee. El resto de tipos son envolturas. */
export const TIME_KINDS = Object.freeze({
  model: t("el agente pensando y escribiendo"), tool: t("herramientas del agente"), "provider+tool": t("un agente en otra CLI, sin separar"),
  test: t("pruebas y comprobaciones"), exploration: t("exploración"), coordination: t("Nilo decidiendo y preparando agentes"),
  "wait-owner": t("esperando tu respuesta"), "wait-capacity": t("esperando sitio para otro agente"), "wait-provider": t("pausa de la cuenta"),
});
const ENVELOPES = new Set(["claim", "cycle"]);
const MAX_GAPS = 5;

/** Los intervalos unidos: sin solapes y en orden. */
export function united(intervals) {
  const result = [];
  for (const [start, end] of intervals.filter(([from, to]) => to > from).sort(([left], [right]) => left - right)) {
    const last = result.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end); else result.push([start, end]);
  }
  return result;
}
const lengthOf = (intervals) => intervals.reduce((sum, [start, end]) => sum + end - start, 0);
const clipped = (intervals, [from, to]) => intervals.map(([start, end]) => [Math.max(start, from), Math.min(end, to)]);
/** Lo que queda de la ventana fuera de `intervals`, ya unidos. */
function gapsOf(intervals, [from, to]) {
  const gaps = []; let at = from;
  for (const [start, end] of intervals) { if (start > at) gaps.push([at, start]); at = Math.max(at, end); }
  if (to > at) gaps.push([at, to]);
  return gaps;
}
const iso = (time) => new Date(time).toISOString();
const percentOf = (part, whole) => (whole ? Math.round((part / whole) * 1000) / 10 : null);
const invalid = (message) => Object.assign(new Error(`DIAGNOSE-FILTER: ${message}`), { code: "DIAGNOSE-FILTER" });

/** El diagnóstico de unas etapas en una ventana. `window` sin principio empieza en la primera etapa. */
export function diagnoseStages(stages, { from = null, to = null, now = Date.now() }) {
  const open = []; const timed = []; let failed = 0; let failedMs = 0; let unmeasured = 0;
  for (const stage of stages) {
    const start = Date.parse(stage.started_at ?? ""); let end = Date.parse(stage.ended_at ?? "");
    if (!Number.isFinite(start)) { unmeasured += 1; continue; }
    // Una pregunta sin contestar sigue corriendo; otra etapa sin final pudo morir sin decirlo.
    if (!Number.isFinite(end) && ["wait-owner", "claim", "cycle"].includes(stage.kind)) end = now;
    if (!Number.isFinite(end)) { open.push(stage); continue; }
    if (end < start) { unmeasured += 1; continue; }
    timed.push({ ...stage, at: [start, end] });
  }
  if (!timed.length) return { measured: false, stages: stages.length, open: open.length, unmeasured };
  const window = [from ?? Math.min(...timed.map((stage) => stage.at[0])), to ?? now];
  const inside = timed.filter((stage) => stage.at[1] >= window[0] && stage.at[0] <= window[1]);
  const kinds = {};
  for (const kind of Object.keys(TIME_KINDS)) {
    const own = inside.filter((stage) => stage.kind === kind);
    if (!own.length) continue;
    const ms = lengthOf(united(clipped(own.map((stage) => stage.at), window)));
    const lost = own.filter((stage) => stage.outcome === "FAILED");
    failed += lost.length; failedMs += lengthOf(united(clipped(lost.map((stage) => stage.at), window)));
    kinds[kind] = { what: TIME_KINDS[kind], ms, percent: percentOf(ms, window[1] - window[0]), count: own.length, ...(lost.length ? { failed: lost.length } : {}),
      sources: [...new Set(own.map((stage) => stage.source))].sort() };
  }
  const explained = united(clipped(inside.filter((stage) => !ENVELOPES.has(stage.kind)).map((stage) => stage.at), window));
  const held = united(clipped(inside.filter((stage) => stage.kind === "claim").map((stage) => stage.at), window));
  const wall = window[1] - window[0]; const covered = lengthOf(explained); const gaps = gapsOf(explained, window);
  const heldMs = (gap) => lengthOf(united(clipped(held, gap)));
  return {
    measured: true, from: iso(window[0]), to: iso(window[1]), wall_ms: wall,
    kinds: Object.fromEntries(Object.entries(kinds).sort(([, left], [, right]) => right.ms - left.ms)),
    overlap_ms: Object.values(kinds).reduce((sum, kind) => sum + kind.ms, 0) - covered,
    coverage: { ms: covered, percent: percentOf(covered, wall) },
    unknown: { ms: wall - covered, percent: percentOf(wall - covered, wall), held_ms: gaps.reduce((sum, gap) => sum + heldMs(gap), 0),
      gaps: gaps.sort((left, right) => (right[1] - right[0]) - (left[1] - left[0])).slice(0, MAX_GAPS).map((gap) => ({ from: iso(gap[0]), to: iso(gap[1]), ms: gap[1] - gap[0],
        during: heldMs(gap) >= (gap[1] - gap[0]) / 2 ? t("alguien tenía la unit reservada") : t("nadie la tenía reservada") })) },
    ...(failed ? { failed: { count: failed, ms: failedMs } } : {}),
    ...(open.length ? { open: { count: open.length, means: t("etapas que no dijeron cuándo acabaron; no cuentan"), kinds: [...new Set(open.map((stage) => stage.kind))].sort() } } : {}),
    ...(unmeasured ? { unmeasured } : {}),
  };
}

/** `nilo diagnose --id UNIT | --initiative ID | [--since ISO] [--until ISO]`. */
export async function diagnose({ project = ".", id = null, initiative = null, since = null, until = null, now = Date.now() } = {}) {
  for (const [name, value] of [["since", since], ["until", until]]) if (value && Number.isNaN(Date.parse(value))) throw invalid(t`--${name} debe ser una fecha ISO`);
  if (since && until && Date.parse(since) > Date.parse(until)) throw invalid(t("--since va después de --until"));
  if ([id, initiative, since || until].filter(Boolean).length > 1) throw invalid(t("elige una unit (--id), una initiative (--initiative) o un periodo (--since, --until)"));
  const root = await resolveProject(project);
  const [stages, { trees, items }, delegations, { through }] = await Promise.all([readStages(root), initiativeTrees(root), listDelegations(root), readStageSummary(root)]);
  const placed = new Map();
  for (const tree of trees) for (const phase of tree.phases ?? []) for (const block of phase.blocks ?? []) for (const node of block.units ?? []) placed.set(node.work_item_id, { initiative: tree.id, block: `${tree.id}/${block.id}` });
  const limits = (units, own) => {
    const closed = units.every((unit) => isClosed(items.get(unit)?.status));
    const ends = units.map((unit) => Date.parse(items.get(unit)?.updated_at ?? "")).filter(Number.isFinite);
    const created = units.map((unit) => Date.parse(items.get(unit)?.created_at ?? "")).filter(Number.isFinite);
    const to = closed && ends.length ? Math.max(...ends) : now;
    const result = diagnoseStages(own, { to, now });
    const queued = result.measured && created.length ? Date.parse(result.from) - Math.min(...created) : null;
    return { closed, ...result, ...(queued > 0 ? { queued_ms: queued } : {}) };
  };
  // Un agente de un bloque deja sus etapas con su delegación, no con cada unit.
  const unitStages = (unit) => {
    const { block, initiative: home } = placed.get(unit) ?? {};
    const mine = new Set(delegations.filter((entry) => entry.work_item_id === unit || (entry.work_item_ids ?? []).includes(unit)).map((entry) => entry.delegation_id));
    return stages.filter((stage) => stage.unit === unit || (stage.units ?? []).includes(unit) || (stage.delegation && mine.has(stage.delegation)) || (block && stage.block === block)
      // Una pregunta sin units retiene a toda su initiative.
      || (stage.kind === "wait-owner" && stage.initiative === home && !(stage.units ?? []).length));
  };
  const notes = (from) => (through && from && Date.parse(from) < Date.parse(through) ? { summarized_until: through } : {});
  if (id) {
    if (!items.has(id)) throw invalid(t`no hay unit ${id}`);
    const own = unitStages(id); const result = limits([id], own);
    // Las pausas son de la cuenta, no de la unit: se dicen, sin repartirlas.
    const pauses = result.measured ? lengthOf(united(clipped(stages.filter((stage) => stage.kind === "wait-provider").map((stage) => [Date.parse(stage.started_at), stage.ended_at ? Date.parse(stage.ended_at) : now]), [Date.parse(result.from), Date.parse(result.to)]))) : 0;
    return { schema_version: "1.0.0", unit: id, status: items.get(id).status, ...result, ...(pauses ? { account_pauses_ms: pauses } : {}), ...notes(result.from), ...reading(result) };
  }
  if (initiative) {
    const units = [...placed].filter(([, place]) => place.initiative === initiative).map(([unit]) => unit);
    if (!units.length) throw invalid(t`no hay units en la initiative ${initiative}`);
    const own = [...new Set([...units.flatMap(unitStages), ...stages.filter((stage) => stage.initiative === initiative)])];
    const result = limits(units, own);
    const slowest = units.map((unit) => ({ unit, status: items.get(unit).status, ...limits([unit], unitStages(unit)) })).filter((entry) => entry.measured)
      .sort((left, right) => right.wall_ms - left.wall_ms).slice(0, 10).map(({ unit, status, wall_ms: wall, coverage, kinds }) => ({ unit, status, wall_ms: wall, coverage_percent: coverage.percent, most: Object.keys(kinds)[0] ?? null }));
    return { schema_version: "1.0.0", initiative, units: units.length, ...result, slowest, ...notes(result.from), ...reading(result) };
  }
  const result = diagnoseStages(stages, { from: since ? Date.parse(since) : null, to: until ? Date.parse(until) : null, now });
  return { schema_version: "1.0.0", period: { since, until }, ...result, ...notes(result.from), ...reading(result) };
}

/** Qué se puede concluir y qué no. */
function reading(result) {
  if (!result.measured) return { means: t("nadie registró tiempos aquí: no se sabe en qué se fue") };
  return { means: result.coverage.percent >= 60 ? t("los tipos se solapan: no los sumes; lo desconocido es tiempo que nadie midió")
    : t("se explica menos del 60 % del tiempo: no saques una causa de lo que hay") };
}
