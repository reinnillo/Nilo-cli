import { unitKey } from "#work/unit-ref";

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
 * siempre, byte a byte (`agentMode`, en #cli/arguments).
 */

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

const RUNTIME = ".Nilo/runtime";

/**
 * `launch_prompt` ya lleva el `brief_command` (R2, 5.14.5), y `launch` es la
 * llamada completa de la superficie declarada (C2, 21.0.0). Cuando la llamada ya
 * lleva ese texto como su prompt, se entrega una sola copia; `followup` es lo que
 * `delegation:started` devuelve para enviarlo en colaboración.
 */
function delegation(value) {
  const projected = essentials(value, ["to_role", "agent_id", "planning_context", "block", "work_item_ids", "launch_prompt", "model", "effort", "launch", "followup"]);
  if (value.launch?.arguments?.prompt === value.launch_prompt) delete projected.launch_prompt;
  return { ...projected, ref: `${RUNTIME}/agents/delegations/${value.delegation_id}.json` };
}

function claim(value) {
  return { ...essentials(value, ["work_item_id", "write_set", "planning_context", "block", "work_item_ids"]),
    ref: value.work_item_id ? `${RUNTIME}/claims/${unitKey(value.work_item_id)}.json` : undefined };
}

/** Lo que el paso siguiente usa de una ronda: qué cambió y qué dijo la auditoría. */
function roundSummary(round, deliveredPathsOf) {
  if (!round) return undefined;
  const developer = round.developer;
  const audit = round.audit;
  return {
    round: round.round,
    ...(developer ? { developer: { changed_paths: deliveredPathsOf(developer), scope_ok: developer.scope_verification?.ok,
      ...(developer.diff?.without_before ? { without_before: developer.diff.without_before } : {}),
      ...(developer.diff?.withheld ? { withheld: developer.diff.withheld, withheld_reason: t("ejemplos con lo que parece una clave dentro: no van en la entrega; deja vacío ese valor y entrega otra vez") } : {}),
      ...(developer.declared_unchanged ? { declared_unchanged: developer.declared_unchanged } : {}),
      prompt_sha256: developer.prompt_sha256 } } : {}),
    ...(audit ? { audit: { result: audit.result, agent_id: audit.agent_id,
      ...(audit.classification ? { class: audit.classification.class } : {}),
      ...(audit.failures?.length ? { failures: audit.failures.map((failure) => ({ check: failure.check, observed: failure.observed })) } : {}),
      // Dónde leer entera la salida de lo que falló (AM3, 1.8.2).
      ...(audit.commands?.some((command) => command.output_file) ? { output_files: audit.commands.map((command) => command.output_file).filter(Boolean) } : {}) } } : {}),
  };
}

const codeRun = (deliveredPathsOf) => (value) => {
  if (!value || typeof value !== "object" || !value.unit_id) return essentials(value);
  const lastDebug = value.debug_rounds?.at(-1);
  return {
    ...essentials(value, ["unit_id", "work_item_id"]),
    last_round: roundSummary(value.rounds?.at(-1), deliveredPathsOf),
    ...(lastDebug ? { last_debug: { index: lastDebug.index, outcome: lastDebug.outcome, agent_id: lastDebug.agent_id,
      ...(lastDebug.declared_unchanged ? { declared_unchanged: lastDebug.declared_unchanged } : {}) } } : {}),
    ...(value.escalation ? { escalation: { class: value.escalation.recovery?.class ?? null, route: value.escalation.recovery?.route ?? null } } : {}),
    ...(value.block_run ? { block_run: value.block_run } : {}),
    ref: `${RUNTIME}/code-runs/${unitKey(value.unit_id)}.json`,
  };
};

/**
 * El brief ya está acotado para quien lo lee. Del de developer sobra el
 * contexto, que repite el prompt: queda lo que dice si la lectura se recortó.
 */
function brief(value) {
  if (!value?.prompt || !value.context) return value;
  const { context, ...rest } = value;
  return { ...rest, ...pick(context, ["allowed_read_files_total", "allowed_read_files_omitted", "allowed_read_files_truncated"]) };
}

/** Las de una ronda de código, con el dueño de qué entregó, que sólo se carga con esos comandos. */
const CODE_RUN = async () => codeRun((await import("#quality/candidate-plan")).deliveredPathsOf);

/** Las proyecciones que no necesitan ningún módulo de trabajo. */
const PROJECTIONS = Object.freeze({
  "delegation:add": delegation,
  // Tras registrar el id del host sólo falta, en colaboración, enviar el trabajo con `followup`.
  "delegation:started": (value) => essentials(value, ["to_role", "agent_id", "followup"]),
  "delegation:complete": (value) => essentials(value, ["to_role", "agent_id"]),
  // El pedido pequeño (VF4, 1.7.0): qué unit nació y, sobre todo, la llamada con que se lanza.
  "work:quick": (value) => ({ ...value, unit: pick(value.unit, ["id", "assigned_role", "risk", "write_set", "tests", "warnings", "advisory"]),
    ...(value.delegation ? { delegation: delegation(value.delegation) } : {}) }),
  claim,
  "code:run:brief": brief, brief,
});

/** Las que usan uno: se importa al pedirlas, con el comando que ya lo necesita (TR1, 1.7.3). */
const LOADED_PROJECTIONS = Object.freeze({
  "code:run:start": CODE_RUN, "code:run:show": CODE_RUN, "code:run:develop": CODE_RUN,
  "code:run:debug": CODE_RUN, "code:run:debug:open": CODE_RUN, "code:run:recover": CODE_RUN, "code:run:escalate": CODE_RUN,
  next: async () => (await import("#work/next")).compactNext,
});

/** Quita los campos sin valor que dejan las proyecciones. */
function withoutUndefined(value) {
  return JSON.parse(JSON.stringify(value));
}

/** La proyección del comando, o el mismo valor si no tiene una: en los dos casos, JSON de una línea. */
export async function agentProjection(command) {
  const projection = PROJECTIONS[command] ?? await LOADED_PROJECTIONS[command]?.();
  return (value) => withoutUndefined(projection && value && typeof value === "object" && !Array.isArray(value) ? projection(value) : value);
}
