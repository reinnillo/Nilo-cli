import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, readdir, rename } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { UNIT_REF, canonicalJson, readJson, sha256, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths, resolveProject, safeRelativePath, underRoot } from "#core/paths";
import { withLock } from "#core/lock";
import { candidate, changedPaths, dirtyPaths, git, hashWorkingFile, workingTreePaths } from "#core/git";
import { parseCommand, runExecutionProposal, runUnitLocalOperation, selectExecutionRunner } from "#execution/execution";
import { candidateScopePaths, deliveryScope, planForCertification, uncertifiedCandidate, uncommittedCandidatePaths } from "#quality/candidate-plan";
import { foreignWork, ownChangedPaths } from "#work/foreign-work";
import { executeQualityPlan } from "#quality/quality-executor";
import { createAuditReceipt } from "#governance/audit";
import { runtimeTiming } from "#runtime/telemetry";
import { pathMatchesPattern, validateCodeUnit, verifyDiffScope } from "#execution/code-unit";
import { getWorkItem, updateWorkItem } from "#work/work-items";
import { releaseClaim } from "#work/claims";
import { contentFingerprint, passReceiptFor, recordRunHistory, recordVerifiedRoundHistory } from "#work/history";
import { unitFile, unitKey } from "#work/unit-ref";
import { listFindings } from "#governance/findings";
import { unitStatusForRunState } from "#execution/code-run-status";
import { VERSION } from "#core/version";
import { classifyAudit, declaredFailureClass, decisionPolicy, decisionRecorded, recoveryFor } from "#execution/failure-taxonomy";
import { runnerVisibilityDiagnostics } from "#execution/mount-scope";
import { runnerDiagnostics } from "#execution/runner-diagnostics";
import { requiresCertification } from "#agents/role-requirements";
import { delegationCovers } from "#agents/delegation-scope";
import { blockOf } from "#work/blocks";
import { SURVEY_SENSITIVE_NAMES } from "#knowledge/knowledge";
import { relatedReadPaths } from "#knowledge/project-index";

/**
 * Ciclo developer -> auditor -> debugger sobre una unit de código.
 *
 * Todo el ciclo vive en un documento persistido por unit porque el valor está
 * en la evidencia acumulada, no en la conversación: cuando la tercera ronda
 * falla, lo único que permite decidir algo distinto es tener los tres diffs y
 * los tres reportes juntos. Un agente que sólo recuerda su propio turno vuelve
 * a intentar lo mismo.
 *
 * Por la misma razón el brief de una ronda posterior NO arrastra la
 * transcripción anterior: arrastra el diff y el reporte del auditor. Reenviar
 * la conversación entera es lo que hace que el implementador defienda su
 * intento anterior en vez de leer el diagnóstico.
 */

// 1.2.0 añade `audit.classification`; los documentos 1.1.0 se leen sin ella.
export const CODE_RUN_SCHEMA_VERSION = "1.2.0";
// Una entrega inicial y, como máximo, una corrección automática relacionada.
// Más iteraciones ocultan un bloqueo operativo como si fuera progreso.
export const DEFAULT_MAX_ROUNDS = 2;

export const CODE_RUN_STATES = Object.freeze([
  "PENDING", "DEVELOPING", "AUDITING", "COMPLETED", "ESCALATED", "DEBUGGING", "FAILED",
]);

const TERMINAL_STATES = Object.freeze(["COMPLETED", "FAILED"]);

const LEGAL_TRANSITIONS = Object.freeze({
  PENDING: ["DEVELOPING"],
  DEVELOPING: ["AUDITING"],
  AUDITING: ["COMPLETED", "DEVELOPING", "ESCALATED"],
  ESCALATED: ["DEBUGGING"],
  DEBUGGING: ["AUDITING", "FAILED", "COMPLETED"],
  COMPLETED: [],
  FAILED: [],
});

const EVENT_TARGET = Object.freeze({
  start: () => "DEVELOPING",
  develop: () => "AUDITING",
  "audit-pass": () => "COMPLETED",
  "audit-fail": ({ round, maxRounds }) => (round < maxRounds ? "DEVELOPING" : "ESCALATED"),
  "audit-block": () => "ESCALATED",
  // La clase del fallo no admite otro reintento del developer aunque quede presupuesto.
  "audit-escalate": () => "ESCALATED",
  "open-debug": () => "DEBUGGING",
  "debug-retry": () => "AUDITING",
  "debug-fail": () => "FAILED",
  "debug-complete": () => "COMPLETED",
});

/**
 * Única salida de un estado terminal, fuera de LEGAL_TRANSITIONS a propósito:
 * `nextState` sigue sin conocer ninguna transición desde COMPLETED, y este
 * evento sólo lo emite `reopenCodeRun` cuando `uncertifiableCompletion` lo
 * demuestra (#41).
 */
const REOPEN_EVENT = "reopen-uncertifiable";

/**
 * Otra salida fuera de LEGAL_TRANSITIONS, por la misma razón: el run congela el
 * contrato de la unit al abrirse, y una enmienda (#70) deja ese contrato sin
 * vigencia. Sólo la emite `endRunForAmendment`, y ningún otro evento gana con
 * ella una salida a FAILED desde un estado abierto.
 */
export const CONTRACT_AMEND_EVENT = "contract-amend";

const MAX_OUTPUT = 65_536;
const MAX_READ_FILES = 500;
const MAX_BRIEF_READ_FILES = 40;
const IGNORED_DIRECTORIES = new Set([".git", "node_modules"]);

/** Recomendaciones que no dicen nada: el auditor no puede cerrar una ronda con esto. */
const EMPTY_RECOMMENDATION = /^\s*(arregla|arreglar|corrige|corregir|revisa|revisar|fix)\s+(los\s+|las\s+|el\s+|la\s+)?(tests?|pruebas?|errores?|c[oó]digo)\s*\.?\s*$/i;

/**
 * Claves cuyo valor es el secreto entero. `authorization` NO está aquí: su
 * valor es `<esquema> <credencial>`, y la regla clave-valor tomaría el esquema
 * por valor. Tiene regla propia, más abajo.
 */
const SECRET_KEYS = "api[_-]?key|apikey|token|secret|password|passwd";

/** En JSON el valor sí está delimitado por comillas, así que `authorization` sí entra. */
const JSON_SECRET_KEYS = `${SECRET_KEYS}|authorization`;

/**
 * Valor completo de una cabecera `Authorization`, esquema incluido.
 *
 * Antes `authorization` vivía en SECRET_KEYS y la regla clave-valor tomaba la
 * primera palabra —el esquema— por valor, dejando la credencial detrás:
 * `Authorization: [REDACTADO] dXNlcjpwYXNz`. Eso es peor que no redactar,
 * porque la marca afirma una redacción que no ocurrió. El arreglo anterior
 * atacó la instancia (`Bearer`) en vez de la raíz, así que `Basic`, `Token`,
 * `ApiKey` y `Digest` seguían filtrando. Aquí se consume el valor entero, sea
 * cual sea el esquema, sin enumerar esquemas.
 *
 * El valor termina en fin de línea o en la comilla que lo cierra, no en el
 * primer espacio: así `curl -H "Authorization: ..." https://api.example.com`
 * y `"Authorization: ...": HTTP/1.1 401` conservan la URL y el código, que son
 * la evidencia útil. El separador usa `[ \t]` y no `\s` para que un
 * `Authorization:` sin valor no se coma la línea siguiente.
 *
 * Digest necesita una pasada previa: sus parámetros contienen comillas que no
 * delimitan la cabecera. El patrón consume la lista RFC de auth-param completa
 * y deja fuera la comilla del argumento shell que pueda envolverla.
 */
