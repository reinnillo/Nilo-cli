import { compactNext } from "#work/next";
import { unitKey } from "#work/unit-ref";
import { ownChangedPaths } from "#work/foreign-work";

/**
 * Salida de la CLI para agentes (X3, 5.13.0).
 *
 * Cada respuesta de un comando del ciclo entraba entera en el contexto del
 * agente: el documento de delegación con su perfil de rol y un texto fijo de
 * lanzamiento, el run de código con sus prompts y su traza. El paso siguiente
 * sólo necesita identificadores, rutas y el resultado; el resto sigue en disco
 * y se nombra con `ref`, para quien de verdad lo tenga que leer.
 *
 * Se activa con `--compact` o con `NILO_AGENT=1` (lo fijan los hooks y el
 * launcher de subagentes) y `--full` lo anula. Sin eso, la salida es la de
 * siempre, byte a byte.
 */

export function agentMode(options = {}, env = process.env) {
  if (options.full) return false;
  return Boolean(options.compact) || env.NILO_AGENT === "1";
}

/** Lo que identifica un documento o su resultado: se conserva en toda proyección. */
const IDENTITY_KEY = /(?:^|_)(?:id|path)$/;
const OUTCOME_KEYS = new Set(["status", "state", "result", "verdict", "outcome", "ok", "valid", "applied", "errors",
  "warnings", "expires_at", "round", "max_rounds", "role", "owner", "exit_code", "result_status", "code"]);

function pick(value, keys) {
  return Object.fromEntries(keys.filter((key) => value?.[key] !== undefined).map((key) => [key, value[key]]));
}

function essentials(value, extra = []) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const keys = Object.keys(value).filter((key) => IDENTITY_KEY.test(key) || OUTCOME_KEYS.has(key) || extra.includes(key));
  return pick(value, keys);
}

/**
 * El texto de `launch_contract.instruction` era el mismo en cada delegación del
 * mismo proveedor: aquí viaja un código estable y la guía que lo explica.
 */
function launchCode(contract) {
  if (contract.launcher === "Agent") return contract.native_profile ? "LAUNCH-NATIVE-PROFILE" : "LAUNCH-AGENT-EXACT-MODEL";
  if (contract.launcher === "spawn_agent") return "LAUNCH-SPAWN-AGENT-EXACT";
  return "LAUNCH-NO-ADAPTER";
}

function compactLaunch(contract) {
  if (!contract) return undefined;
  return { code: launchCode(contract), launcher: contract.launcher, arguments: contract.arguments,
    required_model: contract.required_model, required_thinking: contract.required_thinking,
    ...(contract.thinking_policy ? { thinking_policy: contract.thinking_policy } : {}),
    on_unavailable: contract.on_unavailable };
}

const RUNTIME = ".Nilo/runtime";

/**
 * `launch_prompt` ya lleva el `brief_command`, y `launch_contract` el modelo y el
 * razonamiento requeridos: repetirlos sólo gastaba contexto (R2, 5.14.5).
 */
function delegation(value) {
  return { ...essentials(value, ["to_role", "agent_id", "planning_context", "block", "work_item_ids", "launch_prompt"]),
    launch_contract: compactLaunch(value.launch_contract),
    ...(value.skill_decision?.mode === "request" ? { skill_decision: value.skill_decision } : {}),
    ref: `${RUNTIME}/agents/delegations/${value.delegation_id}.json` };
}

function claim(value) {
  return { ...essentials(value, ["work_item_id", "write_set", "planning_context", "block", "work_item_ids"]),
    ref: value.work_item_id ? `${RUNTIME}/claims/${unitKey(value.work_item_id)}.json` : undefined };
}

function session(value) {
  return { ...essentials(value, ["provider", "default_role", "unit_selection", "available_units", "supports_subagents",
    "planning_context", "knowledge_mode"]), ref: `${RUNTIME}/agents/sessions/${value.session_id}.json` };
}

