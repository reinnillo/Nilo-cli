import { resolveProject } from "#core/paths";
import { agentPaths, listDelegations, readDirectory } from "#agents/delegation-store";
import { listUnattended } from "#autonomy/unattended-store";
import { INSPECT_MOTIVE } from "#autonomy/inspection-schedule";
import { t } from "#core/texts";
import { readRunDocuments } from "#execution/routing-trace";
import { readOutcomes, unitMeasures } from "#runtime/outcomes";
import { readStageSummary, readStages } from "#runtime/timing-ledger";
import { readUsage } from "#runtime/usage-ledger";
import { totalTokens } from "#runtime/usage-formats";
import { lintPlan } from "#work/plan-lint";
import { initiativeTrees } from "#work/work-plan";
import { isClosed } from "#work/unit-states";

/**
 * `nilo metrics:flow` (ME1, 1.5.0): las medidas con las que se compara si el
 * trabajo de agentes mejoró, antes y después, sobre un periodo o una
 * initiative. No tiene registro propio: cruza los que ya existen, cada uno de
 * su dueño, y cada medida dice de dónde sale.
 *
 * - Consumo: el registro de consumo (`#runtime/usage-ledger`), por unit
 *   terminada (con lo que gastó en cualquier momento) y por ejecución de
 *   subagente o run de rol en el periodo; los turnos del orchestrator, de sus
 *   mediciones de sesión.
 * - Despertares: las sesiones desatendidas del proyecto (`wake_id`), las
 *   sesiones de orchestrator que abrieron y las units de sus delegaciones.
 * - Fallos previos: la comparación con la base que guarda cada auditoría
 *   (`audit.acceptance_comparison`, BA1) en el run de código de su unit.
 * - Revisión del plan: las señales con que se registró cada unit
 *   (`plan_signals`, PL1) contra las que `plan:lint` ve ahora.
 * - `next`: una etapa `next`/`turno` por llamada en el registro de tiempos
 *   (`#runtime/timing-ledger`), con los bytes que devolvió (NX1, NX2).
 * - Reservas: los claims que vencieron (etapas `claim` con `EXPIRED`) y las
 *   delegaciones cuyo agente terminó sin entregar (`agent_ended_at`, CL1).
 *
 * Lo que no se registró no es cero: la medida va con `value: null` y
 * `unmeasured` con el motivo. Los datos de antes de 1.5.0 no traen las
 * señales del plan, la comparación con la base ni las etapas de `next`.
 */

const MEASURED_SIGNALS = Object.freeze(["acceptance-broad", "acceptance-collision"]);
const CLASSIFIED = new Set(["CAUSADO", "PREEXISTENTE", "INESTABLE"]);

const mean = (values) => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null);
const round = (value, digits = 2) => (value === null ? null : Math.round(value * 10 ** digits) / 10 ** digits);

/** Una medida: su valor y su fuente; sin valor, por qué no se pudo medir. */
function measure(value, source, detail = {}, reason = null) {
  return { value: value === null || value === undefined ? null : round(value), source, ...detail,
    ...(value === null || value === undefined ? { unmeasured: t`sin medir: ${reason}` } : {}) };
}

function checkDate(name, value) {
  if (value !== undefined && value !== null && Number.isNaN(Date.parse(value))) {
    throw Object.assign(new Error(t`METRICS-FLOW-FILTER: --${name} debe ser una fecha ISO, no ${JSON.stringify(value)}`), { code: "METRICS-FLOW-FILTER" });
  }
}

/** Las units de cada initiative, vivas y archivadas, del árbol: su dueño. */
function initiativesOf(trees) {
  const map = new Map();
  for (const tree of trees) {
    for (const phase of tree.phases ?? []) for (const block of phase.blocks ?? []) for (const node of block.units ?? []) map.set(node.work_item_id, tree.id);
  }
  return map;
}

