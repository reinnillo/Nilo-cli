import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { readJson } from "#core/json";
import { exists, harnessPaths } from "#core/paths";
import { providerRoleProfile } from "#agents/roles";
import { t } from "#core/texts";
import { resolveExecutionRoute } from "#work/execution-profile";

/**
 * Trazabilidad del enrutamiento y la recuperación de un run de código.
 *
 * Nilo registraba rondas y telemetría de validaciones, pero ninguna vista
 * relacionaba el perfil de ejecución, el tier elegido, la clase del fallo, el
 * reintento y la escalación. Sin esa relación no se puede saber si el router
 * ahorra control o sólo desplaza los fallos hacia otra parte del ciclo.
 *
 * Todo lo que sale de aquí se deriva de documentos del proyecto y se queda en el
 * proyecto. Sólo viajan identificadores, clases, rutas, contadores y los nombres
 * de los checks de la propia unit: nunca stdout, stderr, diffs, prompts ni texto
 * libre de un agente, que es donde viven los secretos y los datos ajenos al
 * enrutamiento.
 */

export const ROUTING_TRACE_SCHEMA_VERSION = "1.0.0";

/** Cómo se ganó cada dato: el arnés lo derivó, un planner lo declaró o un auditor lo declaró. */
const TRUST = Object.freeze({
  profile: t("harness-derived: scope, acceptance.commands, route y reasons; planner-declared: deterministic, ambiguity, architecture_dependency"),
  tier: "harness-derived",
  classification: t("cada clase lleva su origen (derived|auditor)"),
  recovery: "harness-derived",
});

function auditSummary(audit) {
  if (!audit) return null;
  const classification = audit.classification;
  return {
    result: audit.result,
    failing_checks: (audit.failures ?? []).map((failure) => failure.check),
    command_exit_codes: (audit.commands ?? []).map((command) => command.exit_code),
    classification: classification
      ? { class: classification.class, origin: classification.origin, basis: classification.basis,
        ...(classification.causes ? { causes: classification.causes } : {}), evidence_refs: classification.evidence_refs, declared: classification.declared ?? null }
      : null,
    recovery: audit.recovery
      ? { action: audit.recovery.action, route: audit.recovery.route, actor: audit.recovery.actor,
        gate: audit.recovery.gate, consumes_round: audit.recovery.consumes_round }
      : null,
  };
}

function tierDecision(item, route, delegations = []) {
  // El tier es agnóstico del proveedor: se resuelve con el perfil de un
  // proveedor cualquiera y sólo se publica lo que no depende del modelo.
  // Desde 20.0.0 (M1) es el del rol, fijo: la ruta ya no lo cambia. Desde
  // 22.5.0 depende del perfil del proyecto: el que registró la delegación.
  const profile = delegations.find((delegation) => delegation.to_role === "developer")?.role_profile ?? providerRoleProfile("claude", "developer");
  return {
    role: "developer",
    reasoning_tier: profile.reasoning_tier,
    base_tier: profile.reasoning_tier,
    reason: null,
    route: route?.route ?? null,
  };
}

function profileSummary(item, route) {
  if (!route) return null;
  const profile = item.execution_profile;
  if (!profile) return { source: route.source, route: route.route, reasons: route.reasons };
  return {
    source: route.source, route: profile.route, reasons: route.reasons,
    scope: profile.scope,
    acceptance: { deterministic: profile.acceptance.deterministic, commands: profile.acceptance.commands },
    ambiguity: profile.ambiguity, architecture_dependency: profile.architecture_dependency,
  };
}

/**
 * Resumen de un run: lo necesario para reconstruir qué se decidió, con qué
 * señales y qué pasó después, sin leer ninguna conversación.
 */
export function buildRunTrace(document, { item = null, delegations = [] } = {}) {
  const route = item ? resolveExecutionRoute(item) : null;
  const rounds = (document.rounds ?? []).map((round) => ({
    round: round.round,
    developer: {
      agent_id: round.developer?.agent_id ?? null, model: round.developer?.model ?? null,
      files_changed: round.developer?.diff?.changed_paths?.length ?? 0,
      scope_ok: round.developer?.scope_verification?.ok ?? null,
    },
    audit: auditSummary(round.audit),
  }));
  const debugRounds = (document.debug_rounds ?? []).map((round) => ({
    index: round.index, outcome: round.outcome ?? null, audit: auditSummary(round.audit),
  }));
  const audits = [...rounds, ...debugRounds].map((round) => round.audit).filter(Boolean);
  const retries = audits.filter((audit) => audit.recovery?.action === "retry").length;
  return {
    schema_version: ROUTING_TRACE_SCHEMA_VERSION,
    trust: TRUST,
    unit_id: document.unit_id,
    run_id: document.run_id,
    nilo_version: document.nilo_version ?? null,
    state: document.state,
    round: document.round,
    max_rounds: document.max_rounds,
    profile: item ? profileSummary(item, route) : null,
    tier_decision: item && route ? tierDecision(item, route, delegations) : null,
    delegations: delegations.filter((entry) => entry.work_item_id === document.unit_id).map((entry) => ({
      delegation_id: entry.delegation_id, role: entry.to_role, status: entry.status, model: entry.model ?? null,
      reasoning_tier: entry.role_profile?.reasoning_tier ?? null, routing: entry.routing ?? entry.launch_contract?.routing ?? null,
    })),
    rounds,
    debug_rounds: debugRounds,
    // Sin `reason`: en los eventos del debugger es texto libre del agente.
    transitions: (document.transitions ?? []).map(({ from, to, event, actor, at }) => ({ from, to, event, actor, at })),
    outcome: {
      final_state: document.state,
      audits: audits.length,
      retries_attempted: retries,
      retry_succeeded: document.state === "COMPLETED" && retries > 0,
      escalated: (document.transitions ?? []).some((entry) => entry.to === "ESCALATED"),
      escalation_route: document.escalation?.recovery?.route ?? null,
      infrastructure_blocked: audits.some((audit) => audit.classification?.class === "INFRASTRUCTURE"),
      failure_classes: [...new Set(audits.map((audit) => audit.classification?.class).filter(Boolean))].sort(),
    },
  };
}