/** Lo que el paso siguiente usa de una ronda: qué cambió, qué dijo la auditoría y si certificó. */
function roundSummary(round) {
  if (!round) return undefined;
  const developer = round.developer;
  const audit = round.audit;
  return {
    round: round.round,
    // Lo propio como cambiado; lo que la entrega atribuyó a otro, aparte y con su dueño (#84).
    ...(developer ? { developer: { changed_paths: ownChangedPaths(developer), scope_ok: developer.scope_verification?.ok,
      ...(developer.scope_foreign?.length ? { foreign: developer.scope_foreign.map(({ path, owner }) => ({ path, owner })) } : {}),
      prompt_sha256: developer.prompt_sha256 } } : {}),
    ...(audit ? { audit: { result: audit.result, agent_id: audit.agent_id,
      ...(audit.classification ? { class: audit.classification.class } : {}),
      ...(audit.failures?.length ? { failures: audit.failures.map((failure) => ({ check: failure.check, observed: failure.observed })) } : {}),
      ...(audit.certification ? { certification: audit.certification } : {}) } } : {}),
  };
}

function codeRun(value) {
  if (!value || typeof value !== "object" || !value.unit_id) return essentials(value);
  const lastDebug = value.debug_rounds?.at(-1);
  return {
    ...essentials(value, ["unit_id", "work_item_id"]),
    last_round: roundSummary(value.rounds?.at(-1)),
    ...(lastDebug ? { last_debug: { index: lastDebug.index, outcome: lastDebug.outcome, agent_id: lastDebug.agent_id } } : {}),
    ...(value.escalation ? { escalation: { class: value.escalation.recovery?.class ?? null, route: value.escalation.recovery?.route ?? null } } : {}),
    ref: `${RUNTIME}/code-runs/${unitKey(value.unit_id)}.json`,
  };
}

/**
 * El brief ya está acotado para quien lo lee. Del de developer sobra el
 * contexto, que repite el prompt: queda lo que dice si la lectura se recortó.
 */
function brief(value) {
  if (!value?.prompt || !value.context) return value;
  const { context, ...rest } = value;
  return { ...rest, ...pick(context, ["allowed_read_files_total", "allowed_read_files_omitted", "allowed_read_files_truncated"]) };
}

function qualityPlan(value) {
  if (!value?.plan) return essentials(value);
  return { path: value.path, ...essentials(value.plan, ["work_item_id", "base", "head"]),
    validations: (value.plan.validations ?? value.plan.selected_validations ?? []).length,
    ...(value.pinned_by ? { pinned_by: value.pinned_by } : {}) };
}

function qualityRun(value) {
  const results = value?.results ?? value?.validations;
  return { ...essentials(value, ["run_id", "role", "quality_plan"]),
    ...(Array.isArray(results) ? { results: results.map((entry) => pick(entry, ["id", "validation_id", "result_status", "exit_code"])) } : {}) };
}

function executionProposal(value) {
  return { ...essentials(value, ["command", "network", "execution_class", "work_item_id", "claim_id"]),
    ...(value.standing_approval ? { standing_approval: value.standing_approval } : {}) };
}

function executionRun(value) {
  return essentials(value, ["stdout", "stderr", "stdout_trust", "stderr_trust", "started_at", "finished_at"]);
}

const PROJECTIONS = Object.freeze({
  "delegation:add": delegation,
  "delegation:complete": (value) => essentials(value, ["to_role", "agent_id"]),
  claim, heartbeat: claim, "claim:planning": claim,
  "session:start": session,
  "code:run:start": codeRun, "code:run:show": codeRun, "code:run:develop": codeRun, "code:run:audit": codeRun,
  "code:run:debug": codeRun, "code:run:debug:open": codeRun, "code:run:recover": codeRun, "code:run:reopen": codeRun,
  "code:run:brief": brief, brief,
  "quality:plan": qualityPlan, "quality:run": qualityRun, "quality:approve": (value) => essentials(value),
  "execution:plan": executionProposal, "execution:approve": (value) => essentials(value), "execution:run": executionRun,
  next: compactNext,
});

/** Quita los campos sin valor que dejan las proyecciones. */
function withoutUndefined(value) {
  return JSON.parse(JSON.stringify(value));
}

/** La proyección del comando, o el mismo valor si no tiene una: en los dos casos, JSON de una línea. */
export function projectForAgent(command, value) {
  const projection = PROJECTIONS[command];
  return withoutUndefined(projection && value && typeof value === "object" && !Array.isArray(value) ? projection(value) : value);
}

export const AGENT_PROJECTED_COMMANDS = Object.freeze(Object.keys(PROJECTIONS));