export async function flowMetrics({ project = ".", since = null, until = null, initiative = null } = {}) {
  checkDate("since", since);
  checkDate("until", until);
  if (since && until && Date.parse(since) > Date.parse(until)) {
    throw Object.assign(new Error(t("METRICS-FLOW-FILTER: --since va después de --until")), { code: "METRICS-FLOW-FILTER" });
  }
  const root = await resolveProject(project);
  const inPeriod = (at) => {
    if (!since && !until) return true;
    const time = Date.parse(at ?? "");
    return Number.isFinite(time) && (!since || time >= Date.parse(since)) && (!until || time <= Date.parse(until));
  };
  const [{ trees, items }, outcomes, usage, stages, delegations, runDocuments, unattended, sessions] = await Promise.all([
    initiativeTrees(root), readOutcomes(root), readUsage(root), readStages(root), listDelegations(root),
    readRunDocuments(root), listUnattended(root), readDirectory(agentPaths(root).sessions)]);
  const owner = initiativesOf(trees);
  const initiativeOfUnit = (unit) => owner.get(unit) ?? (typeof unit === "string" && unit.includes("/") ? unit.split("/")[0] : null);
  const ofInitiative = (...units) => !initiative || units.flat().some((unit) => initiativeOfUnit(unit) === initiative);
  const units = [...items.values()];
  const done = units.filter((item) => item.status === "DONE" && inPeriod(item.updated_at) && ofInitiative(item.id));

  const tokensPerUnit = (() => {
    const measures = unitMeasures(outcomes, usage.filter((entry) => entry.source !== "session"));
    const measured = done.map((item) => measures.get(item.id)?.tokens).filter(Number.isFinite);
    return measure(mean(measured), t("registro de consumo (.Nilo/runtime/metrics/usage.jsonl) de las units terminadas en el periodo, con todo lo que gastaron"),
      { done_units: done.length, measured_units: measured.length },
      done.length ? t("ninguna unit terminada tiene consumo medido") : t("ninguna unit terminó en el periodo"));
  })();

  const tokensPerSubagent = (() => {
    const executions = usage.filter((entry) => (entry.source === "subagent" || (entry.source === "external-run" && entry.role))
      && inPeriod(entry.recorded_at) && (!initiative || entry.initiative === initiative || ofInitiative(entry.unit, entry.units ?? [])));
    const measured = executions.filter((entry) => entry.tokens);
    const byRole = {};
    for (const entry of measured) (byRole[entry.role ?? "sin-delegacion"] ??= []).push(totalTokens(entry.tokens));
    return measure(mean(measured.map((entry) => totalTokens(entry.tokens))), t("registro de consumo: ejecuciones de subagentes y runs de rol en el periodo"),
      { executions: executions.length, measured: measured.length,
        by_role: Object.fromEntries(Object.entries(byRole).sort(([left], [right]) => left.localeCompare(right)).map(([role, values]) => [role, round(mean(values))])) },
      executions.length ? t("ninguna ejecución informó su consumo") : t("ningún subagente trabajó en el periodo"));
  })();

  const wakes = (() => {
    const launched = unattended.filter((session) => session.wake_id && session.motive !== INSPECT_MOTIVE && inPeriod(session.started_at)
      && (!initiative || session.step?.initiative === initiative));
    const opened = new Map(sessions.filter((entry) => entry.unattended).map((entry) => [entry.session_id, entry.unattended]));
    const unitsOf = new Map(launched.map((session) => [session.session_id, new Set()]));
    for (const delegation of delegations) {
      const set = unitsOf.get(opened.get(delegation.session_id));
      if (set) for (const unit of delegation.work_item_id ? [delegation.work_item_id] : delegation.work_item_ids ?? []) set.add(unit);
    }
    const counts = [...unitsOf.values()].map((set) => set.size);
    return measure(launched.length ? mean(counts) : null, t("sesiones desatendidas (.Nilo/runtime/unattended/), sus sesiones de orchestrator y sus delegaciones"),
      { wakes: launched.length, units_launched: counts.reduce((sum, value) => sum + value, 0),
        exhausted: launched.filter((session) => session.status === "EXHAUSTED").length },
      t("ningún despertar abrió una sesión en el periodo"));
  })();

  const preexisting = (() => {
    const failed = [];
    for (const document of runDocuments) {
      if (!ofInitiative(document.unit_id)) continue;
      for (const entry of [...(document.rounds ?? []), ...(document.debug_rounds ?? [])]) {
        const audit = entry?.audit;
        const acceptance = audit?.commands?.[0];
        if (!acceptance || acceptance.exit_code === 0 || !inPeriod(audit.recorded_at)) continue;
        failed.push(audit.acceptance_comparison?.status ?? null);
      }
    }
    const classified = failed.filter((status) => CLASSIFIED.has(status));
    const count = classified.filter((status) => status === "PREEXISTENTE").length;
    return measure(classified.length ? (count / classified.length) * 100 : null,
      t("auditorías en el run de código de cada unit (audit.acceptance_comparison)"),
      { unit: "%", acceptance_failures: failed.length, compared: classified.length, preexisting: count, not_compared: failed.length - classified.length },
      failed.length ? t("ningún fallo de aceptación se comparó con la base") : t("ninguna aceptación falló en el periodo"));
  })();

  const planSignals = await (async () => {
    const registered = units.filter((item) => inPeriod(item.created_at) && ofInitiative(item.id));
    const flagged = registered.filter((item) => (item.plan_signals ?? []).some((signal) => MEASURED_SIGNALS.includes(signal)));
    const current = new Set();
    if (flagged.length) {
      const lint = await lintPlan({ project: root, initiatives: [...new Set(flagged.map((item) => initiativeOfUnit(item.id)))] });
      for (const entry of lint.initiatives.flatMap((result) => result.signals)) current.add(`${entry.unit} ${entry.signal}`);
    }
    const bySignal = Object.fromEntries(MEASURED_SIGNALS.map((signal) => {
      const with_ = flagged.filter((item) => item.plan_signals.includes(signal));
      const open = with_.filter((item) => !isClosed(item.status));
      const pending = open.filter((item) => current.has(`${item.id} ${signal}`)).length;
      return [signal, { registered: with_.length, corrected: open.length - pending, pending, closed: with_.length - open.length }];
    }));
    return measure(registered.length ? flagged.length : null,
      t("las señales con que se registró cada unit (plan_signals, desde 1.5.0) contra las que nilo plan:lint ve ahora"),
      { registered_units: registered.length, by_signal: bySignal }, t("ninguna unit se registró en el periodo"));
  })();

  const orchestratorTurns = (() => {
    const lines = usage.filter((entry) => entry.source === "session" && entry.role === "orchestrator" && inPeriod(entry.recorded_at)
      && (!initiative || entry.initiative === initiative));
    const turns = lines.map((entry) => entry.turns).filter(Number.isFinite);
    const total = turns.reduce((sum, value) => sum + value, 0);
    return measure(turns.length && done.length ? total / done.length : null, t("registro de consumo: mediciones de sesión del orchestrator"),
      { turns: turns.length ? total : null, sessions: lines.length, done_units: done.length },
      !done.length ? t("ninguna unit terminó en el periodo") : initiative && !lines.length
        ? t("las sesiones interactivas no se atribuyen a una initiative") : t("ninguna sesión informó sus turnos"));
  })();

  const nextTurns = (() => {
    const calls = stages.filter((stage) => stage.source === "next" && stage.stage === "turno" && inPeriod(stage.started_at));
    const bytes = calls.map((stage) => stage.bytes).filter(Number.isFinite);
    const seconds = calls.map((stage) => stage.duration_ms).filter(Number.isFinite).map((value) => value / 1000);
    return { ...measure(bytes.length ? mean(bytes) : null, t("registro de tiempos (.Nilo/runtime/metrics/stages.jsonl): una etapa next/turno por llamada"),
      { unit: "bytes", calls: calls.length, seconds: round(mean(seconds)), max_bytes: bytes.length ? Math.max(...bytes) : null,
        ...(initiative ? { scope: t("proyecto: next decide sobre todas las initiatives") } : {}) },
    t("ninguna llamada a next registrada en el periodo (se registran desde 1.5.0)")) };
  })();

  const reservations = (() => {
    const expired = stages.filter((stage) => stage.kind === "claim" && stage.outcome === "EXPIRED" && inPeriod(stage.ended_at) && ofInitiative(stage.unit));
    const stopped = delegations.filter((entry) => entry.status === "DISPATCHED" && entry.agent_ended_at && inPeriod(entry.agent_ended_at)
      && (!initiative || entry.plan === initiative || ofInitiative(entry.work_item_id ?? null, entry.work_item_ids ?? [])));
    return {
      expired_claims: measure(expired.length, t("registro de tiempos: etapas claim con outcome EXPIRED")),
      stopped_delegations: measure(stopped.length, t("delegaciones DISPATCHED cuyo agente terminó sin entregar (agent_ended_at, desde 1.5.0)"),
        { delegations: stopped.map((entry) => entry.delegation_id) }),
    };
  })();

  // Lo que la limpieza ya resumió (RT2, 1.8.0) no está en el registro de tiempos: un periodo que lo toca lo dice.
  const { through } = await readStageSummary(root);
  const partial = through && (!since || Date.parse(since) < Date.parse(through)) ? { detail_since: through } : {};
  return {
    schema_version: "1.0.0",
    ...(partial.detail_since ? { notes: [t`next_per_turn y expired_claims sólo cuentan desde ${through}: lo anterior está resumido por mes en .Nilo/runtime/metrics/stages-by-month.json`] } : {}),
    filters: { since: since ?? null, until: until ?? null, initiative: initiative ?? null },
    measures: {
      tokens_per_done_unit: tokensPerUnit,
      tokens_per_subagent: tokensPerSubagent,
      units_per_wake: wakes,
      preexisting_failures: preexisting,
      plan_signals: planSignals,
      orchestrator_turns_per_done_unit: orchestratorTurns,
      next_per_turn: nextTurns,
      ...reservations,
    },
  };
}