const DIGEST_AUTHORIZATION_VALUE = /\b(authorization)([ \t]*[:=][ \t]*)digest[ \t]+[!#$%&'*+\-.^_`|~0-9A-Za-z]+[ \t]*=[ \t]*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[!#$%&'*+\-.^_`|~0-9A-Za-z]+)(?:[ \t]*,[ \t]*[!#$%&'*+\-.^_`|~0-9A-Za-z]+[ \t]*=[ \t]*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[!#$%&'*+\-.^_`|~0-9A-Za-z]+))*/gi;
const AUTHORIZATION_VALUE = /\b(authorization)([ \t]*[:=][ \t]*)[^\r\n"']*/gi;

/**
 * Redacción por patrón antes de persistir. Es una red de seguridad, no una
 * garantía: sólo cubre las formas listadas, así que no sustituye a no meter
 * secretos en el entorno ni en la salida del comando de aceptación.
 */
export function redactSecrets(text) {
  if (typeof text !== "string" || !text) return text;
  // El JSON va primero: deja `"authorization": "[REDACTADO]"`, forma que la
  // regla de cabecera ya no puede volver a tocar (tras la clave viene `"`, no
  // `:`), así que la función sigue siendo idempotente.
  return text
    .replace(new RegExp(`("(?:${JSON_SECRET_KEYS})"\\s*:\\s*")[^"]*(")`, "gi"), "$1[REDACTADO]$2")
    .replace(DIGEST_AUTHORIZATION_VALUE, "$1$2[REDACTADO]")
    .replace(AUTHORIZATION_VALUE, "$1$2[REDACTADO]")
    .replace(new RegExp(`\\b(${SECRET_KEYS})(\\s*[:=]\\s*)("[^"]*"|'[^']*'|[^\\s,;]+)`, "gi"), "$1$2[REDACTADO]");
}

// Mismo recorte que `spawnCaptured`: la evidencia útil de un fallo está al final.
function clip(text) {
  return typeof text === "string" ? text.slice(-MAX_OUTPUT) : "";
}

function usefulText(value, minimum = 12) {
  return typeof value === "string" && value.trim().length >= minimum;
}

export function nextState(state, event, { round = 1, maxRounds = DEFAULT_MAX_ROUNDS } = {}) {
  const target = EVENT_TARGET[event];
  if (!target) throw new Error(`CODE-RUN-UNKNOWN-EVENT: ${event}`);
  const to = target({ round, maxRounds });
  if (!LEGAL_TRANSITIONS[state]?.includes(to)) throw new Error(`CODE-RUN-ILLEGAL-TRANSITION: ${state} -> ${to}`);
  return to;
}

function runUnit(id) {
  if (typeof id !== "string" || !UNIT_REF.test(id)) throw new Error(`CODE-RUN-ID-INVALID: ${id}`);
  return id;
}

function runPath(paths, id) {
  return unitFile(paths.codeRuns, runUnit(id));
}

/**
 * Destino del run anterior cuando la misma unit se reinicia.
 *
 * El documento sigue direccionado por `unit_id` —`show`, `brief`, `develop`,
 * `audit`, `debug` y `log` toman el id de la unit—, así que reiniciar
 * sobrescribía rondas, reportes y dossier del intento anterior. El JSONL de
 * `logs/` no los reconstruye: por diseño no lleva diffs ni reportes. El run
 * anterior se aparta a `archive/<unit_id>.<run_id>.json` antes de escribir el
 * nuevo, dentro del mismo lock.
 */
function archivePath(paths, unitId, runId) {
  const suffix = String(runId ?? "sin-run-id").replace(/[^A-Za-z0-9._-]/g, "_") || "sin-run-id";
  return unitFile(join(paths.codeRuns, "archive"), runUnit(unitId), `.${suffix}.json`);
}

/** Los runs archivados de una unit, del más reciente al más antiguo. */
async function archivedRuns(paths, unitId) {
  const directory = join(paths.codeRuns, "archive");
  if (!(await exists(directory))) return [];
  const runs = [];
  for (const name of (await readdir(directory)).filter((entry) => entry.startsWith(`${unitKey(unitId)}.`) && entry.endsWith(".json"))) {
    const run = await readJson(join(directory, name)).catch(() => null);
    if (run?.unit_id === unitId) runs.push(run);
  }
  return runs.sort((left, right) => Date.parse(right.created_at) - Date.parse(left.created_at));
}

function logPath(paths, id) {
  return unitFile(join(paths.codeRuns, "logs"), runUnit(id), ".jsonl");
}

/** Evento de log: exactamente estos campos, sin prompts ni salidas de comando. */
function logEvent(document, { event, result = null, agent = "harness", agentId = null, model = null }) {
  return {
    ts: new Date().toISOString(),
    unit_id: document.unit_id,
    run_id: document.run_id,
    round: document.round,
    state: document.state,
    agent,
    agent_id: agentId,
    model,
    event,
    result,
  };
}

async function appendLogEvents(paths, unitId, events) {
  if (!events.length) return;
  const path = logPath(paths, unitId);
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, events.map((entry) => `${JSON.stringify(entry)}\n`).join(""), "utf8");
}

function applyTransition(document, event, { actor, reason }) {
  const to = nextState(document.state, event, { round: document.round, maxRounds: document.max_rounds });
  const at = new Date().toISOString();
  document.transitions.push({ from: document.state, to, event, actor, reason, at });
  document.state = to;
  document.updated_at = at;
  return to;
}

function assertState(document, expected, operation) {
  if (document.state !== expected) {
    throw new Error(`CODE-RUN-STATE-INVALID: ${operation} exige ${expected}, estado actual ${document.state}`);
  }
}

async function loadRun(root, id) {
  const path = runPath(harnessPaths(root), id);
  if (!(await exists(path))) throw new Error(`CODE-RUN-NOT-FOUND: ${id}`);
  return readJson(path);
}

/**
 * Una ronda no se atribuye sólo al texto que el agente declara. El claim
 * prueba que el actor conserva la responsabilidad de la unit y la delegación
 * prueba que el orquestador realmente le encargó ese rol. Se consulta el
 * estado vivo justo antes de mutar el run; una delegación completada o un
 * claim vencido no autorizan una transición tardía.
 *
 * El desarrollo usa el claim del rol asignado a la unit; la auditoría y la
 * depuración, uno nuevo de su rol. En todas el owner del claim es el agent_id
 * que registra (#61): el subagente reclama con su identidad, y un claim que
 * tomó otro agente no ata la ronda a quien la entrega.
 */
export async function requireRoundActor(paths, { unitId, agentId, role, claimId, delegationId, assignedRole, claimRole = assignedRole }) {
  if (!usefulText(agentId, 1) || !usefulText(claimId, 1) || !usefulText(delegationId, 1)) {
    throw new Error("CODE-RUN-ACTOR-BINDING-REQUIRED: faltan agent_id, claim_id o delegation_id");
  }
  if (!usefulText(assignedRole, 1)) {
    throw new Error("CODE-RUN-ACTOR-BINDING-REQUIRED: falta assignedRole");
  }
  const claim = await readJson(unitFile(paths.claims, unitId)).catch(() => null);
  if (!claim || !Number.isFinite(Date.parse(claim.expires_at)) || Date.parse(claim.expires_at) <= Date.now()) {
    const recovery = role === "developer"
      ? `; recupera la ronda con nilo code:run:recover --id ${unitId} --agent-id ID --claim-id UUID --delegation-id UUID --reason TEXT`
      : "";
    throw new Error(`CODE-RUN-ACTOR-CLAIM-INACTIVE${recovery}`);
  }
  if (claim.claim_id !== claimId || claim.work_item_id !== unitId || claim.role !== claimRole || claim.owner !== agentId) {
    const recovery = role === "developer"
      ? `; si el claim anterior fue liberado, usa nilo code:run:recover --id ${unitId} --agent-id ID --claim-id UUID --delegation-id UUID --reason TEXT`
      : "";
    throw new Error(`CODE-RUN-ACTOR-CLAIM-MISMATCH${recovery}`);
  }
  const delegation = await readJson(join(paths.runtime, "agents", "delegations", `${delegationId}.json`)).catch(() => null);
  if (!delegation || delegation.status !== "DISPATCHED") throw new Error("CODE-RUN-ACTOR-DELEGATION-INACTIVE");
  // La delegación de un bloque que se audita entero cubre cada unit que nombra (8.1.0).
  if (delegation.delegation_id !== delegationId || !delegationCovers(delegation, unitId)
    || delegation.agent_id !== agentId || delegation.to_role !== role) {
    throw new Error("CODE-RUN-ACTOR-DELEGATION-MISMATCH");
  }
  return { claim_id: claimId, delegation_id: delegationId, agent_id: agentId, role };
}

/**
 * Lee, muta y persiste bajo lock. El log se escribe después del documento para
 * que nunca anuncie un estado que no llegó a guardarse.
 */
async function mutateRun(project, id, mutator) {
  const root = await resolveProject(project);
  const paths = harnessPaths(root);
  return withLock(paths.locks, "code-run", async () => {
    const path = runPath(paths, id);
    if (!(await exists(path))) throw new Error(`CODE-RUN-NOT-FOUND: ${id}`);
    const document = await readJson(path);
    const events = [];
    const outcome = await mutator({ root, paths, document, log: (entry) => events.push(logEvent(document, entry)) });
    await writeJsonAtomic(path, document);
    await appendLogEvents(paths, document.unit_id, events);
    return outcome ?? document;
  });
}

// El run de código es evidencia detallada; la unit es la máquina de estados
// que usan `claim`, `close` y los demás comandos. Mantenerlas separadas dejó
// un run en AUDITING mientras la unit seguía exigiendo developer. Estas
// funciones escriben el evento de rol que habilita la fase siguiente, no una
// interpretación del agente sobre `required_roles`.
async function recordCodeRunHistory(root, document, role, outcome, agentId, evidence) {
  return recordRunHistory({ project: root, id: document.unit_id, role, outcome,
    runId: `code-run-${document.run_id}-${role}-${document.round}`,
    agentId, evidence });
}

/**
 * El evento `developer` de una ronda, escrito dentro de la transacción del run
 * y antes de persistirlo (#43): si falla, el run no avanza. Antes se escribía
 * después, fuera del lock y con otra regla de claim, y un run en AUDITING sin
 * este evento dejaba `audit:create` sin ejecución candidata que certificar.
 */
async function recordDeveloperHistory(root, document, actor, claimRole, evidence) {
  const { item } = await getWorkItem(root, document.unit_id);
  if (item.status !== "IN_PROGRESS") await updateWorkItem(root, document.unit_id, { status: "IN_PROGRESS" });
  return recordVerifiedRoundHistory({ project: root, id: document.unit_id, role: "developer", outcome: "COMPLETED",
    runId: `code-run-${document.run_id}-developer-${document.round}`, agentId: actor.agent_id,
    claimId: actor.claim_id, claimRole, evidence });
}

/** Deja la unit en el estado que el run acaba de decidir. */
async function synchronizeUnitToRun(root, document) {
  const { item } = await getWorkItem(root, document.unit_id);
  const status = unitStatusForRunState(document.state, item.status);
  if (status && item.status !== status) await updateWorkItem(root, document.unit_id, { status });
}

function normalizeMaxRounds(value) {
  if (value === undefined || value === null) return DEFAULT_MAX_ROUNDS;
  if (!Number.isInteger(value) || value < 1 || value > DEFAULT_MAX_ROUNDS) {
    throw new Error(`CODE-RUN-MAX-ROUNDS-INVALID: max-rounds debe ser un entero entre 1 y ${DEFAULT_MAX_ROUNDS}, recibido ${value}`);
  }
  return value;
}

export async function startCodeRun({ project = ".", workItemId, unit, unitPath, maxRounds, runId } = {}) {
  const root = await resolveProject(project);
  const paths = harnessPaths(root);
  if (unit !== undefined || unitPath !== undefined) {
    throw new Error("CODE-RUN-EXTERNAL-UNIT-FORBIDDEN: code:run:start solo acepta --id de un work-item persistido");
  }
  if (!workItemId) throw new Error("CODE-RUN-WORK-ITEM-REQUIRED: entrega --id de un work-item kind=code persistido");
  const { item } = await getWorkItem(root, workItemId);
  if (item.kind === undefined) {
    throw new Error(`CODE-RUN-LEGACY-UNIT-REJECTED: ${workItemId} no declara kind=code ni code_unit persistido`);
  }
  if (item.kind !== "code") {
    throw new Error(`CODE-RUN-WORK-ITEM-KIND-INVALID: ${workItemId} declara kind=${item.kind}; code:run exige kind=code`);
  }
  if (item.assigned_role !== "developer") {
    throw new Error(`CODE-RUN-WORK-ITEM-ROLE-INVALID: ${workItemId} debe estar asignado a developer`);
  }
  // `getWorkItem` vuelve a validar el documento de disco. Se valida otra vez
  // aquí para que este límite no dependa de que el lector cambie en el futuro.
  const validated = validateCodeUnit(item.code_unit);
  if (validated.id !== workItemId) {
    throw new Error(`CODE-RUN-PERSISTED-UNIT-INVALID: code_unit.id debe coincidir con work-item.id (${workItemId})`);
  }
  const rounds = normalizeMaxRounds(maxRounds);
  return withLock(paths.locks, "code-run", async () => {
    const path = runPath(paths, validated.id);
    let archived = null;
    let inherited = null;
    if (await exists(path)) {
      const previous = await readJson(path);
      if (!TERMINAL_STATES.includes(previous.state)) {
        throw new Error(`CODE-RUN-ALREADY-ACTIVE: ${validated.id} sigue en ${previous.state}`);
      }
      // Lo que los runs anteriores entregaron sin certificarse sigue en HEAD: es parte del candidato de este (#65).
      inherited = await uncertifiedCandidate(root, [previous, ...await archivedRuns(paths, validated.id)]);
      // Terminal no es desechable: rondas, reportes y dossier son la evidencia
      // acumulada del intento anterior y sobrescribirlos la borra sin dejar
      // forma de reconstruirla.
      archived = archivePath(paths, validated.id, previous.run_id);
      await mkdir(dirname(archived), { recursive: true });
      await rename(path, archived);
    }
    const at = new Date().toISOString();
    const document = {
      schema_version: CODE_RUN_SCHEMA_VERSION,
      run_id: runId ?? randomUUID(),
      // La versión con la que se abrió el run: permite agrupar el enrutamiento por release.
      nilo_version: VERSION,
      unit_id: validated.id,
      unit: validated,
      unit_sha256: sha256(validated),
      state: "PENDING",
      max_rounds: rounds,
      round: 0,
      rounds: [],
      debug_rounds: [],
      transitions: [{ from: null, to: "PENDING", event: "create", actor: "harness",
        reason: "unit de código validada"
          + (inherited ? `; hereda la base ${inherited.base_commit.slice(0, 12)} del run anterior, que no quedó certificado` : "")
          + (archived ? `; run anterior archivado en archive/${basename(archived)}` : ""),
        at }],
      ...(inherited ? { inherited } : {}),
      escalation: null,
      created_at: at,
      updated_at: at,
    };
    const events = [logEvent(document, { event: "create" })];
    document.round = 1;
    applyTransition(document, "start", { actor: "harness", reason: "primera ronda del implementador" });
    document.baseline = dirtyBaseline(root);
    await freezeReadPriority(root, document, validated);
    // Desde dónde se mide el candidato al certificarlo: el plan de calidad mide
    // base..HEAD y una entrega sobre el árbol no recuerda de qué commit partió.
    document.base_commit = git(root, ["rev-parse", "--verify", "HEAD"], { optional: true });
    events.push(logEvent(document, { event: "start" }));
    await writeJsonAtomic(path, document);
    await appendLogEvents(paths, document.unit_id, events);
    return document;
  });
}

export async function readCodeRun(project = ".", id) {
  return loadRun(await resolveProject(project), id);
}

export async function readCodeRunLog(project = ".", id) {
  const root = await resolveProject(project);
  const path = logPath(harnessPaths(root), id);
  if (!(await exists(path))) return [];
  return (await readFile(path, "utf8")).split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
}

/**
 * Recupera una ronda DEVELOPING cuyo claim original ya se liberó o venció.
 * No cambia la entrega ni una ronda registrada: deja una transición auditable
 * que ata el run al claim y la delegación vivos del developer sustituto.
 */
/**
 * La aceptación, corrida donde se va a juzgar (#78).
 *
 * El developer verificaba en el host y el auditor certifica en la imagen del
 * runner: con Node 22 en el host y 20 en la imagen, `jsdom@30` pasó en local y
 * costó una ronda. \`code:run:try\` corre \`acceptance.test_command\` por el mismo
 * carril que la auditoría (unit-policy, con el claim del developer) y devuelve lo
 * que la auditoría vería: exit code, cola de la salida y los diagnósticos del
 * runner. No registra ronda, no mueve el run ni certifica nada: la auditoría
 * vuelve a ejecutar la aceptación por su cuenta.
 */
export async function tryAcceptance({ project = ".", id, agentId, claimId, delegationId, runCommand, runner, runnerOptions } = {}) {
  const root = await resolveProject(project);
  const { item } = await getWorkItem(root, id);
  await requireRoundActor(harnessPaths(root), { unitId: id, agentId, role: "developer", claimId, delegationId, assignedRole: item.assigned_role });
  const document = await loadRun(root, id);
  assertState(document, "DEVELOPING", "tryAcceptance");
  const command = await runAcceptanceCommand({ root, workItemId: id, unit: document.unit, runCommand, claimId, owner: agentId, runner, runnerOptions });
  const failed = command.exit_code !== 0;
  return { schema_version: "1.0.0", work_item_id: id, round: document.round, command: command.command, exit_code: command.exit_code,
    output_tail: tailOf(command.stderr) || tailOf(command.stdout) || null, duration_ms: command.duration_ms ?? null,
    runner: command.enforcement?.runner ?? null, image: command.enforcement?.image ?? null,
    runner_diagnostics: failed ? runnerDiagnostics(command, { writeSet: item.write_set }) : [],
    mount_deficits: failed ? await runnerVisibilityDiagnostics(root, [item]) : [],
    note: "no registra la ronda ni certifica: la auditoría vuelve a ejecutar la aceptación" };
}

export async function recoverCodeRun({ project = ".", id, agentId, claimId, delegationId, reason } = {}) {
  if (!usefulText(reason, 8)) throw new Error("CODE-RUN-RECOVERY-REASON-REQUIRED: explica por qué se reasigna la ronda");
  return mutateRun(project, id, async ({ root, paths, document, log }) => {
    assertState(document, "DEVELOPING", "recoverCodeRun");
    const { item } = await getWorkItem(root, document.unit_id);
    const actor = await requireRoundActor(paths, { unitId: document.unit_id, agentId, role: "developer", claimId, delegationId,
      assignedRole: item.assigned_role });
    const previous = [...document.transitions].reverse().find((entry) => entry.to === "DEVELOPING");
    const at = new Date().toISOString();
    document.recoveries ??= [];
    document.recoveries.push({ at, round: document.round, reason: reason.trim(), previous_developing_transition: previous ?? null,
      replacement: actor });
    document.transitions.push({ from: "DEVELOPING", to: "DEVELOPING", event: "recover", actor: agentId,
      reason: `claim/delegación reasignados: ${reason.trim()}`, at });
    document.updated_at = at;
    log({ event: "recover", agent: "developer", agentId, result: "REASSIGNED" });
    return document;
  });
}

/** Ficheros reales que la unit autoriza a leer, sin runtime del arnés ni dependencias. */
async function allowedReadFiles(root, patterns, limit = MAX_READ_FILES) {
  const matches = [];
  let truncated = false;
  const pending = [""];
  while (pending.length && !truncated) {
    const current = pending.shift();
    let entries;
    try {
      entries = await readdir(current ? join(root, current) : root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const relativePath = current ? `${current}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (IGNORED_DIRECTORIES.has(entry.name) || relativePath === ".Nilo/runtime") continue;
        pending.push(relativePath);
      } else if (entry.isFile() && patterns.some((pattern) => pathMatchesPattern(relativePath, pattern))
        // Un brief no señala al developer un .env o una clave aunque read_paths
        // los cubra: si los necesita, que lo pida con motivo.
        && !relativePath.split("/").some((segment) => SURVEY_SENSITIVE_NAMES.test(segment))) {
        if (matches.length >= limit) { truncated = true; break; }
        matches.push(relativePath);
      }
    }
  }
  return { files: matches.sort(), truncated };
}

/**
 * Lectura del brief: acotada y priorizada. El recorte alfabético de una lista
 * larga deja fuera justo lo que el contrato nombra, así que primero van las
 * referencias de `implementation_guidance`, luego lo que la unit va a
 * modificar y sólo después el resto del read-set. Nada de esto concede
 * permisos: `read_paths` sigue siendo el único límite de lectura.
 */
export function prioritizeReadFiles(files, unit, limit = MAX_BRIEF_READ_FILES, related = []) {
  // Con índice, entre lo que se va a modificar y el resto va lo que lo rodea:
  // lo que importa, sus pruebas y quien lo importa, en ese orden.
  const near = new Map((related ?? []).map((path, position) => [path, position]));
  const rank = (file) => {
    if (unit.implementation_guidance.references.some((reference) => pathMatchesPattern(file, reference))) return 0;
    if (unit.scope.write_paths.some((pattern) => pathMatchesPattern(file, pattern))) return 1;
    return near.has(file) ? 2 : 3;
  };
  const ranked = [...files].sort((left, right) => rank(left) - rank(right)
    || (near.get(left) ?? 0) - (near.get(right) ?? 0) || left.localeCompare(right));
  return { files: ranked.slice(0, limit), total: files.length, omitted: Math.max(0, files.length - limit) };
}

/**
 * El brief se deriva sólo de la unit persistida: si falta algo de lo que el
 * developer necesita para no adivinar, no se entrega un brief a medias. La
 * unit la validó `code:unit:validate` al crearse; esto protege a un documento
 * de run editado o dañado después.
 */
function assertBriefComplete(unit) {
  const missing = [];
  const filled = (value) => typeof value === "string" && value.trim().length > 0;
  const listed = (value) => Array.isArray(value) && value.length > 0;
  if (!filled(unit?.objective?.outcome)) missing.push("objective.outcome");
  if (!listed(unit?.scope?.write_paths)) missing.push("scope.write_paths");
  if (!Array.isArray(unit?.scope?.read_paths)) missing.push("scope.read_paths");
  if (!Number.isInteger(unit?.scope?.max_files_changed)) missing.push("scope.max_files_changed");
  if (!listed(unit?.contract?.outputs)) missing.push("contract.outputs");
  if (!listed(unit?.contract?.invariants)) missing.push("contract.invariants");
  if (!listed(unit?.acceptance?.checks)) missing.push("acceptance.checks");
  if (!filled(unit?.acceptance?.test_command)) missing.push("acceptance.test_command");
  const guidance = unit?.implementation_guidance;
  if (!guidance || !["required", "forbidden", "references"].every((key) => Array.isArray(guidance[key]))) {
    missing.push("implementation_guidance");
  }
  if (missing.length) {
    throw new Error(`CODE-BRIEF-INCOMPLETE: la unit ${unit?.id ?? "(sin id)"} no permite armar un brief sin adivinar; falta ${missing.join(", ")}`);
  }
}

/**
 * Orden fijo del brief: tarea y resultado, archivos a modificar, lectura,
 * no-objetivos, contrato, guía, aceptación, salida requerida y, sólo en un
 * retry, la ronda anterior. Sin transcripciones ni estado global.
 */
function renderPrompt(document, context) {
  const { unit } = document;
  const read = context.allowed_read_files;
  const lines = [
    `# Unit de código ${unit.id} — ronda ${document.round} de ${document.max_rounds}`,
    "",
    "## Tarea",
    `Título: ${unit.title}`,
    `Resultado esperado: ${unit.objective.outcome}`,
    "",
    "## Archivos a modificar",
    `- Escritura permitida: ${unit.scope.write_paths.join(", ")}`,
    `- Rutas prohibidas: ${unit.scope.forbidden_paths.join(", ") || "(ninguna adicional)"}`,
    `- Máximo de archivos modificados: ${unit.scope.max_files_changed}`,
    "",
    `## Lectura relevante (${read.length}${context.allowed_read_files_omitted ? ` de ${context.allowed_read_files_total}, lista acotada` : ""})`,
    `- Lectura permitida: ${unit.scope.read_paths.join(", ")}`,
    ...read.map((file) => `- ${file}`),
  ];
  if (context.allowed_read_files_omitted || context.allowed_read_files_truncated) {
    lines.push("- Hay más archivos legibles que los listados. Si necesitas otro, pide ampliación justificada al orquestador; no lo adivines.");
  }
  lines.push(
    "",
    "## No objetivos y prohibiciones",
    `- No objetivos: ${unit.objective.non_goals.join("; ") || "(ninguno declarado)"}`,
    "- No modificar archivos fuera de write_paths.",
    "- No cambiar dependencias, configuración, esquema ni contratos públicos.",
    "- No ampliar el alcance.",
    "- No declarar éxito sin entregar resumen, archivos modificados y supuestos.",
    "",
    "## Contrato",
    `- Entradas: ${unit.contract.inputs.join("; ") || "(ninguna declarada)"}`,
    `- Salidas: ${unit.contract.outputs.join("; ")}`,
    `- Invariantes: ${unit.contract.invariants.join("; ")}`,
    `- Casos borde: ${unit.contract.edge_cases.join("; ") || "(ninguno declarado)"}`,
    "",
    "## Guía de implementación",
    `- Obligatorio: ${unit.implementation_guidance.required.join("; ") || "(nada adicional)"}`,
    `- Prohibido: ${unit.implementation_guidance.forbidden.join("; ") || "(nada adicional)"}`,
    `- Referencias: ${unit.implementation_guidance.references.join("; ") || "(ninguna)"}`,
    "",
    "## Aceptación",
    ...unit.acceptance.checks.map((check) => `- ${check}`),
    `- Comando de aceptación: ${unit.acceptance.test_command}`,
    // #78: el host no es el runner (otra versión de Node, otra imagen): verde en local no dice verde en la auditoría.
    `- Antes de entregar, córrelo donde se audita: nilo code:run:try --id ${unit.id} --agent-id ID --claim-id UUID --delegation-id UUID`,
    // Un bloque que se audita entero se commitea junto cuando pasa (8.1.0, #84).
    ...(context.block ? ["", "## Bloque",
      `- Esta unit es del bloque ${context.block.ref}, que se audita, se certifica y se commitea entero.`,
      "- No commitees tu entrega: deja tus cambios en el árbol, dentro de write_paths. Nilo hace el commit del bloque cuando todas sus units pasan."] : []),
    "",
    "## Salida requerida",
    "Devuelve un JSON con estos campos, que `code:run:develop` valida uno por uno:",
    "- `summary`: qué cambiaste y por qué.",
    "- `files_changed`: rutas exactas.",
    "- `assumptions`: supuestos tomados; lista vacía si no tomaste ninguno.",
    "- `direct_tests`: al menos un comando que ejecutaste, con `command`, `exit_code`, `stdout` y `stderr` reales.",
  );
  if (context.previous) {
    lines.push(
      "",
      `## Ronda anterior (${context.previous.round})`,
      `- Rutas modificadas: ${context.previous.diff.changed_paths.join(", ") || "(ninguna)"}`,
      ...(context.previous.diff.foreign?.length
        ? [`- En el árbol, de otros (no son de esta unit: no las toques ni las reviertas): ${context.previous.diff.foreign
          .map((entry) => `${entry.path} (${entry.owner})`).join(", ")}`]
        : []),
      `- Resumen del diff: ${context.previous.diff.stat || "(sin stat)"}`,
      ...(context.previous.audit_report?.classification
        ? [`- Clase del fallo: ${context.previous.audit_report.classification.class} (${context.previous.audit_report.classification.origin})`]
        : []),
      "- Reporte del auditor:",
      ...(context.previous.audit_report?.failures ?? []).map((failure) =>
        `  - ${failure.check}: esperado ${failure.expected}; observado ${failure.observed}; evidencia ${failure.evidence}; `
        + `restricción ${failure.constraint}; recomendación ${failure.recommendation}`),
    );
  }
  return lines.join("\n");
}

function auditReportOf(round) {
  if (!round?.audit) return null;
  return {
    round: round.round,
    result: round.audit.result,
    checks: round.audit.checks,
    failures: round.audit.failures,
    commands: round.audit.commands,
    // Ausente en documentos 1.1.0: no se inventa una clase para historia anterior.
    ...(round.audit.classification ? { classification: round.audit.classification } : {}),
  };
}

async function buildBrief(root, document) {
  assertBriefComplete(document.unit);
  const scanned = await allowedReadFiles(root, document.unit.scope.read_paths);
  // Lo que el developer crea tras abrir la ronda no es contexto que se le
  // entregó: dejarlo en la lista cambiaría el brief entre que se lee y que se
  // registra, y `prompt_sha256` dejaría de representar lo que recibió.
  const baselined = new Set((document.baseline?.entries ?? []).map((entry) => entry.path));
  const created = new Set((git(root, ["ls-files", "--others", "--exclude-standard"], { optional: true }) ?? "")
    .split(/\r?\n/).filter(Boolean).map((path) => path.replaceAll("\\", "/")).filter((path) => !baselined.has(path)));
  const read = prioritizeReadFiles(scanned.files.filter((file) => !created.has(file)), document.unit, MAX_BRIEF_READ_FILES,
    document.read_priority ?? []);
  const last = document.rounds.at(-1);
  // Requisito de aislamiento de contexto: sólo diff y reporte, nunca la
  // transcripción ni el prompt de la ronda anterior.
  // Lo que la ronda atribuyó a otro no se le presenta como suyo: el fallo le
  // pediría revertirlo, y eso borra el trabajo en curso de la hermana (#84).
  const previous = document.round > 1 && last
    ? { round: last.round, diff: { changed_paths: ownChangedPaths(last.developer), foreign: last.developer.scope_foreign ?? [],
      stat: last.developer.diff.stat }, audit_report: auditReportOf(last) }
    : null;
  const block = await blockOf(root, document.unit_id);
  const context = {
    unit: document.unit,
    allowed_read_files: read.files,
    allowed_read_files_total: read.total,
    allowed_read_files_omitted: read.omitted,
    allowed_read_files_truncated: scanned.truncated,
    previous,
    ...(block?.audit === "block" ? { block: { ref: block.ref } } : {}),
  };
  return { prompt: renderPrompt(document, context), context };
}

export async function developerBrief({ project = ".", id } = {}) {
  const root = await resolveProject(project);
  const document = await loadRun(root, id);
  assertState(document, "DEVELOPING", "developerBrief");
  return buildBrief(root, document);
}

/**
 * Los documentos JSON que consume la CLI son evidencia de la conversación,
 * no parte de la entrega de código. Si viven dentro del repositorio (que es
 * precisamente lo que exige la CLI), Git los ve como archivos no trackeados y
 * los mezcla con el candidato. Eso convierte un input en un falso positivo de
 * scope y, peor, cambia la identidad que luego certifica el auditor.
 *
 * La exclusión no es un ignore genérico: la capa CLI pasa rutas concretas de
 * opciones documentadas. Se conserva además en el diff para que sea auditable
 * qué artefactos se apartaron. Todo archivo no declarado sigue contando.
 */
function cliInputPaths(paths = []) {
  if (!Array.isArray(paths)) throw new Error("CODE-RUN-CLI-INPUTS-INVALID: cliInputPaths debe ser una lista");
  return [...new Set(paths.map((path) => safeRelativePath(path, "cliInputPaths")))].sort();
}

function candidateStat(root, base, head, excluded) {
  const args = ["diff", "--stat"];
  if (base) args.push(base, head);
  if (excluded.length) args.push("--", ".", ...excluded.map((path) => `:(exclude)${path}`));
  return git(root, args, { optional: true }) ?? "";
}

/**
 * Foto del arbol sucio en el momento de abrir una ronda.
 *
 * El diff de una ronda sin rango de commits se mide sobre el arbol de trabajo
 * entero, asi que cualquier fichero ajeno que ya estuviera sin commitear
 * -notas del propietario, salida de otra herramienta, trabajo en paralelo- se
 * le imputaba a la unit y la reprobaba por alcance sin que nadie de la unit lo
 * hubiera tocado. Guardar ruta y hash al abrir la ronda permite responder la
 * unica pregunta que importa: lo produjo esta ronda o ya estaba ahi.
 *
 * Se guarda el hash, no solo la ruta: si el implementador vuelve a tocar un
 * fichero que ya estaba sucio, el hash cambia y cuenta entero.
 */
/**
 * El orden de lectura que da el índice se fija al abrir la ronda, igual que la
 * foto del árbol: si se recalculara al registrar la entrega, un import que el
 * developer añade cambiaría el brief, y `prompt_sha256` dejaría de ser el del
 * brief que recibió. Sin índice construido no se escribe nada y la lectura se
 * prioriza como siempre.
 */
async function freezeReadPriority(root, document, unit) {
  const related = await relatedReadPaths({ project: root, writePatterns: unit.scope.write_paths }).catch(() => null);
  if (related) document.read_priority = related;
  else delete document.read_priority;
}

export function dirtyBaseline(root) {
  const entries = workingTreePaths(root)
    .map((path) => ({ path, sha256: hashWorkingFile(root, path) }))
    .filter((entry) => entry.sha256);
  // El HEAD con que se abre la ronda es desde dónde se mide lo que entrega, aunque
  // lo commitee antes de registrarlo, como le pide su prompt (#64).
  return { taken_at: new Date().toISOString(), head: git(root, ["rev-parse", "--verify", "HEAD"], { optional: true }), entries };
}

/**
 * Desde qué commit se mide la ronda abierta. Una baseline anterior a 5.20.2 no
 * guarda `head`; en la primera ronda es el mismo punto que `base_commit`.
 */
function roundOpeningHead(document) {
  return document.baseline?.head ?? (document.round === 1 ? document.base_commit ?? null : null);
}

/** Rutas que siguen exactamente como estaban cuando se abrio la ronda. */
function untouchedSince(root, baseline) {
  const untouched = new Set();
  for (const entry of baseline?.entries ?? []) {
    if (hashWorkingFile(root, entry.path) === entry.sha256) untouched.add(entry.path);
  }
  return untouched;
}

function collectDiff(root, base, head, inputPaths = [], baseline = null, opening = null) {
  const excludedPaths = cliInputPaths(inputPaths);
  const excluded = new Set(excludedPaths);
  const isolate = (paths) => {
    const changed = [...new Set(paths)];
    const excludedCliInputs = changed.filter((path) => excluded.has(path));
    return {
      changed_paths: changed.filter((path) => !excluded.has(path)),
      excluded_cli_input_paths: excludedCliInputs,
    };
  };
  if (base) {
    const target = head ?? "HEAD";
    const paths = isolate(changedPaths(root, base, target).map((entry) => entry.path));
    return {
      mode: "commit-range",
      base,
      head: target,
      ...paths,
      pre_existing_dirty: [],
      stat: candidateStat(root, base, target, excludedPaths),
    };
  }
  const untracked = (git(root, ["ls-files", "--others", "--exclude-standard"], { optional: true }) ?? "")
    .split(/\r?\n/).filter(Boolean).map((path) => path.replaceAll("\\", "/"));
  const stat = candidateStat(root, null, null, excludedPaths);
  // `git status --porcelain` colapsa un directorio nuevo entero en su prefijo
  // (`docs/`), y un prefijo no se puede contrastar contra el write-set ni
  // revertir: la violación quedaría sin ruta. Las altas se toman de
  // `ls-files --others`, que las enumera fichero a fichero.
  const tracked = dirtyPaths(root).filter((path) => !path.endsWith("/"));
  // Lo que ya estaba sucio al abrir la ronda y sigue igual no lo entregó esta
  // ronda. Se declara aparte en vez de descartarse: el auditor tiene que poder
  // ver qué se descontó y por qué.
  const untouched = untouchedSince(root, baseline);
  const observed = [...new Set([...tracked, ...untracked])];
  const preExisting = observed.filter((path) => untouched.has(path));
  const dirty = observed.filter((path) => !untouched.has(path));
  // Lo commiteado desde que se abrió la ronda también es su entrega (#64).
  const current = git(root, ["rev-parse", "--verify", "HEAD"], { optional: true });
  const committed = opening && current && opening !== current ? changedPaths(root, opening, current).map((entry) => entry.path) : [];
  if (committed.length && !isolate(dirty).changed_paths.length) {
    return { mode: "commit-range", base: opening, head: current, ...isolate(committed), pre_existing_dirty: preExisting,
      stat: candidateStat(root, opening, current, excludedPaths) };
  }
  const paths = isolate([...committed, ...dirty]);
  return {
    mode: "working-tree",
    base: committed.length ? opening : null,
    head: null,
    ...paths,
    pre_existing_dirty: preExisting,
    stat: [committed.length ? candidateStat(root, opening, current, excludedPaths) : "", stat,
      ...untracked.filter((path) => !excluded.has(path) && !untouched.has(path)).map((path) => ` ${path} | nuevo`)].filter(Boolean).join("\n"),
  };
}

function scopeConstraint(scope) {
  return `write_paths: ${scope.write_paths.join(", ")}; forbidden_paths: ${scope.forbidden_paths.join(", ") || "(ninguna)"}; `
    + `max_files_changed: ${scope.max_files_changed}`;
}

/**
 * Informe de auditoría pre-construido para una violación de alcance.
 *
 * Se arma aquí, con el diff delante, para que el auditor pueda emitir el FAIL
 * sin ejecutar nada: gastar el comando de aceptación sobre un diff que ya
 * incumple el contrato mide otra cosa y encima da un veredicto ambiguo si pasa.
 */
function scopeFailures(verification, changes, scope) {
  const since = changes.base ? `desde ${changes.base.slice(0, 12)}` : "sin base";
  const evidence = `candidato ${since} con ${verification.changed_count} ruta(s): ${changes.paths.join(", ") || "(ninguna)"}`;
  const constraint = scopeConstraint(scope);
  // Revertir es volver a la base del candidato: lo que sólo deshace la última ronda deja el cambio en el candidato.
  const revert = (path) => (changes.base
    ? `revierte ${path} a su contenido en la base del candidato (git checkout ${changes.base} -- ${path}; si no existía, bórralo)`
    : `revierte ${path}`);
  return verification.violations.map((violation) => ({
    check: `alcance declarado de la unit (${violation.kind})`,
    expected: violation.expected,
    observed: violation.observed,
    evidence,
    constraint,
    recommendation: violation.kind === "max-files-changed"
      ? `reduce el cambio a ${scope.max_files_changed} archivo(s) o divide la unit; no amplíes el alcance por tu cuenta`
      : `${revert(violation.path)} y aplica el cambio dentro de write_paths (${scope.write_paths.join(", ")}); `
        + "si tocarlo es imprescindible, pide ampliación explícita del alcance al orquestador",
    detail: violation.detail,
  }));
}

function assertDeveloperResponse(response) {
  if (!response || typeof response !== "object" || Array.isArray(response)) {
    throw new Error("CODE-DEVELOPER-RESPONSE-INCOMPLETE: falta la respuesta del implementador");
  }
  if (!usefulText(response.summary, 12)) throw new Error("CODE-DEVELOPER-RESPONSE-INCOMPLETE: falta summary");
  if (!Array.isArray(response.files_changed) || response.files_changed.some((entry) => typeof entry !== "string" || !entry.trim())) {
    throw new Error("CODE-DEVELOPER-RESPONSE-INCOMPLETE: falta files_changed");
  }
  if (!Array.isArray(response.assumptions) || response.assumptions.some((entry) => typeof entry !== "string" || !entry.trim())) {
    throw new Error("CODE-DEVELOPER-RESPONSE-INCOMPLETE: falta assumptions");
  }
  if (!Array.isArray(response.direct_tests) || !response.direct_tests.length) {
    throw new Error("CODE-DEVELOPER-DIRECT-TESTS-REQUIRED: falta direct_tests con resultados reales");
  }
  const directTests = response.direct_tests.map((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)
      || !usefulText(entry.command, 1) || !Number.isInteger(entry.exit_code)
      || typeof entry.stdout !== "string" || typeof entry.stderr !== "string") {
      throw new Error(`CODE-DEVELOPER-DIRECT-TEST-INVALID: direct_tests[${index}] requiere command, exit_code, stdout y stderr`);
    }
    return {
      command: redactSecrets(entry.command.trim()),
      exit_code: entry.exit_code,
      stdout: clip(redactSecrets(entry.stdout)),
      stderr: clip(redactSecrets(entry.stderr)),
      result_status: entry.exit_code === 0 ? "PASS" : "FAIL",
      // El arnés no ejecuta esto: lo escribe el implementador. Presentarlo como
      // "prueba" invita a que el auditor lo dé por verificado, que es
      // exactamente como se firma un PASS que nadie midió. Se dice quién lo
      // declara y que nadie lo comprobó.
      source: "declared-by-developer",
      verified_by_harness: false,
    };
  });
  return {
    summary: redactSecrets(response.summary.trim()),
    files_changed: response.files_changed.map((entry) => entry.trim().replaceAll("\\", "/")),
    // `assumptions` es texto libre del mismo agente y del mismo objeto que
    // `summary`: se redacta igual.
    assumptions: response.assumptions.map((entry) => redactSecrets(entry.trim())),
    direct_tests: directTests,
  };
}

/**
 * Identidad del candidato que el developer entregó. Para un rango Git se
 * conserva commit+tree; para un árbol sin commit se firma cada ruta cambiada.
 * Un SHA de HEAD por sí solo no representa cambios sin commitear.
 */
async function developerCandidate(root, diff) {
  if (diff.mode === "commit-range") {
    return { mode: "git", ...candidate(root, diff.head) };
  }
  const files = await contentFingerprint(root, diff.changed_paths);
  const base = candidate(root);
  const body = { base, files };
  return { mode: "working-tree", base, files, tree_sha256: sha256(body) };
}

export async function recordDeveloperRound({ project = ".", id, agentId, claimId, delegationId, model = null, response, base, head,
  cliInputPaths: inputPaths = [] } = {}) {
  if (!usefulText(agentId, 1)) throw new Error("CODE-DEVELOPER-RESPONSE-INCOMPLETE: falta agent_id");
  const normalized = assertDeveloperResponse(response);
  const document = await mutateRun(project, id, async ({ root, paths, document, log }) => {
    assertState(document, "DEVELOPING", "recordDeveloperRound");
    const { item } = await getWorkItem(root, document.unit_id);
    const actor = await requireRoundActor(paths, { unitId: document.unit_id, agentId, role: "developer", claimId, delegationId, assignedRole: item.assigned_role });
    // El prompt se re-renderiza aquí porque es una función determinista del
    // documento: persistirlo en `developerBrief` obligaría a escribir el run
    // sólo para leerlo, y dejaría un prompt guardado que nadie llegó a usar.
    const { prompt } = await buildBrief(root, document);
    const diff = collectDiff(root, base, head, inputPaths, document.baseline, roundOpeningHead(document));
    const deliveryCandidate = await developerCandidate(root, diff);
    const changes = candidateScopePaths(root, document, diff, await foreignWork(root, document.unit_id));
    const verification = verifyDiffScope(changes.paths, document.unit.scope);
    const openedAt = [...document.transitions].reverse().find((entry) => entry.to === "DEVELOPING")?.at ?? document.updated_at;
    const round = {
      round: document.round,
      developer: {
        agent_id: agentId,
        claim_id: actor.claim_id,
        delegation_id: actor.delegation_id,
        model,
        prompt: clip(redactSecrets(prompt)),
        prompt_sha256: sha256(prompt),
        response: normalized,
        diff,
        candidate: deliveryCandidate,
        // El alcance se aplica al candidato, no a la ronda (#65): lo que se midió y desde dónde.
        scope_base: changes.base,
        scope_paths: changes.paths,
        // Lo que el diff traía y es de otro, con su dueño (#71, #84): no es de esta entrega.
        scope_foreign: changes.foreign,
        scope_verification: verification,
        recorded_at: new Date().toISOString(),
        ...runtimeTiming(response.started_at ?? openedAt, response.finished_at ?? new Date().toISOString()),
      },
      audit: null,
    };
    if (!verification.ok) {
      round.pending_scope_failure = { reason: "scope", failures: scopeFailures(verification, changes, document.unit.scope) };
    }
    document.rounds.push(round);
    applyTransition(document, "develop", { actor: agentId, reason: verification.ok ? "entrega dentro del alcance" : "entrega fuera del alcance" });
    log({ event: "developer-round", agent: "developer", agentId, model, result: verification.ok ? "IN-SCOPE" : "SCOPE-VIOLATION" });
    await recordDeveloperHistory(root, document, actor, item.assigned_role,
      [`code-run ${document.run_id}: entrega de ronda ${document.round} lista para auditoría`]);
    return document;
  });
  const root = await resolveProject(project);
  // Una code unit siempre entra al ciclo developer→auditor, incluso si su
  // riesgo declarado no exigiría auditoría en el flujo genérico de units.
  await synchronizeUnitToRun(root, document);
  // La fase del developer terminó: su claim bloquearía al auditor, que chocaba
  // con "Conflicto con claim activo" hasta que alguien lo soltara a mano.
  const claim = document.rounds.at(-1).developer;
  const holder = await readJson(unitFile(harnessPaths(root).claims, document.unit_id)).catch(() => null);
  if (holder?.claim_id === claim.claim_id) {
    await releaseClaim({ project: root, id: document.unit_id, claimId: claim.claim_id, owner: holder.owner, via: "code:run:develop" });
  }
  return document;
}

/** Dónde se anota la auditoría: la ronda del implementador o la del debugger. */
export function auditTarget(document) {
  const last = [...document.transitions].reverse().find((entry) => entry.to === "AUDITING");
  if (last?.event === "debug-retry") return { kind: "debug", entry: document.debug_rounds.at(-1) };
  return { kind: "round", entry: document.rounds.at(-1) };
}

/**
 * Identidad de la entrega que se está auditando.
 *
 * `auditRound` lee el documento, resuelve el objetivo y ejecuta el comando de
 * aceptación FUERA del lock —una suite puede tardar minutos y serializarla
 * dentro del lock bloquearía toda operación sobre la unit—, así que entre la
 * lectura y la escritura el run puede haber avanzado de ronda. `AUDITING` no
 * distingue *qué* `AUDITING`: sin esta identidad, el veredicto calculado sobre
 * la ronda N se estampa sobre la ronda N+1 y puede cerrar el run sin que la
 * última entrega se haya auditado de hecho.
 *
 * No basta con `round`: una vuelta del debugger no consume presupuesto, así que
 * dos `debug_rounds` distintos comparten número de ronda. De ahí `index`. Y
 * `run_id` cubre el reinicio de la unit, que archiva el documento y empieza otro.
 */
function roundIdentity(document, target) {
  return {
    run_id: document.run_id,
    round: document.round,
    kind: target.kind,
    index: target.kind === "debug" ? target.entry.index : target.entry.round,
    recorded_at: target.kind === "debug" ? target.entry.recorded_at : target.entry.developer.recorded_at,
    prompt_sha256: target.kind === "debug" ? null : target.entry.developer.prompt_sha256,
  };
}

function describeIdentity(identity) {
  if (!identity) return "ninguna entrega pendiente de auditar";
  const what = identity.kind === "debug"
    ? `ronda ${identity.round}, vuelta ${identity.index} del debugger`
    : `ronda ${identity.index} del implementador`;
  return `run ${identity.run_id}, ${what} (registrada ${identity.recorded_at})`;
}

export function assertCheckCoverage(checks, checkResults) {
  if (!Array.isArray(checkResults)) throw new Error("CODE-AUDIT-CHECKS-INCOMPLETE: falta la lista de resultados");
  const problems = [];
  const seen = checkResults.map((entry) => (typeof entry?.check === "string" ? entry.check.trim() : ""));
  for (const check of checks) {
    const times = seen.filter((value) => value === check).length;
    if (times === 0) problems.push(`falta ${check}`);
    if (times > 1) problems.push(`sobra ${check}`);
  }
  for (const value of new Set(seen)) if (!checks.includes(value)) problems.push(`sobra ${value || "(check sin nombre)"}`);
  if (problems.length) throw new Error(`CODE-AUDIT-CHECKS-INCOMPLETE: ${problems.join("; ")}`);
}

const CHECK_DETAIL_FIELDS = Object.freeze(["expected", "observed", "evidence", "constraint", "recommendation"]);

export function normalizeCheckResults(checkResults) {
  return checkResults.map((entry) => {
    const check = entry.check.trim();
    const status = entry.status === "PASS" ? "PASS" : "FAIL";
    const detail = {
      expected: entry.expected ?? null,
      observed: entry.observed ?? null,
      evidence: entry.evidence ?? null,
      constraint: entry.constraint ?? null,
      recommendation: entry.recommendation ?? null,
    };
    // La suficiencia se mide sobre el texto que entregó el auditor: redactar
    // primero podría alargar un campo vago hasta el mínimo y darlo por bueno.
    if (status === "FAIL") {
      for (const field of CHECK_DETAIL_FIELDS) {
        if (!usefulText(detail[field], 12)) throw new Error(`CODE-AUDIT-REPORT-VAGUE: ${check}: falta ${field}`);
      }
      if (EMPTY_RECOMMENDATION.test(detail.recommendation)) {
        throw new Error(`CODE-AUDIT-REPORT-VAGUE: ${check}: recommendation no dice qué cambiar`);
      }
    }
    // La exigencia era asimétrica: un FAIL tenía que sostenerse con cinco
    // campos y un PASS no tenía que sostenerse con nada. El arnés pedía rigor
    // sólo para reprobar, y por ahí entra el "PASS" con cifras que nadie midió.
    // `evidence` y `observed` son el mínimo que hace verificable un aprobado:
    // qué se observó y de dónde sale.
    if (status === "PASS") {
      for (const field of ["observed", "evidence"]) {
        if (!usefulText(detail[field], 12)) {
          throw new Error(`CODE-AUDIT-REPORT-VAGUE: ${check}: un PASS también necesita ${field}`);
        }
      }
    }
    // `check` NO se redacta: `assertCheckCoverage` lo compara por igualdad
    // exacta contra `unit.acceptance.checks`. Los cinco campos de detalle sí,
    // porque son texto libre —`evidence` es donde el auditor pega la salida de
    // un comando— y además se reenvían al implementador en el brief siguiente.
    const record = { check, status };
    for (const field of CHECK_DETAIL_FIELDS) record[field] = redactSecrets(detail[field]);
    if (status === "FAIL" && entry.failure_class !== undefined && entry.failure_class !== null) record.failure_class = entry.failure_class;
    return record;
  });
}

function tailOf(text, lines = 5) {
  return String(text ?? "").split(/\r?\n/).filter((line) => line.trim()).slice(-lines).join(" | ");
}

/**
 * El fallo que escribe el arnés cuando el auditor aprueba sus checks y la
 * aceptación sale en rojo. Su `observed` lleva el síntoma que midió —exit code y
 * últimas líneas de la salida—, no sólo el exit code: la repetición compara
 * check y observado, y con el exit code solo dos causas distintas del mismo
 * comando contaban como el mismo fallo (#77).
 */
function commandFailure(command, unit) {
  const evidence = tailOf(command.stderr) || tailOf(command.stdout) || "el comando no emitió salida";
  return {
    check: `comando de aceptación ${unit.acceptance.test_command}`,
    expected: `exit code 0 al ejecutar ${unit.acceptance.test_command}`,
    observed: `exit code ${command.exit_code} al ejecutar ${unit.acceptance.test_command}: ${evidence}`,
    evidence: `últimas líneas de la salida: ${evidence}`,
    constraint: `acceptance.test_command declarado por la unit ${unit.id}: ${unit.acceptance.test_command}`,
    recommendation: `reproduce ${unit.acceptance.test_command} en local y corrige lo que señala esa salida antes de volver a entregar`,
  };
}

/**
 * Contraste entre lo que el implementador declaró y lo único que se ejecutó.
 *
 * `direct_tests` no los corre el arnés, así que por sí solos no prueban nada.
 * Pero cuando el implementador declara el mismo comando que la unit acepta, hay
 * con qué contrastarlo: si él dijo que salía en verde y la ejecución real sale
 * en rojo, eso no es un fallo más de la ronda, es una entrega que afirmó algo
 * que no comprobó. El auditor tiene que verlo escrito.
 */
function contradictedDeclarations(entry, unit, command) {
  if (!command || !Number.isInteger(command.exit_code)) return [];
  const declared = entry?.developer?.response?.direct_tests ?? [];
  const wanted = unit.acceptance.test_command.trim();
  return declared
    .filter((test) => test.command.trim() === wanted && test.exit_code !== command.exit_code)
    .map((test) => ({
      command: test.command,
      declared_exit_code: test.exit_code,
      observed_exit_code: command.exit_code,
      detail: `el implementador declaró exit code ${test.exit_code} para ${test.command} y la ejecución real dio ${command.exit_code}`,
    }));
}

/**
 * Deuda ya registrada con unit responsable, en el momento de auditar.
 *
 * Un RELATED-FOLLOW-UP con destino registrado no es un defecto de este
 * candidato: es trabajo de otra unit, y por eso `verifyFindings` no lo trata
 * como bloqueo ni el veredicto lo lee. Lo que sí pasaba es que el auditor,
 * además de registrar la deuda, reprobaba el criterio por ella y se consumía
 * una ronda. El arnés no puede leer la intención del auditor, pero sí puede
 * dejar las dos cosas juntas en la misma evidencia: un FAIL que convive con
 * deuda ya encauzada queda a la vista de quien revise la ronda.
 */
async function registeredFollowUps(root, unitId) {
  const findings = await listFindings(root, unitId).catch(() => []);
  return findings
    .filter((entry) => entry.finding?.body?.classification === "RELATED-FOLLOW-UP" && entry.finding.body.target_work_item_id)
    .map((entry) => ({ finding_id: entry.finding.body.finding_id, target_work_item_id: entry.finding.body.target_work_item_id }));
}

/**
 * Defecto declarado de ESTE candidato, abierto y sobre este commit.
 *
 * `audit:create` ya exige esto para firmar un veredicto FAIL: un fallo que
 * nadie ha declarado como defecto del candidato no es un defecto del
 * candidato. La regla vivía sólo en el carril de gobierno, así que en el
 * ciclo -que es donde se gastan las rondas- un FAIL se sostenía con cinco
 * campos de texto y nada más.
 */
async function openDirectCandidate(root, unitId) {
  const findings = await listFindings(root, unitId).catch(() => []);
  const head = candidate(root);
  return findings.some((entry) => entry.finding?.body?.classification === "DIRECT-CANDIDATE"
    && entry.finding.lifecycle?.status === "OPEN"
    && entry.finding.body.candidate?.commit_sha === head.commit_sha);
}

function isInfrastructureOrBindingFailure(failures, commands) {
  const evidence = [
    ...failures.flatMap((failure) => [failure.check, failure.expected, failure.observed, failure.evidence, failure.constraint]),
    ...commands.flatMap((command) => [command?.stdout, command?.stderr]),
  ].filter(Boolean).join("\n");
  // No basta con que una prueba mencione "network" o "timeout": ambos son
  // resultados funcionales perfectamente posibles. Sólo bloqueamos cuando la
  // evidencia identifica infraestructura/binding de forma inequívoca.
  return /\b(infraestructura|infrastructure|binding|ECONN(?:REFUSED|RESET|ABORTED)|E(?:ADDRINUSE|AI_AGAIN|HOSTUNREACH|NETUNREACH|NCONNRESET|NOTFOUND|PIPE|TIMEDOUT|NOSPC)|spawn\s+(?:ENOENT|EACCES|EPERM))\b/i.test(evidence);
}

async function runAcceptanceCommand({ root, workItemId, unit, runCommand, proposal, approval, claimId, owner, runner, runnerOptions }) {
  const parsed = parseCommand(unit.acceptance.test_command);
  const argv = [parsed.executable, ...parsed.args];
  let result;
  let authorizationMode = null;
  let executionRunId = null;
  if (typeof runCommand === "function") {
    result = await runCommand({ root, command: unit.acceptance.test_command, argv });
  } else if (!proposal && !approval) {
    // Sin carril, el rechazo de la política ya nombra la unit y sus dos salidas
    // (aprovisionar el runner o el carril de host del contrato): se propaga tal cual.
    const run = await runUnitLocalOperation({ project: root, workItemId, command: unit.acceptance.test_command,
      claimId, owner, runner, runnerOptions });
    result = run.result;
    authorizationMode = run.authorization.mode;
    executionRunId = run.run_id;
  } else {
    if (!proposal || !approval) {
      throw new Error("CODE-AUDIT-EXECUTION-APPROVAL-REQUIRED: --proposal y --execution-approval van juntas; "
        + "sin ninguna de las dos, code:run:audit usa el carril unit-policy del runner aislado.");
    }
    const proposalValue = await readJson(underRoot(root, safeRelativePath(proposal, "proposal")));
    const operation = proposalValue?.operation ?? {};
    if (operation.requested_executable !== parsed.executable || canonicalJson(operation.args ?? []) !== canonicalJson(parsed.args)) {
      throw new Error(`CODE-AUDIT-COMMAND-MISMATCH: la proposal ejecuta ${[operation.requested_executable, ...(operation.args ?? [])].join(" ")} `
        + `y la unit declara ${unit.acceptance.test_command}`);
    }
    const run = await runExecutionProposal({ project: root, proposal, approval, apply: true, runner, runnerOptions });
    result = run.result;
    authorizationMode = run.authorization?.mode ?? null;
  }
  const startedAt = result?.started_at ?? new Date().toISOString();
  return {
    command: unit.acceptance.test_command,
    argv,
    exit_code: Number.isInteger(result?.exit_code) ? result.exit_code : -1,
    stdout: clip(redactSecrets(result?.stdout ?? "")),
    stderr: clip(redactSecrets(result?.stderr ?? "")),
    ...runtimeTiming(startedAt, result?.finished_at ?? new Date().toISOString()),
    enforcement: result?.enforcement ?? null,
    ...(authorizationMode ? { authorization_mode: authorizationMode } : {}),
    ...(executionRunId ? { execution_run_id: executionRunId } : {}),
  };
}

function hypothesesFrom(document) {
  // Una ronda devuelta la gastó el arnés: lo que mostró no dice nada del candidato (#84).
  const rounds = document.rounds.filter((round) => round.audit && !round.voided);
  if (rounds.length < 2) return [];
  const derivedFrom = rounds.map((round) => `round-${round.round}`);
  const hypotheses = [];

  const names = [...new Set(rounds.flatMap((round) => round.audit.failures.map((failure) => failure.check)))];
  for (const name of names) {
    const failures = rounds.map((round) => round.audit.failures.find((failure) => failure.check === name));
    if (failures.some((failure) => !failure)) continue;
    hypotheses.push({
      statement: `El check "${name}" falló en las ${rounds.length} rondas: ninguna implementación tocó su causa.`,
      derived_from: derivedFrom,
      evidence: failures.map((failure, index) => `round-${rounds[index].round}: ${failure.observed}`),
    });
    const observed = failures.map((failure) => failure.observed);
    if (new Set(observed).size === 1) {
      hypotheses.push({
        statement: `El observado de "${name}" no cambió entre rondas: el síntoma medido es idéntico, así que el cambio aplicado no lo alcanza.`,
        derived_from: derivedFrom,
        evidence: [observed[0]],
      });
    }
  }

  const exitCodes = rounds.map((round) => round.audit.commands.at(-1)?.exit_code).filter((code) => Number.isInteger(code));
  if (exitCodes.length === rounds.length && new Set(exitCodes).size === 1 && exitCodes[0] !== 0) {
    hypotheses.push({
      statement: `El comando de aceptación terminó siempre con exit code ${exitCodes[0]}: el fallo es estable, no intermitente.`,
      derived_from: derivedFrom,
      evidence: rounds.map((round) => `round-${round.round}: ${round.audit.commands.at(-1).command} -> ${round.audit.commands.at(-1).exit_code}`),
    });
  }

  const kinds = rounds.map((round) => new Set(round.audit.scope_verification.violations.map((violation) => violation.kind)));
  for (const kind of new Set(kinds.flatMap((set) => [...set]))) {
    if (!kinds.every((set) => set.has(kind))) continue;
    hypotheses.push({
      statement: `La violación de alcance "${kind}" se repitió en todas las rondas: el implementador no acepta el write-set declarado o el write-set no cubre el cambio necesario.`,
      derived_from: derivedFrom,
      evidence: rounds.map((round) => `round-${round.round}: ${round.audit.scope_verification.violations.filter((violation) => violation.kind === kind).map((violation) => violation.observed).join(", ")}`),
    });
  }
  return hypotheses;
}

function buildEscalation(document) {
  const { unit } = document;
  return {
    created_at: new Date().toISOString(),
    unit,
    audit_reports: document.rounds.filter((round) => !round.voided).map(auditReportOf).filter(Boolean),
    diffs: document.rounds.map((round) => ({ round: round.round, ...round.developer.diff })),
    hypotheses: hypothesesFrom(document),
    constraints: [
      `write_paths: ${unit.scope.write_paths.join(", ")}`,
      `forbidden_paths: ${unit.scope.forbidden_paths.join(", ") || "(ninguna)"}`,
      `max_files_changed: ${unit.scope.max_files_changed}`,
      ...unit.implementation_guidance.forbidden.map((entry) => `prohibido: ${entry}`),
      ...unit.contract.invariants.map((entry) => `invariante: ${entry}`),
    ],
    scope_authorization: null,
  };
}

const relativeTo = (root, path) => path.slice(root.length + 1).replaceAll("\\", "/");

/**
 * El PASS certifica en el mismo comando (C2, 5.12.0).
 *
 * Tras el PASS quedaban cuatro comandos más bajo el TTL del claim del auditor
 * —quality:plan, quality:approve, quality:run y audit:create—, y si el claim
 * vencía entre medias la firma quedaba pendiente (#40). Aquí se recorren con el
 * mismo claim y sin pedir nada: el plan del candidato, su ejecución por el
 * carril automático del runner aislado y el recibo, reutilizando la aceptación
 * como evidencia cuando una validación requerida es exactamente esa ejecución.
 *
 * Lo que exige al propietario —un plan CONFIGURATION_REQUIRED, una operación
 * fuera del carril, un candidato sin commitear— no se fuerza: el PASS se
 * conserva, la certificación queda PENDING con su motivo, y la ventana de 5.11.1
 * con los comandos separados sigue siendo la salida.
 */
async function certifyPass({ root, id, agentId, claimId, document, executionRunId, runner, runnerOptions }) {
  const uncommitted = uncommittedCandidatePaths(root, document, await foreignWork(root, id));
  if (uncommitted.length) {
    return certificationPending("CERTIFICATION-CANDIDATE-UNCOMMITTED", `el candidato tiene cambios sin commitear (${uncommitted.slice(0, 5).join(", ")}): `
      + "el plan de calidad mide base..HEAD. Commitea el candidato dentro del write_set y certifica con quality:plan, quality:run y audit:create");
  }
  const planned = await certificationPlan(root, id, document);
  if (planned.pending) return planned.pending;
  const runId = `certificacion-${document.run_id}-${document.round}`.replace(/[^A-Za-z0-9._-]/g, "-");
  const executed = await certificationRun(root, id, { ...planned, runId, agentId, claimId, executionRunId, runner, runnerOptions });
  if (executed.pending) return executed.pending;
  return certificationReceipt(root, id, { ...planned, ...executed, runId, agentId, claimId });
}

/**
 * Las tres fases de la certificación de un PASS: el plan del candidato, su
 * ejecución por el carril automático y el recibo. Cada una devuelve lo que la
 * siguiente necesita o `{ pending }` con el motivo, y no fuerza nada de lo que
 * exige otro paso.
 */
export function certificationPending(code, detail, extra = {}) {
  return { status: "PENDING", code, detail, ...extra, attempted_at: new Date().toISOString() };
}

export async function certificationPlan(root, id, document, options = {}) {
  let plan;
  try { plan = await planForCertification(root, id, document, options); }
  catch (error) { return { pending: certificationPending("CERTIFICATION-PLAN-FAILED", error.message) }; }
  if (!plan.base) {
    return { pending: certificationPending("CERTIFICATION-BASE-UNKNOWN", "el run no registra de qué commit parte el candidato; certifica con quality:plan --base SHA") };
  }
  const planPath = relativeTo(root, plan.path);
  if (plan.plan.status !== "READY") {
    return { pending: certificationPending("QUALITY-CONFIGURATION-REQUIRED", `el Quality Plan de ${id} no es ejecutable (${plan.plan.status}): `
      + `falta ${(plan.plan.missing_required_categories ?? []).join(", ") || "una validación requerida"}`, { quality_plan: planPath }) };
  }
  return { plan: plan.plan, planPath };
}

export async function certificationRun(root, id, { plan, planPath, runId, agentId, claimId, executionRunId, runner, runnerOptions }) {
  let report;
  try {
    const executionRunner = await selectExecutionRunner(root, { workItemId: id, runner, runnerOptions });
    report = await executeQualityPlan({ project: root, qualityPlan: planPath, role: "auditor", runId,
      executionRunner: executionRunner ?? undefined, claimId, owner: agentId, acceptanceRunId: executionRunId });
  } catch (error) {
    return { pending: certificationPending("CERTIFICATION-APPROVAL-REQUIRED", `las validaciones requeridas no caben en el carril automático: ${error.message}`,
      { quality_plan: planPath }) };
  }
  if (!report.ok) {
    // La suite del bloque corre con su última unit: un rojo puede venir de cualquiera de ellas.
    const regression = plan.block_regression?.closes_block
      ? `; incluye la regresión del bloque ${plan.block_regression.block}, que cubre también ${plan.block_regression.units.filter((unit) => unit !== id).join(", ")}` : "";
    return { pending: certificationPending("CERTIFICATION-QUALITY-RUN-FAILED", `la Quality Run ${runId} no terminó en verde: `
      + report.results.filter((result) => !["PASS", "CACHED"].includes(result.result_status)).map((result) => `${result.id}=${result.result_status}`).join(", ") + regression,
      { quality_plan: planPath, quality_run: report.path }) };
  }
  return { report, reused: report.results.filter((result) => result.reused_from === "acceptance").map((result) => result.id) };
}

export async function certificationReceipt(root, id, { planPath, report, reused, runId, agentId, claimId }) {
  let receipt;
  try { receipt = await createAuditReceipt({ project: root, id, auditorAgent: agentId, verdict: "PASS", runId, qualityPlan: planPath }); }
  catch (error) { return certificationPending("CERTIFICATION-RECEIPT-FAILED", error.message, { quality_plan: planPath, quality_run: report.path }); }
  // Con el recibo emitido el trabajo del auditor terminó: el claim pasa al
  // orquestador, igual que code:run:develop suelta el del developer.
  await releaseClaim({ project: root, id, claimId, owner: agentId }).catch(() => null);
  return { status: "CERTIFIED", receipt: relativeTo(root, receipt.path), quality_plan: planPath, quality_run: report.path,
    reused_from_acceptance: reused, certified_at: new Date().toISOString() };
}

/**
 * Una unit de un bloque que se audita entero (8.1.0, #84) no se audita sola:
 * su veredicto, su certificación y su commit son los del bloque.
 */
async function assertAuditedByUnit(root, id) {
  const block = await blockOf(root, id);
  if (block?.audit !== "block") return;
  throw new Error(`CODE-RUN-BLOCK-AUDIT: ${id} es del bloque ${block.ref}, que se audita entero: un auditor juzga todas sus units con `
    + `nilo code:block:audit --block ${block.ref} --agent-id ID --claim-id UUID --delegation-id UUID --check-results PATH`);
}

export async function auditRound({ project = ".", id, agentId, claimId, delegationId, model = null, checkResults, runCommand, proposal, approval,
  runner, runnerOptions } = {}) {
  if (!usefulText(agentId, 1)) throw new Error("CODE-AUDIT-CHECKS-INCOMPLETE: falta agent_id del auditor");
  const root = await resolveProject(project);
  await assertAuditedByUnit(root, id);
  // Se comprueba antes de ejecutar la aceptación: un actor ajeno no puede
  // gastar comandos ni producir evidencia para una ronda que no le pertenece.
  const { item } = await getWorkItem(root, id);
  await requireRoundActor(harnessPaths(root), { unitId: id, agentId, role: "auditor", claimId, delegationId,
    assignedRole: item.assigned_role, claimRole: "auditor" });
  const judgement = await judgeDelivery({ root, id, item, document: await loadRun(root, id), agentId, claimId, checkResults, runCommand,
    proposal, approval, runner, runnerOptions });
  const documentAfterAudit = await recordJudgement({ project, id, agentId, claimId, delegationId, model, judgement });
  if (judgement.result !== "PASS") return documentAfterAudit;
  const rootAfterAudit = await resolveProject(project);
  const judged = auditTarget(documentAfterAudit).entry;
  const certification = await certifyPass({ root: rootAfterAudit, id, agentId, claimId, document: documentAfterAudit,
    executionRunId: judgement.commands[0]?.execution_run_id ?? null, runner, runnerOptions });
  return annotatePass({ project, id, recordedAt: judged?.audit?.recorded_at, annotation: { certification } });
}

/**
 * Anota sobre la entrega que juzgó el PASS lo que pasó después: la
 * certificación (es la evidencia de por qué la unit quedó certificada o de qué
 * le falta) y, en un bloque, su commit. Sólo si el PASS sigue siendo ése.
 */
export async function annotatePass({ project, id, recordedAt, annotation }) {
  return mutateRun(project, id, async ({ document: current }) => {
    const target = auditTarget(current).entry;
    if (target?.audit && target.audit.recorded_at === recordedAt) Object.assign(target.audit, annotation);
    return current;
  });
}

/**
 * El veredicto sobre la entrega que el run espera auditar, sin escribir nada:
 * alcance, checks del auditor, aceptación ejecutada, clase y recuperación.
 *
 * Se calcula fuera del lock porque la aceptación puede tardar minutos, y por
 * eso lleva la identidad de la entrega (`audited`): `recordJudgement` sólo la
 * escribe si sigue siendo la activa.
 */
export async function judgeDelivery({ root, id, item, document, agentId, claimId, checkResults, runCommand, proposal, approval, runner, runnerOptions }) {
  assertState(document, "AUDITING", "auditRound");
  const target = auditTarget(document);
  if (!target.entry) throw new Error(`CODE-RUN-ROUND-MISSING: ${id} no tiene ronda que auditar`);
  // Se captura antes de ejecutar nada: es la entrega sobre la que va a valer el
  // veredicto, y dentro del lock se comprueba que sigue siendo la activa.
  const audited = roundIdentity(document, target);
  const { unit } = document;
  const scope = target.entry.scope_used ?? unit.scope;
  const delivery = target.kind === "debug" ? target.entry : target.entry.developer;
  // Lo que es de la entrega: lo registrado o, si se registró antes de 8.0.1 sin
  // atribuir lo ajeno, lo que decide ahora la regla con quien escribía entonces (#84).
  const measured = await deliveryScope(root, document, delivery, { writePaths: scope.write_paths });
  const changes = { base: measured.base, paths: measured.paths };
  // Defensa en profundidad: el alcance se vuelve a medir contra esa entrega, no
  // contra lo que declare el auditor.
  const verification = verifyDiffScope(changes.paths, scope);

  let checks = [];
  let failures = [];
  let commands = [];
  let declaredClass = null;
  if (!verification.ok) {
    // El diff ya incumple el contrato: el veredicto no depende de la suite.
    failures = scopeFailures(verification, changes, scope);
  } else {
    assertCheckCoverage(unit.acceptance.checks, checkResults);
    checks = normalizeCheckResults(checkResults);
    // Antes de gastar la suite: una clasificación que no se sostiene no debe
    // costar una ejecución.
    declaredClass = declaredFailureClass(checkResults);
    commands = [await runAcceptanceCommand({ root, workItemId: id, unit, runCommand, proposal, approval,
      claimId, owner: agentId, runner, runnerOptions })];
    failures = checks.filter((entry) => entry.status === "FAIL").map(({ status, ...rest }) => rest);
    if (commands[0].exit_code !== 0 && !failures.length) failures.push(commandFailure(commands[0], unit));
  }
  const contradicted = contradictedDeclarations(target.entry, unit, commands[0]);
  const followUps = await registeredFollowUps(root, id);
  const passed = verification.ok && !failures.length && commands[0]?.exit_code === 0;
  // Un ENOENT de un fichero del repo hermano no se distingue por su texto de un
  // fallo del candidato, pero el arnés sí sabe si la superficie declarada de la
  // unit está montada en el runner. Sin ese mount la evidencia no juzga el
  // candidato: es infraestructura, medida aquí y no leída del stderr.
  // Y lo mismo con una dependencia enlazada fuera del proyecto que el runner no ve (#76).
  const mountDeficits = passed ? [] : await runnerVisibilityDiagnostics(root, [item]);
  // Lo mismo con el runner: un executable que la imagen no trae o una escritura
  // en el workspace de sólo lectura fallan igual con cualquier código (#44, #45).
  const runnerDeficits = passed ? [] : runnerDiagnostics(commands[0], { writeSet: item.write_set });
  if (runnerDeficits.length) {
    const remedy = runnerDeficits.map((entry) => entry.command ? `${entry.detail}: ${entry.command}` : entry.detail).join("; ");
    failures = failures.map((failure) => failure.check === `comando de aceptación ${unit.acceptance.test_command}`
      ? { ...failure, recommendation: `no es un defecto del candidato: ${remedy}. Si la prueba necesita el host y no puede pasar en el runner, `
        + "el planner declara en el contrato de la unit code_unit.acceptance.runner: host con host_reason "
        + "(su recibo queda no aislado)" } : failure);
  }
  const blocked = !passed && (mountDeficits.length > 0 || runnerDeficits.length > 0 || isInfrastructureOrBindingFailure(failures, commands));
  const result = passed ? "PASS" : (blocked ? "BLOCKED" : "FAIL");
  // Las auditorías anteriores de esta misma unit, rondas del implementador y
  // vueltas del debugger: la repetición se mide contra ellas. Una ronda devuelta
  // no juzgó el candidato y no cuenta (#84).
  const previousAudits = priorAudits(document, target.entry);
  const classification = classifyAudit({ result, blocked, failures, commands, verification,
    pendingScopeFailure: !verification.ok, previousAudits, declared: declaredClass, mountDeficits, runnerDeficits });
  // Tras una vuelta del debugger no se reabren rondas del developer: el
  // presupuesto que importa ya se gastó o se saltó al escalar.
  const baseRecovery = recoveryFor(classification, { round: target.kind === "debug" ? document.max_rounds : document.round,
    maxRounds: document.max_rounds, scopeOk: verification.ok });
  const remedies = runnerDeficits.map((entry) => entry.command).filter(Boolean);
  const recovery = baseRecovery && remedies.length ? { ...baseRecovery, commands: [...new Set(remedies)] } : baseRecovery;

  // Una deuda con unit responsable no es un defecto de este candidato, y sin
  // embargo reprobar por ella consume una ronda y acerca la escalación sin que
  // nadie pueda arreglarlo desde aquí: el trabajo es de otra unit. Cuando el
  // auditor ya encauzó deuda y además reprueba, tiene que decir qué defecto de
  // ESTE candidato sostiene el FAIL, con la misma regla que audit:create aplica
  // al certificar. No se escribe nada: se registra el finding y se repite.
  if (result === "FAIL" && followUps.length && !(await openDirectCandidate(root, id))) {
    const encauzada = followUps.map((entry) => entry.finding_id + " -> " + entry.target_work_item_id).join(", ");
    throw new Error("CODE-AUDIT-FAIL-REQUIRES-DIRECT-CANDIDATE: esta unit ya tiene deuda encauzada en "
      + encauzada + ". Una deuda con unit responsable no reprueba este candidato. Si además hay un defecto "
      + "del candidato, regístralo con nilo finding:add --classification DIRECT-CANDIDATE y repite la "
      + "auditoría; si no lo hay, el criterio va en PASS y la deuda se queda donde está.");
  }
  return { audited, result, blocked, checks, failures, commands, verification, contradicted, followUps, classification, recovery,
    mountDeficits, runnerDeficits, attribution: measured.decided ? measured : null };
}

/**
 * Una entrega registrada antes de 8.0.1 guarda la atribución que la auditoría
 * acaba de decidir, y lo que había medido entonces en `scope_legacy`: la
 * certificación, la huella del PASS, el brief y la herencia leen lo propio de
 * `scope_foreign`, y la ronda no vuelve a cargar con lo de la hermana.
 */
function recordAttribution(entry, delivery, { attribution, verification, failures }, by = "code:run:audit") {
  delivery.scope_legacy = { scope_paths: delivery.scope_paths ?? null, scope_verification: delivery.scope_verification ?? null,
    pending_scope_failure: entry.pending_scope_failure ?? null };
  delivery.scope_paths = attribution.paths;
  delivery.scope_foreign = attribution.foreign;
  delivery.scope_verification = verification;
  delivery.scope_attribution = { decided_at: new Date().toISOString(), writers_at: attribution.at, by, nilo_version: VERSION };
  if (verification.ok) delete entry.pending_scope_failure;
  else if (entry.pending_scope_failure) entry.pending_scope_failure = { reason: "scope", failures };
}

/**
 * Escribe el veredicto de `judgeDelivery` sobre la entrega que juzgó, con la
 * transición que decide su clase, y lo lleva al historial y a la unit.
 */
export async function recordJudgement({ project, id, agentId, claimId, delegationId, model, judgement, block = null }) {
  const { audited, result, blocked, checks, failures, commands, verification, contradicted, followUps, classification, recovery,
    mountDeficits, runnerDeficits } = judgement;
  // En un bloque que no pasó entero, un PASS espera a sus hermanas sin moverse de
  // AUDITING: la siguiente auditoría del bloque lo vuelve a juzgar (#84).
  const held = Boolean(block?.hold) && result === "PASS";
  const documentAfterAudit = await mutateRun(project, id, async ({ root, paths, document: current, log }) => {
    assertState(current, "AUDITING", "auditRound");
    const now = auditTarget(current);
    // El veredicto pertenece a la entrega sobre la que se calculó. Si el run
    // avanzó mientras corría el comando, se aborta antes de tocar el documento:
    // ni auditoría parcial ni transición de estado. El auditor vuelve a leer y
    // audita la entrega que ahora está activa.
    const active = now.entry ? roundIdentity(current, now) : null;
    if (!active || canonicalJson(active) !== canonicalJson(audited)) {
      throw new Error(`CODE-RUN-ROUND-MOVED: la auditoría se calculó sobre ${describeIdentity(audited)} `
        + `y la entrega activa ahora es ${describeIdentity(active)}; no se escribió nada`);
    }
    const { item } = await getWorkItem(root, current.unit_id);
    const actor = await requireRoundActor(paths, { unitId: current.unit_id, agentId, role: "auditor", claimId, delegationId,
      assignedRole: item.assigned_role, claimRole: "auditor" });
    const entry = now.entry;
    if (judgement.attribution) recordAttribution(entry, now.kind === "debug" ? entry : entry.developer, judgement);
    // Un PASS retenido que se vuelve a juzgar no se pierde: queda junto a la entrega.
    if (entry.audit?.block?.held) entry.held_audits = [...(entry.held_audits ?? []), entry.audit];
    entry.audit = {
      agent_id: agentId,
      claim_id: actor.claim_id,
      delegation_id: actor.delegation_id,
      model,
      result,
      checks,
      failures,
      commands,
      contradicted_declarations: contradicted,
      registered_follow_ups: followUps,
      scope_verification: verification,
      classification,
      recovery,
      ...(mountDeficits.length ? { mount_scope_deficits: mountDeficits } : {}),
      ...(runnerDeficits.length ? { runner_diagnostics: runnerDeficits } : {}),
      // Lo que este PASS juzgó: sin esta huella, una firma posterior no puede
      // saber si el candidato sigue siendo el aprobado (`pendingCertification`).
      // Sólo lo propio: que otro siga escribiendo lo suyo no cambia este candidato (#84).
      ...(result === "PASS" ? { candidate: { files: await contentFingerprint(root,
        ownChangedPaths(now.kind === "debug" ? entry : entry.developer)) } } : {}),
      // La auditoría del bloque que la juzgó, su veredicto y sus culpables.
      ...(block ? { block: { ref: block.ref, verdict: block.verdict, culprits: block.culprits, ...(held ? { held: true } : {}) } } : {}),
      recorded_at: new Date().toISOString(),
    };
    if (held) {
      current.updated_at = entry.audit.recorded_at;
      log({ event: "block-hold", agent: "auditor", agentId, model, result });
      return current;
    }
    if (result === "PASS") {
      applyTransition(current, "audit-pass", { actor: agentId, reason: "aceptación verificada" });
    } else {
      const previousRound = current.round;
      // La clase decide la transición. `audit-fail` sigue siendo el evento del
      // reintento y del agotamiento del presupuesto; `audit-escalate` es el de una
      // clase que no se arregla con otra ronda del developer aunque quede presupuesto.
      const event = blocked ? "audit-block"
        : recovery.action === "retry" || current.round >= current.max_rounds ? "audit-fail" : "audit-escalate";
      const to = applyTransition(current, event, {
        actor: agentId,
        reason: blocked ? "infraestructura o binding: bloqueo sin reintento"
          : `${failures.length} fallo(s) de aceptación; ${classification.class} → ${recovery.route}`,
      });
      if (to === "DEVELOPING") {
        current.round = previousRound + 1;
        // Ronda nueva, foto nueva: lo que el implementador dejó sin commitear
        // en la ronda anterior ya es estado de partida de la siguiente.
        current.baseline = dirtyBaseline(root);
        await freezeReadPriority(root, current, current.unit);
      }
      if (to === "ESCALATED") current.escalation = { ...buildEscalation(current), recovery };
    }
    log({ event: "audit-round", agent: "auditor", agentId, model, result });
    return current;
  });
  if (held) return documentAfterAudit;
  const rootAfterAudit = await resolveProject(project);
  await recordCodeRunHistory(rootAfterAudit, documentAfterAudit, "auditor", result, agentId,
    [`code-run ${documentAfterAudit.run_id}: auditoría de ronda ${documentAfterAudit.round} = ${result}${classification ? ` (${classification.class}, ${classification.origin})` : ""}`]);
  // El veredicto del auditor lo escribe `history` con su propia regla genérica;
  // en una unit con run abierto manda el run, que es quien conoce el presupuesto.
  await synchronizeUnitToRun(rootAfterAudit, documentAfterAudit);
  return documentAfterAudit;
}

export async function openDebuggingTask({ project = ".", id } = {}) {
  const document = await mutateRun(project, id, async ({ root, document: current, log }) => {
    assertState(current, "ESCALATED", "openDebuggingTask");
    // Una escalación cuyo bloqueo no es técnico no se le abre al debugger: exige
    // antes la decisión que su clase declara. Los runs anteriores a 5.5.0 no
    // llevan política y siguen el camino de siempre.
    const recovery = current.escalation?.recovery;
    const policy = decisionPolicy(recovery);
    if (policy) {
      const { item } = await getWorkItem(root, current.unit_id);
      if (!decisionRecorded(item, current.escalation.created_at)) {
        throw new Error(`CODE-RUN-DECISION-REQUIRED: ${current.unit_id} escaló por ${recovery.class} (${policy.route}); `
          + `${recovery.reason}. Antes de abrir la depuración, el ${policy.role} delegado registra su decisión: `
          + `nilo decision:record --id ${current.unit_id} --role ${policy.role} --agent-id ID --delegation-id UUID --decision TEXT`);
      }
    }
    applyTransition(current, "open-debug", { actor: "harness", reason: "presupuesto de rondas agotado" });
    current.baseline = dirtyBaseline(root);
    log({ event: "open-debug", agent: "debugger", result: "ESCALATED" });
    return { ...current, dossier: current.escalation };
  });
  // Abrir la depuración no puede dejar la unit donde el debugger no la puede
  // reclamar: es el paso que la entrega a ese rol.
  await synchronizeUnitToRun(await resolveProject(project), document);
  return document;
}

function assertDiagnosis(diagnosis) {
  if (!diagnosis || typeof diagnosis !== "object" || Array.isArray(diagnosis)) {
    throw new Error("CODE-DEBUG-DIAGNOSIS-INCOMPLETE: falta el diagnóstico");
  }
  const value = {};
  for (const field of ["cause", "minimal_reproduction", "proposed_change"]) {
    if (!usefulText(diagnosis[field], 12)) throw new Error(`CODE-DEBUG-DIAGNOSIS-INCOMPLETE: falta ${field}`);
    value[field] = redactSecrets(diagnosis[field].trim());
  }
  return value;
}

function assertScopeAuthorization(authorization) {
  if (authorization === undefined || authorization === null) return null;
  if (typeof authorization !== "object" || Array.isArray(authorization)) {
    throw new Error("CODE-DEBUG-SCOPE-AUTHORIZATION-INVALID: debe ser un objeto");
  }
  if (!usefulText(authorization.authorized_by, 1)) throw new Error("CODE-DEBUG-SCOPE-AUTHORIZATION-INVALID: falta authorized_by");
  if (!usefulText(authorization.reason, 12)) throw new Error("CODE-DEBUG-SCOPE-AUTHORIZATION-INVALID: falta reason");
  if (!Array.isArray(authorization.paths) || !authorization.paths.length) {
    throw new Error("CODE-DEBUG-SCOPE-AUTHORIZATION-INVALID: falta paths");
  }
  return {
    authorized_by: authorization.authorized_by.trim(),
    reason: authorization.reason.trim(),
    paths: authorization.paths.map((path) => safeRelativePath(path, "scope_authorization.paths")),
    granted_at: new Date().toISOString(),
  };
}

/**
 * ¿Cerrar la depuración con COMPLETED deja la unit sin audit receipt posible?
 *
 * `close` exige el recibo a toda unit que `requiresCertification`, y fuera del
 * carril INFRASTRUCTURE nadie puede firmarlo después de un `debug-complete`.
 * Es el predicado con el que `recordDebuggerRound` rechaza ese cierre desde
 * 5.11.0 y con el que `reopenCodeRun` reabre los que ya estaban persistidos.
 */
export function completionLeavesNoCertification(item, recoveryClass) {
  return requiresCertification(item) && recoveryClass !== "INFRASTRUCTURE";
}

/**
 * Run ya cerrado sin ruta a la certificación: el estado que 5.11.0 impide
 * crear, pero que los runs persistidos antes conservan (#41). Sólo lo es un
 * COMPLETED por `debug-complete` que cumple el predicado, con la unit en manos
 * del orquestador y sin recibo PASS posterior a la apertura del run.
 *
 * @returns {Promise<{ok: true} | {ok: false, detail: string}>}
 */
export async function uncertifiableCompletion(root, run, item) {
  const terminal = run?.transitions?.at(-1);
  const recoveryClass = run?.escalation?.recovery?.class ?? null;
  if (run?.state !== "COMPLETED") return { ok: false, detail: `el run de ${item.id} está en ${run?.state ?? "ningún estado"}, no en COMPLETED` };
  if (terminal?.event !== "debug-complete") {
    return { ok: false, detail: `el run de ${item.id} terminó por ${terminal?.event ?? "un evento sin registrar"}, no por debug-complete` };
  }
  if (!completionLeavesNoCertification(item, recoveryClass)) {
    return { ok: false, detail: recoveryClass === "INFRASTRUCTURE"
      ? `${item.id} cerró por el carril INFRASTRUCTURE, que sí admite certificación`
      : `${item.id} no exige audit receipt para cerrar` };
  }
  if (item.status !== "AWAITING_ORCHESTRATOR") return { ok: false, detail: `${item.id} está en ${item.status}, no en AWAITING_ORCHESTRATOR` };
  const receipt = await passReceiptFor(root, item.id, { run_id: null, recorded_at: run.created_at });
  if (receipt) return { ok: false, detail: `${item.id} ya tiene un audit receipt PASS (${receipt})` };
  return { ok: true };
}

/**
 * Reabre hacia DEBUGGING un run que `uncertifiableCompletion` demuestra sin
 * ruta a DONE. No toca rondas ni diagnóstico: añade la transición con su
 * motivo, actor, versión e issue, y deja la unit donde el debugger la reclama.
 * La autoridad es el claim del orchestrator: es el rol que tiene la unit en
 * AWAITING_ORCHESTRATOR, y no se delega.
 */
export async function reopenCodeRun({ project = ".", id, agentId, claimId, reason, round, evidence } = {}) {
  // Una causa del arnés, o una ronda nombrada, es la devolución de esa ronda (#84), no la reapertura de #41.
  if (HARNESS_FAULTS.includes(reason) || (round !== undefined && round !== null)) {
    return returnRound({ project, id, agentId, reason, round, evidence });
  }
  if (!usefulText(agentId, 1) || !usefulText(claimId, 1)) {
    throw new Error("CODE-RUN-REOPEN-CLAIM-INVALID: faltan --agent-id o --claim-id del orchestrator");
  }
  if (!usefulText(reason, 12)) {
    throw new Error("CODE-RUN-REOPEN-REASON-REQUIRED: --reason necesita al menos 12 caracteres que expliquen por qué se reabre");
  }
  const document = await mutateRun(project, id, async ({ root, paths, document, log }) => {
    const claim = await readJson(unitFile(paths.claims, document.unit_id)).catch(() => null);
    if (!claim || !(Date.parse(claim.expires_at) > Date.now()) || claim.work_item_id !== document.unit_id
      || claim.claim_id !== claimId || claim.owner !== agentId || claim.role !== "orchestrator") {
      throw new Error(`CODE-RUN-REOPEN-CLAIM-INVALID: code:run:reopen exige el claim vivo de orchestrator de ${agentId} sobre ${document.unit_id}`);
    }
    const { item } = await getWorkItem(root, document.unit_id);
    const verdict = await uncertifiableCompletion(root, document, item);
    if (!verdict.ok) throw new Error(`CODE-RUN-REOPEN-NOT-APPLICABLE: ${verdict.detail}; no se escribió nada`);
    const at = new Date().toISOString();
    document.transitions.push({ from: "COMPLETED", to: "DEBUGGING", event: REOPEN_EVENT, actor: agentId,
      reason: reason.trim(), nilo_version: VERSION, issue: "#41", at });
    document.state = "DEBUGGING";
    document.updated_at = at;
    // Foto nueva, como al abrir la depuración: el diff que se reaudite es el de esta vuelta.
    document.baseline = dirtyBaseline(root);
    log({ event: REOPEN_EVENT, agent: "orchestrator", agentId, result: "DEBUGGING" });
    return document;
  });
  await synchronizeUnitToRun(await resolveProject(project), document);
  return document;
}

/**
 * Causas de un FAIL atribuible al arnés que `code:run:reopen --round` sabe
 * comprobar. Sólo entra una causa que el arnés puede volver a medir: devolver
 * una ronda por la palabra de alguien debilitaría el presupuesto que acota los
 * intentos del developer.
 *
 *   - `HARNESS-SCOPE-FALSE-POSITIVE`: la ronda reprobó sólo por alcance, y la
 *     regla de atribución (`deliveryScope`) la deja dentro. Es la ronda que 8.0.0
 *     gastó cargándole a una unit lo que su hermana escribía en curso (#84).
 */
export const HARNESS_FAULTS = Object.freeze(["HARNESS-SCOPE-FALSE-POSITIVE"]);

/** Evento de la devolución de una ronda: fuera de LEGAL_TRANSITIONS, como `reopen-uncertifiable`. */
const RETURN_ROUND_EVENT = "return-round";

/** Estados en que el developer todavía tiene el ciclo y una ronda devuelta le sirve. */
const RETURNABLE_STATES = new Set(["DEVELOPING", "AUDITING", "ESCALATED"]);

/** Las auditorías anteriores a `entry` que cuentan: una ronda devuelta no juzgó el candidato. */
function priorAudits(document, entry) {
  return [
    ...document.rounds.map((round) => ({ label: `round-${round.round}`, audit: round.audit, entry: round, voided: round.voided })),
    ...document.debug_rounds.map((round) => ({ label: `debug-${round.index}`, audit: round.audit, entry: round })),
  ].filter((previous) => previous.audit && previous.entry !== entry && !previous.voided);
}

/**
 * ¿Gastó la ronda un falso positivo de alcance? Lo es si su FAIL fue sólo de
 * alcance —ningún check reprobado ni la aceptación en rojo— y la medida de la
 * regla la deja dentro: la registrada si la entrega la guarda, o la que se decide
 * con quien escribía al registrarla si es anterior a 8.0.1.
 */
async function scopeFalsePositive(root, document, entry) {
  const audit = entry.audit;
  if (audit?.result !== "FAIL") return { ok: false, detail: `la ronda ${entry.round} no terminó en FAIL (${audit?.result ?? "sin auditar"})` };
  const reproved = [...(audit.checks ?? []).filter((check) => check.status !== "PASS").map((check) => check.check),
    ...(audit.commands ?? []).filter((command) => command.exit_code !== 0).map((command) => `${command.command}: exit ${command.exit_code}`)];
  if (audit.scope_verification?.ok !== false || reproved.length) {
    return { ok: false, detail: `la ronda ${entry.round} no la gastó sólo el alcance: `
      + (reproved.length ? `reprobó la aceptación (${reproved.join("; ")})` : "su FAIL no es de alcance") };
  }
  const scope = entry.scope_used ?? document.unit.scope;
  const measured = await deliveryScope(root, document, entry.developer, { writePaths: scope.write_paths });
  const verification = verifyDiffScope(measured.paths, scope);
  if (!verification.ok) {
    return { ok: false, detail: `la regla de atribución sostiene el FAIL de alcance de la ronda ${entry.round}: `
      + verification.violations.map((violation) => violation.path ?? `${violation.kind} (${violation.observed})`).join(", ") };
  }
  return { ok: true, measured, remeasured: { paths: measured.paths, foreign: measured.foreign, verification,
    attribution: measured.decided ? { decided_at: new Date().toISOString(), writers_at: measured.at } : "registrada" } };
}

/**
 * Las rondas que `code:run:reopen --round` devolvería ahora, con lo que la regla
 * atribuye a otro: `next` las propone antes del siguiente paso del ciclo.
 */
export async function harnessFaultRounds(root, run) {
  if (!RETURNABLE_STATES.has(run?.state)) return [];
  const returnable = [];
  for (const entry of run.rounds ?? []) {
    if (entry.audit?.result !== "FAIL" || entry.voided) continue;
    const verdict = await scopeFalsePositive(root, run, entry);
    if (verdict.ok) returnable.push({ round: entry.round, reason: "HARNESS-SCOPE-FALSE-POSITIVE", foreign: verdict.remeasured.foreign });
  }
  return returnable;
}

/**
 * ¿Vuelve el ciclo al developer al devolver la ronda? Si la escalación la causó
 * la ronda devuelta, sí: sin ella el developer conserva presupuesto. Si la causó
 * otra, se vuelve a decidir su recuperación con el presupuesto devuelto y sin la
 * ronda devuelta en la historia: reintenta sólo si esa auditoría habría
 * reintentado. Con vueltas del debugger, el ciclo ya no es del developer.
 */
function returnReopensDevelopment(document, returned) {
  if (document.debug_rounds.length) return { reopen: false };
  const escalating = [...document.rounds].reverse().find((round) => round.audit);
  if (!escalating || escalating === returned) return { reopen: true };
  const audit = escalating.audit;
  const classification = classifyAudit({ result: audit.result, blocked: audit.result === "BLOCKED", failures: audit.failures ?? [],
    commands: audit.commands ?? [], verification: audit.scope_verification, pendingScopeFailure: audit.scope_verification?.ok === false,
    previousAudits: priorAudits(document, escalating).filter((previous) => previous.entry.round < escalating.round),
    declared: audit.classification?.declared ?? null, mountDeficits: audit.mount_scope_deficits ?? [], runnerDeficits: audit.runner_diagnostics ?? [] });
  const recovery = recoveryFor(classification, { round: document.round, maxRounds: document.max_rounds,
    scopeOk: audit.scope_verification?.ok !== false });
  return { reopen: recovery?.action === "retry", reclassified: { round: escalating.round, class: classification?.class ?? null,
    recovery: recovery?.route ?? null } };
}

/**
 * Devuelve una ronda que gastó un FAIL atribuible al arnés (#84): la ronda queda
 * anulada (`voided`) con su número, el presupuesto (`max_rounds`) la recupera y,
 * si el run escaló por ella, el developer recibe una ronda nueva. No marca la
 * unit superseded ni abre otro run.
 *
 * La autoridad es la comprobación del arnés, no un claim: en DEVELOPING la unit
 * es del developer y nadie más puede reclamarla. Queda registrado quién la pidió,
 * la auditoría que gastó la ronda, la medida que lo prueba y la evidencia del
 * auditor si se adjunta.
 */
async function returnRound({ project, id, agentId, reason, round, evidence }) {
  if (!usefulText(agentId, 1)) throw new Error("CODE-RUN-REOPEN-AGENT-REQUIRED: --agent-id de quien pide devolver la ronda");
  if (!HARNESS_FAULTS.includes(reason)) {
    throw new Error(`CODE-RUN-REOPEN-CAUSE-UNKNOWN: ${reason ?? "(sin causa)"} no es una causa del arnés que Nilo sepa comprobar; causas: ${HARNESS_FAULTS.join(", ")}`);
  }
  if (!Number.isInteger(round) || round < 1) {
    throw new Error(`CODE-RUN-REOPEN-ROUND-REQUIRED: --round N con la ronda del developer que gastó ${reason}`);
  }
  const root = await resolveProject(project);
  const attached = evidence ? safeRelativePath(evidence, "evidence") : null;
  const evidenceEntry = attached ? { path: attached, sha256: sha256(await readFile(underRoot(root, attached))) } : null;
  const document = await mutateRun(project, id, async ({ root: current, document: run, log }) => {
    const notApplicable = (detail) => new Error(`CODE-RUN-REOPEN-NOT-APPLICABLE: ${detail}; no se escribió nada`);
    if (!RETURNABLE_STATES.has(run.state)) {
      throw notApplicable(`el run de ${run.unit_id} está en ${run.state}: una ronda se devuelve mientras el ciclo es del developer `
        + `(${[...RETURNABLE_STATES].join(", ")})`);
    }
    const entry = run.rounds.find((candidateRound) => candidateRound.round === round);
    if (!entry) throw notApplicable(`${run.unit_id} no tiene ronda ${round} del developer`);
    if (entry.voided) throw notApplicable(`la ronda ${round} ya se devolvió (${entry.voided.at})`);
    const verdict = await scopeFalsePositive(current, run, entry);
    if (!verdict.ok) throw notApplicable(verdict.detail);
    const at = new Date().toISOString();
    const from = run.state;
    // La atribución decidida queda en la entrega, como al auditarla: lo de la hermana no vuelve a heredarse.
    if (verdict.measured.decided) {
      recordAttribution(entry, entry.developer, { attribution: verdict.measured, verification: verdict.remeasured.verification, failures: [] },
        "code:run:reopen");
    }
    entry.voided = { reason, at, agent_id: agentId };
    const budget = { from: run.max_rounds, to: run.max_rounds + 1 };
    run.max_rounds = budget.to;
    const record = { round, reason, agent_id: agentId, at, nilo_version: VERSION,
      audit: { agent_id: entry.audit.agent_id, recorded_at: entry.audit.recorded_at, failures: (entry.audit.failures ?? []).map((failure) => failure.check) },
      remeasured: verdict.remeasured, evidence: evidenceEntry, budget };
    let to = from;
    if (from === "ESCALATED") {
      const decision = returnReopensDevelopment(run, entry);
      if (decision.reclassified) record.reclassified = decision.reclassified;
      if (decision.reopen) {
        to = "DEVELOPING";
        record.escalation = run.escalation;
        run.escalation = null;
        run.round += 1;
        // Ronda nueva, foto nueva, como al reintentar tras un FAIL.
        run.baseline = dirtyBaseline(current);
        await freezeReadPriority(current, run, run.unit);
      }
    }
    record.state = { from, to };
    run.round_returns = [...(run.round_returns ?? []), record];
    run.transitions.push({ from, to, event: RETURN_ROUND_EVENT, actor: agentId, reason: `${reason}: ronda ${round} devuelta`, nilo_version: VERSION, at });
    run.state = to;
    run.updated_at = at;
    log({ event: RETURN_ROUND_EVENT, agent: "harness", agentId, result: to });
    return run;
  });
  await synchronizeUnitToRun(root, document);
  return document;
}

/**
 * Cierra el run abierto de una unit cuyo contrato se acaba de enmendar (#70).
 *
 * Sus rondas se auditaron contra `run.unit`, y las siguientes lo seguirían
 * haciendo: el run no puede continuar con un contrato que ya no es el de la
 * unit. Termina en FAILED con el evento de la enmienda, y `code:run:start`
 * abre el ciclo nuevo, que congela el contrato enmendado y hereda la base de
 * éste (#65). `runId` es el run que vio quien enmienda: si otro lo cambió
 * entretanto, no se cierra uno que no se evaluó.
 */
export async function endRunForAmendment({ project = ".", id, runId, actor, reason, contractSha256 } = {}) {
  const document = await mutateRun(project, id, async ({ document, log }) => {
    if (document.run_id !== runId) throw new Error(`CODE-RUN-CHANGED: el run de ${id} ya no es ${runId}`);
    if (TERMINAL_STATES.includes(document.state)) throw new Error(`CODE-RUN-STATE-INVALID: el run de ${id} ya terminó en ${document.state}`);
    const at = new Date().toISOString();
    document.transitions.push({ from: document.state, to: "FAILED", event: CONTRACT_AMEND_EVENT, actor, reason,
      contract_sha256: contractSha256, nilo_version: VERSION, at });
    document.state = "FAILED";
    document.updated_at = at;
    log({ event: CONTRACT_AMEND_EVENT, agent: "planner", agentId: actor, result: "FAILED" });
    return document;
  });
  await synchronizeUnitToRun(await resolveProject(project), document);
  return document;
}

export async function recordDebuggerRound({ project = ".", id, agentId, claimId, delegationId, model = null, diagnosis, outcome,
  scopeAuthorization, base, head, cliInputPaths: inputPaths = [] } = {}) {
  if (!usefulText(agentId, 1)) throw new Error("CODE-DEBUG-DIAGNOSIS-INCOMPLETE: falta agent_id");
  if (!["AUDITING", "FAILED", "COMPLETED"].includes(outcome)) {
    throw new Error(`CODE-DEBUG-OUTCOME-INVALID: ${outcome} no está en AUDITING|FAILED|COMPLETED`);
  }
  const value = assertDiagnosis(diagnosis);
  const authorization = assertScopeAuthorization(scopeAuthorization);
  const document = await mutateRun(project, id, async ({ root, paths, document, log }) => {
    assertState(document, "DEBUGGING", "recordDebuggerRound");
    const { item } = await getWorkItem(root, document.unit_id);
    const actor = await requireRoundActor(paths, { unitId: document.unit_id, agentId, role: "debugger", claimId, delegationId,
      assignedRole: item.assigned_role, claimRole: "debugger" });
    // `COMPLETED` deja la unit en AWAITING_ORCHESTRATOR, y `close` le exige un
    // recibo que sólo se firma tras un PASS o tras el carril INFRASTRUCTURE. Fuera
    // de ese carril el run quedaría cerrado sin forma de certificarse: se rechaza
    // antes de escribir la vuelta y se señala la salida que sí la tiene.
    const recoveryClass = document.escalation?.recovery?.class ?? null;
    // En un bloque que se audita entero, la vuelta del debugger vuelve a la auditoría del bloque (#84).
    const block = outcome === "COMPLETED" ? await blockOf(root, document.unit_id) : null;
    if (block?.audit === "block") {
      throw new Error(`CODE-DEBUG-BLOCK-AUDIT: ${document.unit_id} es del bloque ${block.ref}, que se audita, certifica y commitea entero: `
        + "cerrar con COMPLETED la sacaría del bloque. Usa --outcome AUDITING para que la juzgue la auditoría del bloque, o FAILED si no hay corrección");
    }
    if (outcome === "COMPLETED" && completionLeavesNoCertification(item, recoveryClass)) {
      throw new Error(`CODE-DEBUG-COMPLETED-UNCERTIFIABLE: ${document.unit_id} escaló por ${recoveryClass ?? "una clase sin registrar"}; `
        + "cerrar con COMPLETED la dejaría sin ruta al audit receipt que close exige. Usa --outcome AUDITING para reabrir la "
        + "auditoría sobre el diff corregido, o FAILED si no hay corrección. Si la causa es del entorno (un mount externo que "
        + "falta), configúralo antes con nilo quality:runner:configure --image REFERENCIA --extra-mount RUTA:read-write --apply "
        + "y reaudita con AUDITING");
    }
    const entry = {
      index: document.debug_rounds.length + 1,
      agent_id: agentId,
      claim_id: actor.claim_id,
      delegation_id: actor.delegation_id,
      model,
      diagnosis: value,
      outcome,
      scope_authorization: authorization,
      diff: null,
      scope_verification: null,
      scope_used: null,
      audit: null,
      recorded_at: new Date().toISOString(),
    };
    if (outcome === "AUDITING") {
      const diff = collectDiff(root, base, head, inputPaths, document.baseline, roundOpeningHead(document));
      // La autorización amplía el write-set sólo para esta comprobación; queda
      // en el run porque es la única prueba de que alguien la concedió.
      const scope = authorization
        ? { ...document.unit.scope, write_paths: [...document.unit.scope.write_paths, ...authorization.paths] }
        : document.unit.scope;
      const changes = candidateScopePaths(root, document, diff, await foreignWork(root, document.unit_id), { writePaths: scope.write_paths });
      const verification = verifyDiffScope(changes.paths, scope);
      if (!verification.ok) {
        const violation = verification.violations.find((entry_) => entry_.path) ?? verification.violations[0];
        throw new Error(`CODE-DEBUG-SCOPE-AUTHORIZATION-REQUIRED: ${violation.path ?? violation.observed}`);
      }
      entry.diff = diff;
      entry.scope_base = changes.base;
      entry.scope_paths = changes.paths;
      entry.scope_foreign = changes.foreign;
      entry.scope_verification = verification;
      entry.scope_used = scope;
    }
    document.debug_rounds.push(entry);
    if (authorization && document.escalation) document.escalation.scope_authorization = authorization;
    const event = outcome === "AUDITING" ? "debug-retry" : outcome === "FAILED" ? "debug-fail" : "debug-complete";
    // Una vuelta del debugger no consume presupuesto: `round` no se toca. El
    // presupuesto acota los intentos ciegos de developer/auditor, y el debugger
    // entra precisamente porque ese presupuesto ya se agotó.
    applyTransition(document, event, { actor: agentId, reason: value.cause });
    log({ event: "debugger-round", agent: "debugger", agentId, model, result: outcome });
    return document;
  });
  const root = await resolveProject(project);
  await synchronizeUnitToRun(root, document);
  return document;
}