function bump(counter, key) {
  counter[key] = (counter[key] ?? 0) + 1;
}

function sorted(counter) {
  return Object.fromEntries(Object.entries(counter).sort(([left], [right]) => left.localeCompare(right)));
}

function aggregate(traces) {
  const failures = {};
  const causes = {};
  const escalationRoutes = {};
  let attempted = 0;
  let succeeded = 0;
  let escalations = 0;
  let infrastructure = 0;
  for (const trace of traces) {
    for (const round of [...trace.rounds, ...trace.debug_rounds]) {
      const audit = round.audit;
      if (!audit?.classification) continue;
      bump(failures, audit.classification.class);
      // Una auditoría puede tener varias causas; la de un run anterior a 1.6.1 no la guardó.
      for (const cause of audit.classification.causes?.length ? audit.classification.causes : ["sin-causa"]) bump(causes, cause);
      if (audit.recovery?.action === "retry") attempted += 1;
    }
    if (trace.outcome.retry_succeeded) succeeded += 1;
    if (trace.outcome.escalated) {
      escalations += 1;
      bump(escalationRoutes, trace.outcome.escalation_route ?? "unclassified");
    }
    if (trace.outcome.infrastructure_blocked) infrastructure += 1;
  }
  return {
    runs: traces.length,
    failures_by_class: sorted(failures),
    failures_by_cause: sorted(causes),
    retries: { attempted, succeeded },
    escalations: { total: escalations, by_route: sorted(escalationRoutes) },
    infrastructure_blocks: infrastructure,
  };
}

/** Documentos de run vigentes y archivados de un proyecto. */
export async function readRunDocuments(root, { id = null } = {}) {
  const paths = harnessPaths(root);
  const documents = [];
  for (const directory of [paths.codeRuns, join(paths.codeRuns, "archive")]) {
    if (!(await exists(directory))) continue;
    for (const name of (await readdir(directory)).filter((entry) => entry.endsWith(".json")).sort()) {
      const document = await readJson(join(directory, name)).catch(() => null);
      // Un corte al abrir un ciclo deja al vigente también en el archivo: es el mismo run.
      if (document?.unit_id && (!id || document.unit_id === id) && !(document.run_id && documents.some((entry) => entry.run_id === document.run_id))) documents.push(document);
    }
  }
  return documents;
}

/**
 * Agregados locales del enrutamiento y la recuperación. No publican nada fuera
 * del proyecto y no contienen salida de comandos, secretos ni rutas de archivos.
 * `by_release` agrupa por la versión de Nilo con la que se abrió cada run; los
 * runs anteriores a 5.5.0 no la registraron y quedan en `unknown`.
 */
export function routingAggregates({ documents, items }) {
  const codeItems = items.filter((item) => item.kind === "code");
  const distribution = { execution: 0, control: 0, legacy_control: 0 };
  for (const item of codeItems) {
    const route = resolveExecutionRoute(item);
    if (route.source === "legacy-conservative") distribution.legacy_control += 1;
    else distribution[route.route] += 1;
  }
  const byUnit = new Map(items.map((item) => [item.id, item]));
  const traces = documents.map((document) => buildRunTrace(document, { item: byUnit.get(document.unit_id) ?? null }));
  const releases = {};
  for (const trace of traces) (releases[trace.nilo_version ?? "unknown"] ??= []).push(trace);
  return {
    schema_version: ROUTING_TRACE_SCHEMA_VERSION,
    scope: "local-project",
    publishes_outside_project: false,
    trust: "harness-derived",
    code_units: codeItems.length,
    route_distribution: distribution,
    ...aggregate(traces),
    by_release: Object.fromEntries(Object.entries(releases).sort(([left], [right]) => left.localeCompare(right))
      .map(([release, entries]) => [release, aggregate(entries)])),
  };
}
