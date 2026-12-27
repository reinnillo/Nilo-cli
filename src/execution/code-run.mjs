import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { usageError } from "#core/error-class";
import { canonicalJson, readJson, sha256, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths, resolveProject, safeRelativePath } from "#core/paths";
import { noteForImprove } from "#core/improve-ledger";
import { scmFor } from "#core/scm";
import { p, t } from "#core/texts";
import { parseCommand, runUnitLocalOperation } from "#execution/execution";
import { deliveredPathsOf, inheritedCandidate } from "#quality/candidate-plan";
import { candidateBase, candidateUntrackedBase } from "#work/candidate-base";
import { explainExtensions, reservationCovers, openingBase, reservedChanges, unitReservation, reservedWithoutBefore, reserveDeclared } from "#work/reservations";
import { runtimeTiming } from "#runtime/telemetry";
import { recordStage } from "#runtime/timing-ledger";
import { pathMatchesPattern, validateCodeUnit, verifyDiffScope } from "#execution/code-unit";
import { deliveryWeight } from "#execution/file-weight";
import { grewHeavy, readStructureSettings } from "#quality/structure";
import { listArchitectureContracts, protectedPathsFor } from "#quality/architecture";
import { getWorkItem, updateWorkItem } from "#work/work-items";
import { readInitiativeTree } from "#work/unit-placement";
import { releaseBlockClaim, releaseClaim, resumeClaim } from "#work/claims";
import { outputPlace, saveCommandOutput } from "#work/command-outputs";
import { isClaimLive } from "#work/claim-liveness";
import { phaseGate, phaseNotOpenError } from "#work/work-plan";
import { contentFingerprint, finishBlockers, recordRunHistory, recordVerifiedRoundHistory } from "#work/history";
import { readHistory } from "#work/history-store";
import { auditedByAgent } from "#work/unit-states";
import { fieldLines, interfaceMark } from "#work/interface-shape";
import { changedInterfaces, deliveryStamps, interfaceStamps, interfacesOfUnit } from "#work/interface-state";
import { ORCHESTRATOR_ACTOR } from "#work/planning-authority";
import { unitFile, unitKey } from "#work/unit-ref";
import { listFindings, openDirectFindings, resolveVerifiedFinding } from "#governance/findings";
import { DEBUG_ORIGINS, auditTarget, debugOpening, debugOutcomes, unitStatusForRunState } from "#execution/code-run-status";
import { VERSION } from "#core/version";
import { classifyAcceptance, classifyAudit, declaredFailureClass, decisionPolicy, decisionRecorded, recoveryFor } from "#execution/failure-taxonomy";
import { commandCause } from "#execution/command-kind";
import { dependencyDrift } from "#execution/dependency-drift";
import { delegationCovers } from "#agents/delegation-scope";
import { settleCycleDelegations, settleDelegation } from "#agents/delegation-store";
import { CODE_ROLES, isCodeRole } from "#agents/roles";
import { blockOf } from "#work/blocks";
import { SENSITIVE_NAMES } from "#core/untrusted-text";
import { memoryReadPriority } from "#knowledge/memory";
import { normReads } from "#knowledge/memory-norms";
import { acceptanceExitCode, captureVisualEvidence } from "#execution/visual-evidence";
import { CONTRACT_AMEND_EVENT, CONTRACT_WIDEN_EVENT, ESCALATE_PLANNER_EVENT, UNIT_REMOVE_EVENT } from "#execution/run-events";
import { loadRun, runPath, runUnit } from "#execution/code-run-store";
import { DEFAULT_MAX_ROUNDS, MAX_DEBUG_SESSIONS, TERMINAL_STATES, appendLogEvents, applyTransition, debugSessions, logEvent, logPath, mutateRun, persistTimedRun, withRunLock } from "#execution/code-run-transitions";

export { codeRunPath, findCodeRun, readCodeRun } from "#execution/code-run-store";
export { auditTarget } from "#execution/code-run-status";
export { CODE_RUN_STATES, DEFAULT_MAX_ROUNDS, LEGAL_TRANSITIONS, MAX_DEBUG_SESSIONS, debugSessions, nextState, withRunLock } from "#execution/code-run-transitions";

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
const PLANNING_END_EVENTS = new Set([CONTRACT_AMEND_EVENT, UNIT_REMOVE_EVENT]);

/**
 * El alcance contra el que se juzga una entrega: el del contrato vigente del
 * run y, en una vuelta del debugger, lo que su autorización le concedió. Se
 * deriva cada vez, no se copia: ampliar el contrato amplía también lo que se
 * juzga de una entrega anterior.
 */
function deliveryScope(unit, entry) {
  const authorization = entry?.scope_authorization;
  return authorization ? { ...unit.scope, write_paths: [...unit.scope.write_paths, ...authorization.paths] } : unit.scope;
}

/**
 * El alcance con lo que protegen los contratos de arquitectura sumado a sus
 * `forbidden_paths` (A4, 22.8.0): la configuración de la herramienta y su
 * registro no los edita ninguna unit, salvo las de su adopción o migración. Así
 * una unit con un write-set amplio (`web/**`) tampoco los toca.
 */
async function guardedScope(root, unitId, scope) {
  const contracts = await listArchitectureContracts(root);
  if (!contracts.length) return scope;
  const { initiative_id: initiativeId } = await getWorkItem(root, unitId);
  const guarded = protectedPathsFor(contracts, { initiativeId });
  return guarded.length ? { ...scope, forbidden_paths: [...new Set([...scope.forbidden_paths, ...guarded])] } : scope;
}

const MAX_OUTPUT = 65_536;
const MAX_READ_FILES = 500;
const MAX_BRIEF_READ_FILES = 40;
const IGNORED_DIRECTORIES = new Set([".git", "node_modules"]);

/** Recomendaciones que no dicen nada: el auditor no puede cerrar una ronda con esto. */
const EMPTY_RECOMMENDATION = /^\s*(arregla|arreglar|corrige|corregir|revisa|revisar|fix|correct|review|check)\s+(los\s+|las\s+|el\s+|la\s+|the\s+)?(tests?|pruebas?|errore?s?|errors?|c[oó]digo|code)\s*\.?\s*$/i;

/**
 * Claves cuyo valor es el secreto entero. `authorization` NO está aquí: su
 * valor es `<esquema> <credencial>`, y la regla clave-valor tomaría el esquema
 * por valor. Tiene regla propia, más abajo.
 */
const SECRET_KEYS = "api[_-]?key|apikey|token|secret(?:[_-](?:access[_-])?key)?|password|passwd";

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
    .replace(new RegExp(`("(?:[\\w-]*[_-])?(?:${JSON_SECRET_KEYS})"\\s*:\\s*")[^"]*(")`, "gi"), "$1[REDACTADO]$2")
    .replace(DIGEST_AUTHORIZATION_VALUE, "$1$2[REDACTADO]")
    .replace(AUTHORIZATION_VALUE, "$1$2[REDACTADO]")
    // También con prefijo (AM3, 1.8.2): una prueba imprime su entorno como `API_TOKEN=`, y el guion bajo no separa palabras.
    .replace(new RegExp(`(?<![A-Za-z0-9])(${SECRET_KEYS})(\\s*[:=]\\s*)("[^"]*"|'[^']*'|[^\\s,;]+)`, "gi"), "$1$2[REDACTADO]");
}

// Mismo recorte que `spawnCaptured`: la evidencia útil de un fallo está al final.
function clip(text) {
  return typeof text === "string" ? text.slice(-MAX_OUTPUT) : "";
}

function usefulText(value, minimum = 12) {
  return typeof value === "string" && value.trim().length >= minimum;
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

function assertState(document, expected, operation) {
  if (document.state !== expected) {
    throw new Error(t`CODE-RUN-STATE-INVALID: ${operation} exige ${expected}, estado actual ${document.state}`);
  }
}

/** Quien actúa ya no tiene la unit: por qué no se le devolvió o, si está libre, la orden que la toma (DG2, 1.8.2). */
async function missingClaim(root, { unitId, agentId, claimRole, refused, block }) {
  if (refused) return new Error(t`CODE-RUN-ACTOR-CLAIM-INACTIVE: soltaste ${unitId} al parar y no se te puede devolver: ${refused.message}`);
  const target = block ?? (claimRole === "auditor" ? (await blockOf(root, unitId))?.ref : null);
  return new Error(t`CODE-RUN-ACTOR-CLAIM-INACTIVE: no tienes ${unitId}; tómala con nilo claim ${target ? `--block ${target}` : `--id ${unitId}`} --owner ${agentId} --role ${claimRole} y repite esta orden con su claim_id`);
}

/** Por qué una delegación no sirve para trabajar, y la orden que lo resuelve (DG1, 1.8.2). */
function inactiveDelegation(delegation, delegationId, unitId, role, agentId) {
  const session = delegation?.session_id ?? "SESSION";
  const target = delegation?.block ? `--block ${delegation.block}` : `--id ${unitId}`;
  const again = `nilo delegation:add --session-id ${session} ${target} --role ${role} --agent-id ${agentId}`;
  return new Error(t`CODE-RUN-ACTOR-DELEGATION-INACTIVE: ${!delegation ? t`no hay ninguna delegación ${delegationId}: la sesión la crea con ${again}`
    : delegation.status === "PREPARED" ? t`la delegación ${delegationId} está preparada y no consta que su agente arrancara: la sesión lo anota con nilo delegation:started --session-id ${session} --delegation-id ${delegationId} --runtime-agent-id ID`
      : t`la delegación ${delegationId} terminó ${delegation.status}: la sesión crea otra con ${again}`}`);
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
export async function requireRoundActor(paths, { unitId, agentId, role, claimId, delegationId, assignedRole, claimRole = assignedRole, block = null }) {
  if (!usefulText(agentId, 1) || !usefulText(claimId, 1) || !usefulText(delegationId, 1)) {
    throw new Error(t("CODE-RUN-ACTOR-BINDING-REQUIRED: faltan agent_id, claim_id o delegation_id"));
  }
  if (!usefulText(assignedRole, 1)) {
    throw new Error(t("CODE-RUN-ACTOR-BINDING-REQUIRED: falta assignedRole"));
  }
  const read = () => readJson(unitFile(paths.claims, unitId)).catch(() => null);
  let claim = await read();
  let refused = null;
  if (!await isClaimLive(paths.root, claim)) {
    // El fin de un turno suelta el claim aunque el agente vaya a seguir: si es él, lo recupera (DG2, 1.8.2).
    ({ refused } = await resumeClaim({ project: paths.root, claimId, owner: agentId, unit: unitId }));
    claim = await read();
    if (!await isClaimLive(paths.root, claim)) throw await missingClaim(paths.root, { unitId, agentId, claimRole, refused, block });
  }
  if (claim.claim_id !== claimId || claim.work_item_id !== unitId || claim.role !== claimRole || claim.owner !== agentId) {
    throw new Error(claim.owner !== agentId ? t`CODE-RUN-ACTOR-CLAIM-MISMATCH: ${unitId} la tiene ahora ${claim.owner} (${claim.role}): esta orden es suya; termina tu turno y dilo`
      : claim.role !== claimRole ? t`CODE-RUN-ACTOR-CLAIM-MISMATCH: tomaste ${unitId} como ${claim.role} y esta orden es de ${claimRole}`
        : t`CODE-RUN-ACTOR-CLAIM-MISMATCH: ese claim_id no es el que tienes de ${unitId}: usa el que te devolvió tu último nilo claim`);
  }
  const delegation = await readJson(join(paths.runtime, "agents", "delegations", `${delegationId}.json`)).catch(() => null);
  if (delegation?.status !== "DISPATCHED") throw inactiveDelegation(delegation, delegationId, unitId, role, agentId);
  // La delegación de un bloque cubre cada unit que nombra (8.1.0).
  if (delegation.delegation_id !== delegationId || !delegationCovers(delegation, unitId)
    || delegation.agent_id !== agentId || delegation.to_role !== role) {
    throw new Error("CODE-RUN-ACTOR-DELEGATION-MISMATCH");
  }
  return { claim_id: claimId, delegation_id: delegationId, agent_id: agentId, role };
}

/**
 * La sesión que cierra un bloque por su aceptación (A1, 20.0.0): su claim de
 * bloque vivo sobre la unit, tomado como orchestrator, y una unit que no exige
 * auditor, o que se devuelve sin juzgar (`returned`) porque cambió una interfaz
 * suya. No hay delegación: la sesión no es un subagente.
 */
async function requireAcceptanceActor(paths, { unitId, claimId, sessionId, item, returned = false }) {
  if (auditedByAgent(item) && !returned) {
    throw new Error(t`CODE-RUN-ACCEPTANCE-NEEDS-AUDITOR: ${unitId} es de riesgo ${item.risk} y la juzga un auditor (code:block:audit)`);
  }
  const claim = await readJson(unitFile(paths.claims, unitId)).catch(() => null);
  if (!await isClaimLive(paths.root, claim)
    || claim.claim_id !== claimId || claim.role !== "orchestrator") {
    throw new Error(t("CODE-RUN-ACTOR-CLAIM-MISMATCH: la aceptación del bloque la cierra la sesión con el claim del bloque que tomó al empezar"));
  }
  return { claim_id: claimId, delegation_id: null, agent_id: ORCHESTRATOR_ACTOR, role: "orchestrator", session_id: sessionId };
}

/**
 * Lee, muta y persiste bajo lock. El log se escribe después del documento para
 * que nunca anuncie un estado que no llegó a guardarse.
 */
// El run de código es evidencia detallada; la unit es la máquina de estados
// que usan `claim`, `close` y los demás comandos. Mantenerlas separadas dejó
// un run en AUDITING mientras la unit seguía exigiendo developer. Estas
// funciones escriben el evento de rol que habilita la fase siguiente, no una
// interpretación del agente sobre `required_roles`.
async function recordCodeRunHistory(root, document, role, outcome, agentId, evidence, { returned = false } = {}) {
  return recordRunHistory({ project: root, id: document.unit_id, role, outcome,
    runId: `code-run-${document.run_id}-${role}-${document.round}`,
    agentId, evidence, returned });
}

/**
 * El evento `developer` de una ronda, escrito dentro de la transacción del run
 * y antes de persistirlo (#43): si falla, el run no avanza. Antes se escribía
 * después, fuera del lock y con otra regla de claim, y un run en AUDITING sin
 * este evento dejaba la auditoría sin saber quién entregó el candidato.
 */
async function recordDeveloperHistory(root, document, actor, claimRole, evidence) {
  const { item } = await getWorkItem(root, document.unit_id);
  if (item.status !== "IN_PROGRESS") await updateWorkItem(root, document.unit_id, { status: "IN_PROGRESS" }, null, { event: "code-run", actor: actor.agent_id });
  // El evento es del rol que trabaja la unit: el developer o el agente UI/UX (R1, 14.0.0).
  return recordVerifiedRoundHistory({ project: root, id: document.unit_id, role: claimRole, outcome: "COMPLETED",
    runId: `code-run-${document.run_id}-developer-${document.round}`, agentId: actor.agent_id,
    claimId: actor.claim_id, claimRole, evidence });
}

/** Deja la unit en el estado que el run acaba de decidir, y cierra los encargos de un ciclo terminado sin arreglo. */
async function synchronizeUnitToRun(root, document, { controlHeld = false } = {}) {
  const { item } = await getWorkItem(root, document.unit_id);
  const status = unitStatusForRunState(document.state, item.status);
  if (status && item.status !== status) {
    await updateWorkItem(root, document.unit_id, { status }, null, { event: "code-run", actor: document.transitions?.at(-1)?.actor ?? null });
  }
  if (document.state === "FAILED") {
    await settleCycleDelegations(root, document.unit_id, { evidence: [`code:run ${document.run_id} FAILED (${document.transitions?.at(-1)?.event})`], controlHeld });
  }
}

function normalizeMaxRounds(value) {
  if (value === undefined || value === null) return DEFAULT_MAX_ROUNDS;
  if (!Number.isInteger(value) || value < 1 || value > DEFAULT_MAX_ROUNDS) {
    throw new Error(t`CODE-RUN-MAX-ROUNDS-INVALID: max-rounds debe ser un entero entre 1 y ${DEFAULT_MAX_ROUNDS}, recibido ${value}`);
  }
  return value;
}

/**
 * La unit cuyo ciclo se puede abrir, validada y en su fase, sin escribir nada:
 * lo comprueba `code:run:start` y, antes de preparar la delegación que lo abre,
 * `delegation:add` (VF3, 1.7.0).
 */
export async function requireCycleUnit(root, workItemId) {
  if (!workItemId) throw new Error(t("CODE-RUN-WORK-ITEM-REQUIRED: entrega --id de un work-item kind=code persistido"));
  const { item } = await getWorkItem(root, workItemId);
  if (item.kind === undefined) {
    throw new Error(t`CODE-RUN-LEGACY-UNIT-REJECTED: ${workItemId} no declara kind=code ni code_unit persistido`);
  }
  if (item.kind !== "code") {
    throw new Error(t`CODE-RUN-WORK-ITEM-KIND-INVALID: ${workItemId} declara kind=${item.kind}; code:run exige kind=code`);
  }
  if (!isCodeRole(item.assigned_role)) {
    throw new Error(t`CODE-RUN-WORK-ITEM-ROLE-INVALID: ${workItemId} debe estar asignado a ${CODE_ROLES.join(t(" o "))}`);
  }
  // `getWorkItem` vuelve a validar el documento de disco. Se valida otra vez
  // aquí para que este límite no dependa de que el lector cambie en el futuro.
  const validated = validateCodeUnit(item.code_unit);
  if (validated.id !== workItemId) {
    throw new Error(t`CODE-RUN-PERSISTED-UNIT-INVALID: code_unit.id debe coincidir con work-item.id (${workItemId})`);
  }
  // Abrir el ciclo de código es abrir la unit: una fase no se abre hasta cerrar la anterior (A2, 9.0.0).
  const gate = (await phaseGate(root)).get(workItemId);
  if (gate) throw phaseNotOpenError(workItemId, gate);
  // Lo que hace falta para entregar se comprueba antes de trabajar (PC1, 1.8.0), no al medir lo ya hecho.
  const ready = await scmFor(root).readiness(validated.scope.write_paths);
  if (!ready.ok) {
    throw Object.assign(new Error(t`${ready.code}: ${ready.detail}. No se abrió el ciclo de ${workItemId}. La orden: ${ready.command}`), { code: ready.code });
  }
  return validated;
}

export async function startCodeRun({ project = ".", workItemId, unit, unitPath, maxRounds, runId } = {}) {
  const root = await resolveProject(project);
  const paths = harnessPaths(root);
  if (unit !== undefined || unitPath !== undefined) {
    throw new Error(t("CODE-RUN-EXTERNAL-UNIT-FORBIDDEN: code:run:start solo acepta --id de un work-item persistido"));
  }
  const validated = await requireCycleUnit(root, workItemId);
  const rounds = normalizeMaxRounds(maxRounds);
  return withRunLock(root, validated.id, async () => {
    const path = runPath(paths, validated.id);
    let archived = null;
    let inherited = null;
    if (await exists(path)) {
      const previous = await readJson(path);
      if (!TERMINAL_STATES.includes(previous.state)) {
        throw new Error(t`CODE-RUN-ALREADY-ACTIVE: ${validated.id} sigue en ${previous.state}`);
      }
      // Lo que los runs anteriores entregaron sin aprobarse sigue en HEAD: es parte del candidato de este (#65).
      inherited = await inheritedCandidate(root, [previous, ...await archivedRuns(paths, validated.id)]);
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
        reason: t("unit de código validada")
          + (inherited ? t`; hereda la base ${inherited.base_commit.slice(0, 12)} del run anterior, que no quedó aprobado` : "")
          + (archived ? t`; run anterior archivado en archive/${basename(archived)}` : ""),
        at }],
      ...(inherited ? { inherited } : {}),
      escalation: null,
      created_at: at,
      updated_at: at,
    };
    const events = [logEvent(document, { event: "create" })];
    document.round = 1;
    applyTransition(document, "start", { actor: "harness", reason: t("primera ronda del implementador") });
    await freezeBriefReads(root, document);
    // Desde dónde se mide el candidato: la entrega se mide contra base..HEAD y
    // una entrega sobre el árbol no recuerda de qué commit partió.
    document.base_commit = await scmFor(root).headId();
    // Y lo que la reserva ya tenía sin commitear: qué es de la entrega y qué no (R3, 20.1.0; FE1, 1.7.4).
    Object.assign(document, await openingBase(root, await unitReservation(root, validated.id, validated.scope.write_paths)));
    events.push(logEvent(document, { event: "start" }));
    await persistTimedRun(root, path, document);
    await appendLogEvents(paths, document.unit_id, events);
    return document;
  });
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
 * La aceptación, corrida como la va a correr la auditoría (#78).
 *
 * `code:run:try` corre `acceptance.test_command` por el mismo carril que la
 * auditoría (unit-policy, con el claim del developer) y devuelve lo que la
 * auditoría vería: exit code, cola de la salida y la deriva de dependencias. No
 * registra ronda, no mueve el run ni certifica nada: la auditoría vuelve a
 * ejecutar la aceptación por su cuenta.
 *
 * Deja la ejecución en la ronda abierta (EF1, 1.3.0), con la huella de lo que
 * su reserva tenía al correrla: si la entrega llega sin cambios desde entonces,
 * `code:run:develop` la incorpora como `direct_test` verificado por el arnés y
 * el developer no la copia a mano. Sólo cuenta la última de la ronda.
 */
export async function tryAcceptance({ project = ".", id, agentId, claimId, delegationId, runCommand } = {}) {
  const root = await resolveProject(project);
  const { item } = await getWorkItem(root, id);
  await requireRoundActor(harnessPaths(root), { unitId: id, agentId, role: item.assigned_role, claimId, delegationId, assignedRole: item.assigned_role });
  const document = await loadRun(root, id);
  assertState(document, "DEVELOPING", "tryAcceptance");
  const command = await runAcceptanceCommand({ root, workItemId: id, unit: document.unit, runCommand, claimId, owner: agentId, outputSlot: `try-${document.round}` });
  const exitCode = acceptanceExitCode(command);
  const evidenceReason = command.visual_evidence?.reason;
  const stderr = [command.stderr, evidenceReason].filter(Boolean).join("\n");
  const signature = await deliverySignature(root, document);
  await mutateRun(root, id, async ({ document: current }) => {
    // Si la ronda avanzó mientras corría, la ejecución ya no es de la ronda abierta.
    if (current.state !== "DEVELOPING" || current.round !== document.round) return current;
    current.acceptance_try = { round: document.round, agent_id: agentId, command: redactSecrets(String(command.command ?? "")), exit_code: exitCode,
      stdout: clip(redactSecrets(command.stdout ?? "")), stderr: clip(redactSecrets(stderr)), ...outputOf(command), ran_at: new Date().toISOString(),
      ...(command.visual_evidence ? { process_exit_code: command.exit_code, visual_evidence: command.visual_evidence } : {}),
      candidate_sha256: signature };
    return current;
  });
  return { schema_version: "2.0.0", work_item_id: id, round: document.round, command: command.command, exit_code: exitCode,
    ...(command.visual_evidence ? { process_exit_code: command.exit_code, visual_evidence: command.visual_evidence } : {}),
    output_tail: tailOf(stderr) || tailOf(command.stdout) || null, ...outputOf(command), duration_ms: command.duration_ms ?? null,
    dependency_drift: command.dependency_drift ?? [],
    note: t("no registra la ronda ni certifica: la auditoría vuelve a ejecutar la aceptación. Si entregas sin cambiar nada más, ",
      "esta ejecución entra en tu entrega como prueba verificada por Nilo. Sin árbol aislado no se compara el fallo con la base") };
}

/** Dónde está entera la salida de un comando y si lo que se guarda de ella está recortado (AM3, 1.8.2). */
const outputOf = (command) => ({ ...(command.output_truncated ? { output_truncated: true } : {}), ...(command.output_file ? { output_file: command.output_file } : {}) });

/** La huella de lo que la reserva de la unit tiene ahora: la identidad que tendría la entrega. */
async function deliverySignature(root, document) {
  const { diff } = await measureDelivery(root, document, document.unit.scope);
  return sha256(await developerCandidate(root, diff));
}

/**
 * La ejecución de `code:run:try` de esta ronda como `direct_test` verificado,
 * si la entrega es la misma que midió (EF1, 1.3.0); si no, null.
 */
function verifiedTry(document, candidate) {
  const attempt = document.acceptance_try;
  if (!attempt || attempt.round !== document.round || attempt.candidate_sha256 !== sha256(candidate)) return null;
  return { command: attempt.command, exit_code: attempt.exit_code, stdout: attempt.stdout, stderr: attempt.stderr, ...outputOf(attempt),
    ...(attempt.visual_evidence ? { process_exit_code: attempt.process_exit_code, visual_evidence: attempt.visual_evidence } : {}),
    result_status: attempt.exit_code === 0 ? "PASS" : "FAIL", source: "code:run:try", verified_by_harness: true, ran_at: attempt.ran_at };
}

export async function recoverCodeRun({ project = ".", id, agentId, claimId, delegationId, reason } = {}) {
  if (!usefulText(reason, 8)) throw new Error(t("CODE-RUN-RECOVERY-REASON-REQUIRED: explica por qué se reasigna la ronda"));
  return mutateRun(project, id, async ({ root, paths, document, log }) => {
    assertState(document, "DEVELOPING", "recoverCodeRun");
    const { item } = await getWorkItem(root, document.unit_id);
    const actor = await requireRoundActor(paths, { unitId: document.unit_id, agentId, role: item.assigned_role, claimId, delegationId,
      assignedRole: item.assigned_role });
    const previous = [...document.transitions].reverse().find((entry) => entry.to === "DEVELOPING");
    const at = new Date().toISOString();
    document.recoveries ??= [];
    document.recoveries.push({ at, round: document.round, reason: reason.trim(), previous_developing_transition: previous ?? null,
      replacement: actor });
    document.transitions.push({ from: "DEVELOPING", to: "DEVELOPING", event: "recover", actor: agentId,
      reason: t`claim/delegación reasignados: ${reason.trim()}`, at });
    document.updated_at = at;
    log({ event: "recover", agent: item.assigned_role, agentId, result: "REASSIGNED" });
    return document;
  });
}

/**
 * `nilo code:run:escalate`: el developer escala su ciclo al planner (P2, 9.0.0).
 *
 * Lo que no puede decidir —un requisito ambiguo, el alcance, algo que sólo
 * decide el propietario— no lo pregunta él al propietario ni lo resuelve otra
 * ronda. Hasta 8.1.0 lo hacía con una pregunta del Human-Gate desde su claim, y
 * el propietario volvía al flujo de desarrollo; `history:record BLOCKED` lo
 * rechaza el run, que es dueño de la fase de la unit. El run termina FAILED con
 * el motivo y la unit va al planner por el mismo paso que un run sin arreglo:
 * enmienda el contrato o lo mantiene con `decision:record` y abre otro ciclo, o
 * lo pregunta al propietario reteniendo sólo esta unit.
 */
export async function escalateCodeRun({ project = ".", id, agentId, claimId, delegationId, reason } = {}) {
  if (!usefulText(reason, 12)) throw new Error(t("CODE-RUN-ESCALATE-REASON-REQUIRED: --reason dice qué decisión falta y por qué no es del developer"));
  const document = await mutateRun(project, id, async ({ root, paths, document: current, log }) => {
    assertState(current, "DEVELOPING", "escalateCodeRun");
    const { item } = await getWorkItem(root, current.unit_id);
    await requireRoundActor(paths, { unitId: current.unit_id, agentId, role: item.assigned_role, claimId, delegationId, assignedRole: item.assigned_role });
    applyTransition(current, ESCALATE_PLANNER_EVENT, { actor: agentId, reason: reason.trim() });
    current.escalation = { ...buildEscalation(current), recovery: null };
    log({ event: ESCALATE_PLANNER_EVENT, agent: item.assigned_role, agentId, result: "FAILED" });
    return current;
  });
  const root = await resolveProject(project);
  const holder = await readJson(unitFile(harnessPaths(root).claims, document.unit_id)).catch(() => null);
  if (holder?.claim_id === claimId) await releaseClaim({ project: root, id: document.unit_id, claimId, owner: holder.owner, via: "code:run:escalate" });
  await synchronizeUnitToRun(root, document);
  return document;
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
        && !relativePath.split("/").some((segment) => SENSITIVE_NAMES.test(segment))) {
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
  // Entre lo que se va a modificar y el resto va lo que lo rodea: lo que la
  // memoria cita junto a lo que se escribe, en su orden.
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
    throw new Error(t`CODE-BRIEF-INCOMPLETE: la unit ${unit?.id ?? t("(sin id)")} no permite armar un brief sin adivinar; falta ${missing.join(", ")}`);
  }
}

/**
 * Orden fijo del brief: tarea y resultado, archivos a modificar, lectura,
 * no-objetivos, contrato, guía, aceptación, salida requerida, sólo en un
 * retry la ronda anterior y, si el debugger se la devolvió, su diagnóstico.
 * Sin transcripciones ni estado global.
 */
/**
 * Lo que el árbol ya tenía dentro de la reserva al abrir el run (FE1, 1.7.4):
 * qué entra en la entrega y qué se queda fuera si nadie lo toca. Quien lo
 * hereda lo mira antes de entregar.
 */
function openingLines(document) {
  const outside = Object.keys(candidateUntrackedBase(document));
  const known = new Set([...outside, ...(document.inherited?.delivered_paths ?? [])]);
  const inside = (document.open_changes ?? []).filter((path) => !known.has(path));
  if (!inside.length && !outside.length) return [];
  return ["", t("## Lo que ya estaba sin commitear en tus rutas"),
    ...(inside.length ? [t`- Entra en tu entrega, y se commitea con ella: ${inside.join(", ")}. Es trabajo a medias de antes: revísalo; si algo no es de esta unit, dilo antes de entregar.`] : []),
    ...(outside.length ? [t`- Se queda fuera si no lo cambias: ${outside.join(", ")}. Si tu código lo necesita, dilo antes de entregar.`] : [])];
}

/** Lo que la unit se pasa con otras (CT1, 1.8.0): los mismos campos que recibe el otro lado. */
function interfaceLines(interfaces) {
  if (!interfaces?.length) return [];
  return ["", t("## Lo que te pasas con otras units"),
    t("Estos campos mandan sobre lo que digan las entradas y salidas de arriba, y el otro lado recibe los mismos. No los cambies ni los supongas:"),
    t("si algo no cuadra, dilo antes de entregar."),
    ...interfaces.flatMap((entry) => [`- ${entry.mark}: ${entry.side === "provides" ? t`la ofreces tú y la usa ${entry.with.join(", ")}` : t`la usas tú y la ofrece ${entry.with.join(", ")}`}`,
      ...["request", "response"].flatMap((direction) => [`  - ${direction === "request" ? t("Petición") : t("Respuesta")}: ${entry[direction].length ? "" : t("(sin campos)")}`.trimEnd(),
        ...entry[direction].map((line) => `    - ${line}`)]),
      ...(entry.check ? [t`  - Con los dos lados hechos, Nilo corre ${entry.check} contra el código real de ambos: si falla, la entrega vuelve`] : [])])];
}

/** Las interfaces de una unit para un brief: su marca, su lado, con quién y los campos. */
export async function interfaceBrief(root, unitId) {
  return (await unitInterfacesNow(root, unitId)).map(({ entry, side, ...stamp }) => ({ mark: interfaceMark(stamp), side,
    with: side === "provides" ? entry.consumes : [entry.provides], request: fieldLines(entry.request), response: fieldLines(entry.response),
    ...(entry.check ? { check: entry.check } : {}) }));
}

/** El propósito que declara la initiative de una unit, como está ahora en su árbol; una vieja puede no tenerlo. */
async function initiativePurpose(root, unitId) {
  const { initiative_id: initiativeId } = await getWorkItem(root, unitId);
  const purpose = initiativeId ? (await readInitiativeTree(root, initiativeId))?.tree.purpose : null;
  return typeof purpose === "string" && purpose.trim() ? purpose.trim() : null;
}

/**
 * Para qué es la unit (PQ1, 1.8.3): el propósito de su initiative, en palabras del
 * propietario, con lo que no es. Es el que se fijó al abrir la ronda; un run de
 * antes de 1.8.3 no lo guarda. Donde ya es el resultado esperado, no se repite.
 */
export async function purposeBrief(root, document) {
  const purpose = document.purpose === undefined ? await initiativePurpose(root, document.unit_id) : document.purpose;
  const plain = (text) => text.trim().replace(/\s+/g, " ").replace(/\.$/, "");
  if (!purpose || plain(purpose) === plain(document.unit.objective.outcome)) return null;
  return t`${plain(purpose)}. Es el motivo, no más alcance: el tuyo sigue siendo el de la unit.`;
}

/** Las normas que rigen lo que la unit escribe, como están ahora en la memoria. */
async function unitNorms(root, document) {
  const { item } = await getWorkItem(root, document.unit_id);
  const { unit } = document;
  return normReads(root, { writePaths: unit.scope.write_paths, text: [item.title, item.goal, unit.title, unit.objective.outcome].filter(Boolean).join("\n") });
}

/**
 * Las normas de una unit para un brief (NP1, 1.8.3): su nombre y los documentos
 * de los que salen, que se pueden leer aunque la unit no los nombre. Su texto va
 * en el encargo. Son las que se fijaron al abrir la ronda.
 */
export async function normsBrief(root, document) {
  const norms = document.norms ?? await unitNorms(root, document);
  return norms.length ? { apply: norms, how: t("Mandan de la general a la concreta. Van enteras en tu encargo; si no te llegó alguna, nilo memory:show NOMBRE. Sus documentos puedes leerlos; no amplían tu alcance.") } : null;
}

/**
 * Lo que quien planificó sabe y el código no enseña (LB1, 1.8.3): cómo resolverla
 * lo decide quien la escribe, y una guía vacía, que es lo normal, no ocupa sitio.
 */
function guidanceLines({ required, forbidden, references }) {
  if (![required, forbidden, references].some((list) => list.length)) return [];
  return ["", t("## Guía de implementación"),
    t("La solución la decides tú, dentro del contrato y de esto:"),
    ...(required.length ? [t`- Obligatorio: ${required.join("; ")}`] : []),
    ...(forbidden.length ? [t`- Prohibido: ${forbidden.join("; ")}`] : []),
    ...(references.length ? [t`- Referencias: ${references.join("; ")}`] : [])];
}

function renderPrompt(document, context) {
  const { unit } = document;
  const read = context.allowed_read_files;
  const lines = [
    t`# Unit de código ${unit.id} — ronda ${document.round} de ${document.max_rounds}`,
    "",
    t("## Tarea"),
    t`Título: ${unit.title}`,
    t`Resultado esperado: ${unit.objective.outcome}`,
    ...(context.purpose ? [t`Para qué: ${context.purpose}`] : []),
    "",
    t("## Archivos a modificar"),
    t`- Escritura permitida: ${unit.scope.write_paths.join(", ")}`,
    t`- Rutas prohibidas: ${unit.scope.forbidden_paths.join(", ") || t("(ninguna adicional)")}`,
    t`- Máximo de archivos modificados: ${unit.scope.max_files_changed}`,
    ...openingLines(document),
    "",
    t`## Lectura relevante (${read.length}${context.allowed_read_files_omitted ? t` de ${context.allowed_read_files_total}, lista acotada` : ""})`,
    t`- Lectura permitida: ${unit.scope.read_paths.join(", ")}`,
    ...read.map((file) => `- ${file}`),
    ...(context.norms ? ["", t("## Normas de lo que escribes"), context.norms.how,
      ...context.norms.apply.map(({ name, documents }) => `- ${name}${documents.length ? `: ${documents.join(", ")}` : ""}`)] : []),
  ];
  if (context.allowed_read_files_omitted || context.allowed_read_files_truncated) {
    lines.push(t("- Hay más archivos legibles que los listados. Si necesitas otro, pide ampliación justificada al orquestador; no lo adivines."));
  }
  lines.push(
    "",
    t("## No objetivos y prohibiciones"),
    t`- No objetivos: ${unit.objective.non_goals.join("; ") || t("(ninguno declarado)")}`,
    t("- No modificar archivos fuera de write_paths."),
    t("- No cambiar dependencias, configuración, esquema ni contratos públicos."),
    t("- No ampliar el alcance."),
    t("- No declarar éxito sin entregar resumen, archivos modificados y supuestos."),
    "",
    t("## Contrato"),
    t`- Entradas: ${unit.contract.inputs.join("; ") || t("(ninguna declarada)")}`,
    t`- Salidas: ${unit.contract.outputs.join("; ")}`,
    `- Invariantes: ${unit.contract.invariants.join("; ")}`,
    t`- Casos borde: ${unit.contract.edge_cases.join("; ") || t("(ninguno declarado)")}`,
    ...interfaceLines(context.interfaces),
    ...guidanceLines(unit.implementation_guidance),
    "",
    t("## Aceptación"),
    ...unit.acceptance.checks.map((check) => `- ${check}`),
    t`- Comando de aceptación: ${unit.acceptance.test_command}`,
    ...(unit.acceptance.visual_evidence ? [t`- Evidencia visual del comando: ${unit.acceptance.visual_evidence} (capturas, consola y peticiones fallidas para el auditor)`] : []),
    // #78: lo que vería la auditoría, antes de entregar.
    t`- Antes de entregar, córrelo como lo correrá la auditoría: nilo code:run:try --id ${unit.id} --agent-id ID --claim-id UUID --delegation-id UUID`,
    // Se juzga al entregarse y se commitea cuando pasa (8.1.0, #84; VF2, 1.7.0).
    ...(context.block ? ["", t("## Bloque"),
      t`- Del bloque ${context.block.ref}: tu entrega se juzga al llegar y Nilo la commitea con su PASS.`,
      t("- No commitees: deja tus cambios en el árbol, dentro de write_paths.")] : []),
    "",
    t("## Salida requerida"),
    t("Devuelve un JSON con estos campos, que `code:run:develop` valida uno por uno:"),
    t("- `summary`: qué cambiaste y por qué."),
    t("- `files_changed`: rutas exactas."),
    t("- `extensions`: lo cambiado fuera de `write_paths`, también por terminal: `[{ path, reason }]`."),
    t("- `assumptions`: supuestos tomados; lista vacía si no tomaste ninguno."),
    t("- `direct_tests`: los comandos que ejecutaste además de la aceptación, con `command`, `exit_code`, `stdout` y `stderr` reales."),
    t`  Si corriste \`nilo code:run:try --id ${unit.id}\` y no cambiaste nada después, esa ejecución entra sola como verificada por Nilo:`,
    t("  no la copies. Sin ella, declara al menos una prueba."),
  );
  if (context.previous) {
    lines.push(
      "",
      t`## Ronda anterior (${context.previous.round})`,
      t`- Rutas modificadas: ${context.previous.diff.changed_paths.join(", ") || t("(ninguna)")}`,
      t`- Resumen del diff: ${context.previous.diff.stat || t("(sin stat)")}`,
      ...(context.previous.audit_report?.classification
        ? [t`- Clase del fallo: ${context.previous.audit_report.classification.class} (${context.previous.audit_report.classification.origin})`]
        : []),
      ...(context.previous.audit_report?.classification?.class === "INESTABLE" ? unstableLines(context.previous.audit_report.commands) : []),
      t("- Reporte del auditor:"),
      ...(context.previous.audit_report?.failures ?? []).map((failure) =>
        t(p`  - ${failure.check}: esperado ${failure.expected}; observado ${failure.observed}; evidencia ${failure.evidence}; `,
        p`restricción ${failure.constraint}; recomendación ${failure.recommendation}`)),
    );
  }
  if (context.diagnosis) {
    lines.push(
      "",
      t("## Diagnóstico del debugger"),
      t`- Causa: ${context.diagnosis.cause}`,
      t`- Reproducción mínima: ${context.diagnosis.minimal_reproduction}`,
      t`- Cambio propuesto: ${context.diagnosis.proposed_change}`,
    );
  }
  return lines.join("\n");
}

/** Lo que recibe quien estabiliza (IE1, 1.8.2): qué dio cada vez el mismo candidato, y qué se le pide. */
function unstableLines(commands) {
  const runs = commands.filter((command) => command.against !== "base");
  return [
    t`- El mismo candidato dio resultados distintos: ${runs.map((command) => `exit ${command.exit_code}`).join(", ")}. Haz que la prueba dé siempre lo mismo (orden, tiempo, datos compartidos), sin repetirla hasta que pase ni quitarla.`,
    ...runs.filter((command) => command.exit_code !== 0).map((command) => t`- Salida de la que falló: ${tailOf(command.stderr) || tailOf(command.stdout) || t("(vacía)")}` + outputPlace(command)),
    t("- Si lo inestable no es tuyo (un servicio, una prueba de otra tarea), no lo toques: dilo en tu entrega."),
  ];
}

function auditReportOf(round) {
  if (!round?.audit) return null;
  return {
    round: round.round,
    result: round.audit.result,
    checks: round.audit.checks,
    failures: round.audit.failures,
    commands: round.audit.commands,
    ...(round.audit.acceptance_comparison ? { acceptance_comparison: round.audit.acceptance_comparison } : {}),
    // Ausente en documentos 1.1.0: no se inventa una clase para historia anterior.
    ...(round.audit.classification ? { classification: round.audit.classification } : {}),
  };
}

async function buildBrief(root, document) {
  assertBriefComplete(document.unit);
  // Lo que se lee es lo que se fijó al abrir la ronda; un run abierto antes de 9.0.0 no lo guarda.
  const read = document.read_files ?? await briefReads(root, document);
  // Requisito de aislamiento de contexto: sólo diff y reporte, nunca la
  // transcripción ni el prompt de la ronda anterior. La última auditoría puede
  // ser de una vuelta del debugger (N2, 9.0.0), y su entrega es la que reprobó.
  const last = lastAudited(document);
  const previous = document.round > 1 && last
    ? { round: last.round, diff: { changed_paths: deliveredPathsOf(last.delivery), stat: last.delivery.diff?.stat ?? "" },
      audit_report: auditReportOf({ ...last.entry, round: last.round }) }
    : null;
  // Lo que el debugger pedido en esta ronda le devolvió al developer.
  const debugged = document.debug_rounds.findLast((entry) => entry.outcome === "DEVELOPING" && entry.round === document.round);
  const block = await blockOf(root, document.unit_id);
  const interfaces = await interfaceBrief(root, document.unit_id);
  const purpose = await purposeBrief(root, document);
  const norms = await normsBrief(root, document);
  const context = {
    unit: document.unit,
    ...(purpose ? { purpose } : {}),
    ...(norms ? { norms } : {}),
    allowed_read_files: read.files,
    allowed_read_files_total: read.total,
    allowed_read_files_omitted: read.omitted,
    allowed_read_files_truncated: read.truncated,
    previous,
    ...(debugged ? { diagnosis: debugged.diagnosis } : {}),
    ...(block ? { block: { ref: block.ref } } : {}),
    ...(interfaces.length ? { interfaces } : {}),
  };
  return { prompt: renderPrompt(document, context), context };
}

/**
 * La entrega auditada más reciente: una ronda del developer o una vuelta del
 * debugger, con la ronda del run en que se auditó. Una vuelta anterior a 9.0.0
 * no la guarda y es de la ronda en curso, porque entonces no se reabrían rondas.
 */
function lastAudited(document) {
  return [
    ...document.rounds.map((entry) => ({ entry, delivery: entry.developer, round: entry.round })),
    ...document.debug_rounds.map((entry) => ({ entry, delivery: entry, round: entry.round ?? document.round })),
  ].filter(({ entry }) => entry.audit).sort((left, right) => Date.parse(left.entry.audit.recorded_at) - Date.parse(right.entry.audit.recorded_at)).at(-1) ?? null;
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
  if (!Array.isArray(paths)) throw usageError(t("CODE-RUN-CLI-INPUTS-INVALID: cliInputPaths debe ser una lista"));
  return [...new Set(paths.map((path) => safeRelativePath(path, "cliInputPaths")))].sort();
}

/** Mete en la reserva lo que la entrega dice que cambió fuera de ella, o la rechaza (AM1, 1.8.2). Devuelve lo declarado que no cambió. */
function reserveDelivery(root, document, scope, declared, { agentId, inputPaths }) {
  return reserveDeclared(root, document.unit_id, { writePaths: scope.write_paths, declared, agentId, base: candidateBase(document),
    excluded: cliInputPaths(inputPaths), untrackedBase: candidateUntrackedBase(document) });
}

/** Las extensiones del candidato con su motivo, que la entrega tiene que dar (L1, 9.0.0). */
async function explainedExtensions(root, unitId, diff, provided, agentId) {
  const extensions = await explainExtensions(root, unitId, diff.changed_paths, provided, { agentId });
  return extensions.filter((entry) => diff.changed_paths.includes(entry.path)).map(({ path, reason }) => ({ path, reason }));
}

/** Los ficheros que el brief da a leer: los de `read_paths`, priorizados y acotados. */
async function briefReads(root, document) {
  const scanned = await allowedReadFiles(root, document.unit.scope.read_paths);
  return { ...prioritizeReadFiles(scanned.files, document.unit, MAX_BRIEF_READ_FILES, document.read_priority ?? []),
    truncated: scanned.truncated };
}

/**
 * Lo que el brief da a leer se fija al abrir la ronda, con el orden que da la
 * memoria del proyecto (M4, 17.0.0): si se recalculara al registrar la entrega,
 * una entrada nueva cambiaría el brief, y `prompt_sha256` dejaría de ser el del
 * brief que recibió. Sin memoria que hable de lo que se escribe, la lectura se
 * prioriza como siempre.
 */
async function freezeBriefReads(root, document) {
  const writePatterns = document.unit.scope.write_paths;
  const related = await memoryReadPriority(root, (path) => writePatterns.some((pattern) => pathMatchesPattern(path, pattern)));
  if (related.length) document.read_priority = related;
  else delete document.read_priority;
  document.read_files = await briefReads(root, document);
  // Y para qué es (PQ1, 1.8.3): corregir el propósito con la ronda abierta no cambia el brief que recibió.
  document.purpose = await initiativePurpose(root, document.unit_id);
  document.norms = await unitNorms(root, document);
  // Contra qué campos empezó la ronda (CT1, 1.8.0): si cambian antes de entregar, quien entrega lo dice.
  document.interfaces = interfaceStamps(await unitInterfacesNow(root, document.unit_id));
}

/** Lo que la unit se pasa con otras de su initiative, como está ahora en su árbol. */
async function unitInterfacesNow(root, unitId) {
  return interfacesOfUnit(root, (await getWorkItem(root, unitId)).initiative_id, unitId);
}

/** Cómo se releen los campos de ahora: lo que da la marca que una entrega nombra. */
const briefOf = (role, unitId) => `nilo brief --role ${role} --id ${unitId}`;

/**
 * Lo que una entrega deja en el candidato (L2, 9.0.0): lo que cubre la reserva
 * de la unit (su write-set `scope.write_paths` y sus extensiones) y difiere de
 * la base del candidato, lo haya commiteado o no. Lo de fuera de la reserva no
 * es de la unit: las reservas vivas son disjuntas, así que no hay que deducir
 * de quién es. Hasta 8.1.0 se deducía con una foto del árbol por ronda y con los
 * escritores en curso, y cada deducción reprobaba a una unit por lo de otra.
 *
 * El alcance se verifica contra la reserva: con la medida restringida a ella,
 * sólo falla por `forbidden_paths` o por `max_files_changed`.
 */
async function measureDelivery(root, document, scope, inputPaths = []) {
  const excluded = cliInputPaths(inputPaths);
  const reservation = await unitReservation(root, document.unit_id, scope.write_paths);
  const changes = await reservedChanges(root, reservation, candidateBase(document), { excluded, untrackedBase: candidateUntrackedBase(document) });
  const withheld = scmFor(root).withheld().filter((path) => reservationCovers(reservation, path));
  // Todo commiteado: la entrega es un rango y su identidad, la del commit.
  const committed = changes.paths.length > 0 && !changes.uncommitted.length && changes.head !== changes.base;
  const measured = await deliveryWeight(root, changes.base, changes.paths);
  const diff = {
    mode: committed ? "commit-range" : "working-tree",
    base: changes.base,
    head: committed ? changes.head : null,
    changed_paths: changes.paths,
    excluded_cli_input_paths: excluded.filter((path) => reservationCovers(reservation, path)),
    stat: measured.stat,
    ...(changes.without_before ? { without_before: changes.without_before } : {}),
    // Un ejemplo con una clave dentro no se mide ni se guarda (AM2, 1.8.2): quien entrega es quien puede quitarla.
    ...(withheld.length ? { withheld } : {}),
  };
  // El peso de la entrega (T1, 22.8.0): lo que pesaba y pesa cada ruta, y si un archivo pesado creció.
  const settings = await readStructureSettings(root);
  const weight = measured.files.map((file) => ({ ...file, ...(grewHeavy(file, settings) ? { grew_heavy: true } : {}) }));
  const guarded = await guardedScope(root, document.unit_id, scope);
  return { diff, weight, verification: verifyDiffScope(changes.paths, { ...guarded, write_paths: reservation.patterns }, { created: createdPathsOf({ weight }) }) };
}

/** Lo que una entrega creó (T1, 22.8.0): no cuenta en `max_files_changed`. Una entrega anterior sin peso no creó nada que descontar. */
function createdPathsOf(delivery) {
  return (delivery?.weight ?? []).filter((file) => file.status === "created").map((file) => file.path);
}

/** Lo que el historial dice de una entrega que hizo crecer archivos pesados: la medida que leen C1 y E1. */
function heavyGrowthEvidence(weight) {
  return weight.filter((file) => file.grew_heavy)
    .map((file) => t`peso: ${file.path} creció de ${file.lines_before ?? 0} a ${file.lines_after} líneas, por encima del umbral del proyecto`);
}

function scopeConstraint(scope) {
  return `write_paths: ${scope.write_paths.join(", ")}; forbidden_paths: ${scope.forbidden_paths.join(", ") || t("(ninguna)")}; `
    + `max_files_changed: ${scope.max_files_changed}`;
}

/**
 * Informe de auditoría pre-construido para una violación de alcance.
 *
 * Se arma aquí, con el diff delante, para que el auditor pueda emitir el FAIL
 * sin ejecutar nada: gastar el comando de aceptación sobre un diff que ya
 * incumple el contrato mide otra cosa y encima da un veredicto ambiguo si pasa.
 */
function scopeFailures(verification, changes, scope, scm) {
  const since = changes.base ? t`desde ${changes.base.slice(0, 12)}` : t("sin base");
  const evidence = t`candidato ${since} con ${verification.changed_count} ruta(s): ${changes.paths.join(", ") || t("(ninguna)")}`;
  const constraint = scopeConstraint(scope);
  // Revertir es volver a la base del candidato: lo que sólo deshace la última ronda deja el cambio en el candidato.
  const revert = (path) => (changes.base
    ? t`revierte ${path} a su contenido en la base del candidato (${scm.restoreHint(path, changes.base)}; si no existía, bórralo)`
    : t`revierte ${path}`);
  return verification.violations.map((violation) => ({
    check: t`alcance declarado de la unit (${violation.kind})`,
    cause: "scope",
    expected: violation.expected,
    observed: violation.observed,
    evidence,
    constraint,
    recommendation: violation.kind === "max-files-changed"
      ? t`reduce el cambio a ${scope.max_files_changed} archivo(s) o divide la unit; no amplíes el alcance por tu cuenta`
      : t(p`${revert(violation.path)} y aplica el cambio dentro de write_paths (${scope.write_paths.join(", ")}); `,
        "si tocarlo es imprescindible, pide ampliación explícita del alcance al orquestador"),
    detail: violation.detail,
  }));
}

function assertDeveloperResponse(response) {
  if (!response || typeof response !== "object" || Array.isArray(response)) {
    throw new Error(t("CODE-DEVELOPER-RESPONSE-INCOMPLETE: falta la respuesta del implementador"));
  }
  if (!usefulText(response.summary, 12)) throw new Error(t("CODE-DEVELOPER-RESPONSE-INCOMPLETE: falta summary"));
  if (!Array.isArray(response.files_changed) || response.files_changed.some((entry) => typeof entry !== "string" || !entry.trim())) {
    throw new Error(t("CODE-DEVELOPER-RESPONSE-INCOMPLETE: falta files_changed"));
  }
  if (!Array.isArray(response.assumptions) || response.assumptions.some((entry) => typeof entry !== "string" || !entry.trim())) {
    throw new Error(t("CODE-DEVELOPER-RESPONSE-INCOMPLETE: falta assumptions"));
  }
  // Pueden faltar si `code:run:try` corrió sobre esta misma entrega: lo comprueba `recordDeveloperRound` (EF1, 1.3.0).
  if (response.direct_tests !== undefined && !Array.isArray(response.direct_tests)) {
    throw new Error(t("CODE-DEVELOPER-DIRECT-TESTS-REQUIRED: direct_tests es una lista de pruebas con resultados reales"));
  }
  const directTests = (response.direct_tests ?? []).map((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)
      || !usefulText(entry.command, 1) || !Number.isInteger(entry.exit_code)
      || typeof entry.stdout !== "string" || typeof entry.stderr !== "string") {
      throw new Error(t`CODE-DEVELOPER-DIRECT-TEST-INVALID: direct_tests[${index}] requiere command, exit_code, stdout y stderr`);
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
    extensions: deliveryExtensions(response.extensions),
  };
}

/**
 * Por qué la entrega tocó cada ruta fuera del write-set (L1, 9.0.0):
 * `[{ path, reason }]`, opcional. Las exige `explainExtensions` para las
 * extensiones que entran en el candidato.
 */
function deliveryExtensions(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw usageError(t("CODE-DELIVERY-EXTENSIONS-INVALID: extensions debe ser una lista de { path, reason }"));
  return value.map((entry, index) => {
    if (!entry || typeof entry !== "object" || !usefulText(entry.path, 1) || !usefulText(entry.reason, 12)) {
      throw new Error(t`CODE-DELIVERY-EXTENSIONS-INVALID: extensions[${index}] requiere path y reason (por qué la unit necesitaba esa ruta)`);
    }
    return { path: safeRelativePath(entry.path.trim().replaceAll("\\", "/"), `extensions[${index}].path`), reason: redactSecrets(entry.reason.trim()) };
  });
}

/**
 * Identidad del candidato que el developer entregó. Para un rango Git se
 * conserva commit+tree; para un árbol sin commit se firma cada ruta cambiada.
 * Un SHA de HEAD por sí solo no representa cambios sin commitear.
 */
async function developerCandidate(root, diff) {
  const scm = scmFor(root);
  // El candidato se mide contra lo que congeló la CLI (I2, 21.1.0), no contra una cabeza movida por fuera.
  await scm.verify();
  if (diff.mode === "commit-range") {
    return { mode: "git", ...await scm.candidate(diff.head) };
  }
  const files = await contentFingerprint(root, diff.changed_paths);
  const base = await scm.candidate();
  const body = { base, files };
  return { mode: "working-tree", base, files, tree_sha256: sha256(body) };
}

export async function recordDeveloperRound({ project = ".", id, agentId, claimId, delegationId, model = null, response,
  cliInputPaths: inputPaths = [] } = {}) {
  if (!usefulText(agentId, 1)) throw new Error(t("CODE-DEVELOPER-RESPONSE-INCOMPLETE: falta agent_id"));
  const normalized = assertDeveloperResponse(response);
  const document = await mutateRun(project, id, async ({ root, paths, document, log }) => {
    assertState(document, "DEVELOPING", "recordDeveloperRound");
    const { item } = await getWorkItem(root, document.unit_id);
    const actor = await requireRoundActor(paths, { unitId: document.unit_id, agentId, role: item.assigned_role, claimId, delegationId, assignedRole: item.assigned_role });
    // El prompt se re-renderiza aquí porque es una función determinista del
    // documento: persistirlo en `developerBrief` obligaría a escribir el run
    // sólo para leerlo, y dejaría un prompt guardado que nadie llegó a usar.
    const { prompt } = await buildBrief(root, document);
    const unchanged = await reserveDelivery(root, document, document.unit.scope,
      [...normalized.extensions.map((entry) => entry.path), ...normalized.files_changed], { agentId, inputPaths });
    const { diff, weight, verification } = await measureDelivery(root, document, document.unit.scope, inputPaths);
    const extensions = await explainedExtensions(root, document.unit_id, diff, normalized.extensions, agentId);
    const interfaces = deliveryStamps(await unitInterfacesNow(root, document.unit_id), { opened: document.interfaces, acknowledged: response.interfaces,
      briefCommand: briefOf(item.assigned_role, document.unit_id) });
    const deliveryCandidate = await developerCandidate(root, diff);
    // La aceptación que el developer corrió con Nilo sobre esta misma entrega es evidencia real (EF1, 1.3.0).
    const verified = verifiedTry(document, deliveryCandidate);
    if (!verified && !normalized.direct_tests.length) {
      throw new Error(t("CODE-DEVELOPER-DIRECT-TESTS-REQUIRED: falta direct_tests con resultados reales; o corre la aceptación con ",
        p`nilo code:run:try --id ${document.unit_id} sin cambiar nada después y entra sola como verificada`));
    }
    const delivered = verified ? { ...normalized, direct_tests: [verified, ...normalized.direct_tests] } : normalized;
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
        response: delivered,
        diff,
        candidate: deliveryCandidate,
        // El alcance se aplica al candidato, no a la ronda (#65): lo que se midió y desde dónde.
        scope_base: diff.base,
        scope_paths: diff.changed_paths,
        weight,
        ...(extensions.length ? { extensions } : {}),
        // Dice que las cambió y están como en la base, o git las ignora: no van en la entrega, y se le dice (AM1, 1.8.2).
        ...(unchanged.length ? { declared_unchanged: unchanged } : {}),
        ...(interfaces.length ? { interfaces } : {}),
        scope_verification: verification,
        recorded_at: new Date().toISOString(),
        ...runtimeTiming(response.started_at ?? openedAt, response.finished_at ?? new Date().toISOString()),
      },
      audit: null,
    };
    if (!verification.ok) {
      round.pending_scope_failure = { reason: "scope", failures: scopeFailures(verification, { base: diff.base, paths: diff.changed_paths }, document.unit.scope, scmFor(root)) };
    }
    document.rounds.push(round);
    applyTransition(document, "develop", { actor: agentId, reason: verification.ok ? t("entrega dentro del alcance") : t("entrega fuera del alcance") });
    log({ event: "developer-round", agent: item.assigned_role, agentId, model, result: verification.ok ? "IN-SCOPE" : "SCOPE-VIOLATION" });
    await recordDeveloperHistory(root, document, actor, item.assigned_role,
      [t`code-run ${document.run_id}: entrega de ronda ${document.round} lista para auditoría`, ...heavyGrowthEvidence(weight)]);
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

/**
 * Identidad de la entrega que se está auditando.
 *
 * `auditBlock` lee el documento, resuelve el objetivo y ejecuta el comando de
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
  if (!identity) return t("ninguna entrega pendiente de auditar");
  const what = identity.kind === "debug"
    ? t`ronda ${identity.round}, vuelta ${identity.index} del debugger`
    : t`ronda ${identity.index} del implementador`;
  return t`run ${identity.run_id}, ${what} (registrada ${identity.recorded_at})`;
}

export function assertCheckCoverage(checks, checkResults) {
  if (!Array.isArray(checkResults)) throw new Error(t("CODE-AUDIT-CHECKS-INCOMPLETE: falta la lista de resultados"));
  const problems = [];
  const seen = checkResults.map((entry) => (typeof entry?.check === "string" ? entry.check.trim() : ""));
  for (const check of checks) {
    const times = seen.filter((value) => value === check).length;
    if (times === 0) problems.push(t`falta ${check}`);
    if (times > 1) problems.push(t`sobra ${check}`);
  }
  for (const value of new Set(seen)) if (!checks.includes(value)) problems.push(t`sobra ${value || t("(check sin nombre)")}`);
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
        if (!usefulText(detail[field], 12)) throw new Error(t`CODE-AUDIT-REPORT-VAGUE: ${check}: falta ${field}`);
      }
      if (EMPTY_RECOMMENDATION.test(detail.recommendation)) {
        throw new Error(t`CODE-AUDIT-REPORT-VAGUE: ${check}: recommendation no dice qué cambiar`);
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
          throw new Error(t`CODE-AUDIT-REPORT-VAGUE: ${check}: un PASS también necesita ${field}`);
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
  const evidence = tailOf(command.stderr) || tailOf(command.stdout) || t("el comando no emitió salida");
  return {
    check: t`comando de aceptación ${unit.acceptance.test_command}`,
    cause: command.cause,
    expected: t`exit code 0 al ejecutar ${unit.acceptance.test_command}`,
    observed: t`exit code ${command.exit_code} al ejecutar ${unit.acceptance.test_command}: ${evidence}`,
    evidence: t`últimas líneas de la salida: ${evidence}` + outputPlace(command),
    constraint: t`acceptance.test_command declarado por la unit ${unit.id}: ${unit.acceptance.test_command}`,
    recommendation: t`reproduce ${unit.acceptance.test_command} en local y corrige lo que señala esa salida antes de volver a entregar`,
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
  // Una ejecución de `code:run:try` no es una declaración: la corrió el arnés (EF1, 1.3.0).
  const declared = (entry?.developer?.response?.direct_tests ?? []).filter((test) => !test.verified_by_harness);
  const wanted = unit.acceptance.test_command.trim();
  return declared
    .filter((test) => test.command.trim() === wanted && test.exit_code !== command.exit_code)
    .map((test) => ({
      command: test.command,
      declared_exit_code: test.exit_code,
      observed_exit_code: command.exit_code,
      detail: t`el implementador declaró exit code ${test.exit_code} para ${test.command} y la ejecución real dio ${command.exit_code}`,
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
 * Un fallo que nadie ha declarado como defecto del candidato no es un defecto
 * del candidato: sin esta regla, en el ciclo -que es donde se gastan las
 * rondas- un FAIL se sostenía con cinco campos de texto y nada más.
 */
async function openDirectCandidate(root, unitId) {
  const findings = await listFindings(root, unitId).catch(() => []);
  const head = await scmFor(root).candidate();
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

/**
 * Un comando de la unit por su carril (la aceptación o una validación del
 * proyecto), con su resultado normalizado. Una sola vía para los dos: `runCommand`
 * sustituye la ejecución en las pruebas. `tree` es dónde corre (por defecto la
 * raíz): el árbol aislado de un bloque (S1, 20.1.0).
 */
async function runUnitCommand({ root, workItemId, command, cwd = ".", label = "acceptance", runCommand, claimId, owner, tree = null, against = "candidate", category = null, outputSlot = null }) {
  const parsed = parseCommand(command);
  const argv = [parsed.executable, ...parsed.args];
  // Antes de probar: si lo instalado no es lo del lockfile, el resultado lo dice (H3, 9.0.0).
  const drift = await dependencyDrift(root, cwd);
  let result;
  let authorizationMode = null;
  let executionRunId = null;
  const invokedAt = new Date().toISOString();
  try {
    if (typeof runCommand === "function") {
      result = await runCommand({ root, command, argv, cwd, tree, against, label });
    } else {
      // Sin el claim de la unit, el rechazo de la política se propaga tal cual.
      const run = await runUnitLocalOperation({ project: root, workItemId, command, cwd, label, claimId, owner, tree });
      result = { ...run.result, whole: run.whole };
      authorizationMode = run.authorization.mode;
      executionRunId = run.run_id;
    }
  } catch (error) {
    await recordStage(root, { id: `command:${randomUUID()}`, kind: "test", source: "code-command", unit: workItemId,
      started_at: invokedAt, ended_at: new Date().toISOString(), outcome: "FAILED", label });
    throw error;
  }
  const startedAt = result?.started_at ?? invokedAt;
  const finishedAt = result?.finished_at ?? new Date().toISOString();
  await recordStage(root, { id: `command:${executionRunId ?? randomUUID()}`, kind: "test", source: "code-command", unit: workItemId,
    started_at: startedAt, ended_at: finishedAt, outcome: result?.exit_code === 0 ? "COMPLETED" : "FAILED", label });
  const exitCode = Number.isInteger(result?.exit_code) ? result.exit_code : -1;
  const [stdout, stderr] = [result?.stdout ?? "", result?.stderr ?? ""];
  // Lo que falla se puede leer entero (AM3, 1.8.2): el registro lleva el final y dice dónde está lo demás.
  const whole = result?.whole ?? [stdout, stderr].filter(Boolean).join("\n");
  const outputFile = await saveCommandOutput(root, { unitId: workItemId, label, slot: outputSlot, text: exitCode === 0 ? null : redactSecrets(whole) });
  return {
    command,
    ...(cwd !== "." ? { cwd } : {}),
    argv,
    exit_code: exitCode,
    // Por qué falló, dicho por quien lo corrió (FC1, 1.6.1): no arrancó, o qué comprobaba.
    ...(exitCode === 0 ? {} : { cause: await commandCause({ argv, exit_code: exitCode, started: result?.started, timed_out: result?.timed_out }, { cwd: join(tree ?? root, cwd), category }) }),
    ...(result?.timed_out ? { timed_out: true } : {}),
    // Lo que el comando dejó en marcha y Nilo cerró al terminar (RC1, 1.8.0).
    ...(result?.closed?.length ? { closed: result.closed } : {}),
    stdout: clip(redactSecrets(stdout)),
    stderr: clip(redactSecrets(stderr)),
    ...(whole.length > clip(stdout).length + clip(stderr).length + 1 ? { output_truncated: true } : {}),
    ...(outputFile ? { output_file: outputFile } : {}),
    ...runtimeTiming(startedAt, finishedAt),
    enforcement: result?.enforcement ?? null,
    ...(authorizationMode ? { authorization_mode: authorizationMode } : {}),
    ...(executionRunId ? { execution_run_id: executionRunId } : {}),
    ...(drift.length ? { dependency_drift: drift } : {}),
  };
}

/** La deriva de dependencias de los comandos que fallaron: con ella, el fallo no es del candidato. */
export function failedCommandDrift(commands) {
  const drift = commands.filter((command) => command && command.exit_code !== 0).flatMap((command) => command.dependency_drift ?? []);
  return [...new Map(drift.map((entry) => [`${entry.directory}:${entry.lockfile}`, entry])).values()];
}

async function runAcceptanceCommand({ unit, ...options }) {
  const command = await runUnitCommand({ ...options, command: unit.acceptance.test_command });
  // La evidencia visual corresponde al candidato; una comparación con la base
  // sigue midiendo su comando sin exigir capturas de un diseño anterior.
  if (options.against === "base") return command;
  const { item } = await getWorkItem(options.root, options.workItemId);
  const visual = await captureVisualEvidence(options.root, item, unit, { tree: options.tree });
  return visual ? { ...command, visual_evidence: visual } : command;
}

/** Escribe `bytes` en `target`, o lo quita si son null (el archivo no existía). */
async function placeContent(target, bytes) {
  if (bytes === null) { await rm(target, { force: true }); return; }
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, bytes);
}

/**
 * La aceptación sobre la base (F1, 22.8.0; BA1): en el mismo
 * árbol aislado del bloque, lo que la entrega cambió vuelve a su contenido en la
 * base del candidato, corre `run` y lo de la entrega vuelve a su sitio. Si la
 * base no guarda el contenido de algo que cambió (una instantánea sin git que
 * sólo guarda su hash), no se puede probar sobre ella y se dice.
 */
/**
 * Por qué no se puede volver a la base de `paths`, o null (BA1; RN1, 1.8.2): no guarda el contenido de algo que existía, o no
 * se sabe si existía. Tomar lo segundo por «no existía» quitaba los ficheros, la prueba fallaba porque no estaban y un
 * defecto de la entrega pasaba por anterior a ella.
 */
function baseGap({ root, base, paths, untracked, reservation }) {
  const scm = scmFor(root);
  if (!base) return null;
  const [unknown] = reservedWithoutBefore(scm, reservation, base, paths);
  if (unknown) return t`la base ${String(base).slice(0, 12)} no dice qué había en ${unknown}, un repositorio que entonces no tenía historia o no existía`;
  const missing = paths.find((path) => path in untracked || (scm.contentId(base, path) !== null && scm.blobAt(base, path) === null));
  return missing ? t`la base ${String(base).slice(0, 12)} no guarda el contenido de ${missing}` : null;
}

async function onBaseContent({ tree, run, ...asked }) {
  const { root, base, paths } = asked;
  const scm = scmFor(root);
  const gap = baseGap(asked);
  if (gap) throw new Error(t`ACCEPTANCE-BASE-UNAVAILABLE: ${gap}; la aceptación no se puede comparar sobre ella`);
  const restored = [];
  for (const path of paths) {
    const existed = Boolean(base) && scm.contentId(base, path) !== null;
    restored.push({ path, base: existed ? scm.blobAt(base, path) : null });
  }
  const saved = [];
  try {
    for (const { path, base: bytes } of restored) {
      const target = join(tree, path);
      saved.push({ target, bytes: await readFile(target).catch(() => null) });
      await placeContent(target, bytes);
    }
    return await run();
  } finally {
    for (const { target, bytes } of saved.reverse()) await placeContent(target, bytes);
  }
}

/** El fallo de una reorganización cuya aceptación no pasa en la base: no puede probar que conserva nada. */
function refactorBaseFailure(command, unit) {
  const output = (command.stderr || command.stdout || "").trim().split("\n").slice(-3).join(" | ").slice(0, 400);
  return { check: t("la reorganización conserva el comportamiento (REFACTOR-BASE-RED)"), cause: "refactor-base",
    expected: t`${unit.acceptance.test_command} termina con exit 0 en la base del candidato, antes de la reorganización`,
    observed: t`en la base terminó con exit ${command.exit_code}${output ? `: ${output}` : ""}`,
    evidence: t("aceptación ejecutada por Nilo sobre la base del candidato, en el árbol aislado del bloque") + outputPlace(command),
    constraint: t("una unit intent refactor prueba que conserva el comportamiento pasando su aceptación en la base y en el candidato"),
    recommendation: t("la aceptación tiene que pasar antes de reorganizar: si la base está rota, arréglala en una unit change previa; ",
      "si la prueba es nueva, va en una unit change, no en la reorganización") };
}

/**
 * Las validaciones del proyecto de una auditoría (H2, 9.0.0), cada una una vez,
 * por el carril de `unitId`: la unit auditada o, en un bloque, una de las suyas.
 */
export async function runAuditSuite({ root, unitId, validations, runCommand, claimId, owner, tree = null }) {
  const results = [];
  for (const validation of validations) {
    const result = await runUnitCommand({ root, workItemId: unitId, command: validation.command, cwd: validation.cwd,
      label: `validation:${validation.id}`, category: validation.category, runCommand, claimId, owner, tree });
    results.push({ id: validation.id, category: validation.category, units: validation.units, ...result });
  }
  return results;
}

/** El fallo de una validación del proyecto, como lo lee el developer que lo corrige. */
function suiteFailure(result, recommendation) {
  return { check: t`validación ${result.id} (${result.category}) del proyecto`, cause: result.cause, expected: t`${result.command} termina con exit 0`,
    observed: `exit ${result.exit_code}: ${(result.stderr || result.stdout || "").trim().split("\n").slice(-3).join(" | ").slice(0, 400)}`,
    evidence: t`validación ejecutada por Nilo: ${result.command}` + outputPlace(result),
    recommendation };
}

/**
 * Un veredicto que la suite del proyecto reprueba (H2, 9.0.0): sus fallos se
 * suman a los de la entrega. Es la vía del culpable que nombró el debugger en
 * un bloque.
 */
export function withSuiteFailures(document, judgement, results, recommendation) {
  const failed = results.filter((result) => result.exit_code !== 0);
  return withFailedCommands(document, judgement, failed, failed.map((result) => suiteFailure(result, recommendation)));
}

/**
 * Una violación del contrato de arquitectura (A4, 22.8.0): es un fallo directo
 * del candidato, sea cual sea su riesgo. `results` es la comprobación que falló
 * (vacía si lo que reprueba es que el registro de lo existente creció).
 */
export function withArchitectureFailures(document, judgement, results, failures) {
  return withFailedCommands(document, judgement, results, failures);
}

/**
 * La prueba que junta los dos lados de una interfaz (CT2, 1.8.0) no pasó, o no se
 * pudo correr porque el otro lado no está en esta máquina (`unjudgeable`): lo
 * primero reprueba la entrega y lo segundo la deja sin juzgar, sin gastar ronda.
 */
export function withInterfaceCheck(document, judgement, results, failure, { unjudgeable = false } = {}) {
  return withFailedCommands(document, judgement, results, [failure], { unjudgeable });
}

/**
 * Un PASS cuyo commit rechaza un hook de git (U2, 9.0.0): es un FAIL de la unit,
 * con la salida del hook como lo observado. Un commit sin nada que guardar no llega
 * aquí desde 1.8.0 (NV1); `commit-empty` queda para leer lo ya registrado.
 */
export function withCommitRejection(document, judgement, result) {
  const output = (result.stderr || result.stdout || "").trim();
  return withFailedCommands(document, judgement, [result], [{ check: t("commit de la unit"), cause: "commit-rejected",
    expected: t("el commit de lo que cubre su reserva pasa los hooks de git del proyecto"),
    observed: `exit ${result.exit_code}: ${output.split("\n").slice(-12).join("\n").slice(0, 2000)}`,
    recommendation: t("corrige lo que el hook rechaza dentro de tu reserva y vuelve a entregar; no lo saltes (--no-verify)") }]);
}

/**
 * Los fallos de comandos que no son la aceptación se suman a los de la entrega,
 * y la clase y la recuperación se recalculan con las mismas reglas de
 * `judgeDelivery`.
 */
function withFailedCommands(document, judgement, failed, added, { unjudgeable = false } = {}) {
  if (!failed.length && !added.length) return judgement;
  const failures = [...judgement.failures, ...added];
  const commands = [...judgement.commands, ...failed];
  const drift = failedCommandDrift(commands);
  const blocked = unjudgeable || drift.length > 0 || judgement.acceptanceComparison?.status === "INESTABLE" || isInfrastructureOrBindingFailure(failures, commands);
  const result = blocked ? "BLOCKED" : "FAIL";
  const classification = classifyAudit({ result, blocked, failures, commands, verification: judgement.verification,
    pendingScopeFailure: false, declared: null,
    dependencyDrift: drift, acceptanceComparison: judgement.acceptanceComparison });
  const recovery = withRemedies(recoveryFor(classification, { round: document.round,
    maxRounds: document.max_rounds, scopeOk: judgement.verification.ok }), drift);
  return { ...judgement, result, blocked, failures, commands, classification, recovery, dependencyDrift: drift };
}

/** La recuperación con los comandos que la arreglan, si un diagnóstico los sabe. */
function withRemedies(recovery, diagnostics) {
  const commands = [...new Set(diagnostics.map((entry) => entry.command).filter(Boolean))];
  return recovery && commands.length ? { ...recovery, commands } : recovery;
}

function hypothesesFrom(document) {
  const rounds = document.rounds.filter((round) => round.audit);
  if (rounds.length < 2) return [];
  const derivedFrom = rounds.map((round) => `round-${round.round}`);
  const hypotheses = [];

  const names = [...new Set(rounds.flatMap((round) => round.audit.failures.map((failure) => failure.check)))];
  for (const name of names) {
    const failures = rounds.map((round) => round.audit.failures.find((failure) => failure.check === name));
    if (failures.some((failure) => !failure)) continue;
    hypotheses.push({
      statement: t`El check "${name}" falló en las ${rounds.length} rondas: ninguna implementación tocó su causa.`,
      derived_from: derivedFrom,
      evidence: failures.map((failure, index) => `round-${rounds[index].round}: ${failure.observed}`),
    });
    const observed = failures.map((failure) => failure.observed);
    if (new Set(observed).size === 1) {
      hypotheses.push({
        statement: t`El observado de "${name}" no cambió entre rondas: el síntoma medido es idéntico, así que el cambio aplicado no lo alcanza.`,
        derived_from: derivedFrom,
        evidence: [observed[0]],
      });
    }
  }

  // La aceptación del candidato va primero; al final puede estar su base o una validación del proyecto.
  const exitCodes = rounds.map((round) => round.audit.commands[0]?.exit_code).filter((code) => Number.isInteger(code));
  if (exitCodes.length === rounds.length && new Set(exitCodes).size === 1 && exitCodes[0] !== 0) {
    hypotheses.push({
      statement: t`El comando de aceptación terminó siempre con exit code ${exitCodes[0]}: el fallo es estable, no intermitente.`,
      derived_from: derivedFrom,
      evidence: rounds.map((round) => `round-${round.round}: ${round.audit.commands[0].command} -> ${round.audit.commands[0].exit_code}`),
    });
  }

  const kinds = rounds.map((round) => new Set(round.audit.scope_verification.violations.map((violation) => violation.kind)));
  for (const kind of new Set(kinds.flatMap((set) => [...set]))) {
    if (!kinds.every((set) => set.has(kind))) continue;
    hypotheses.push({
      statement: t`La violación de alcance "${kind}" se repitió en todas las rondas: el implementador no acepta el write-set declarado o el write-set no cubre el cambio necesario.`,
      derived_from: derivedFrom,
      evidence: rounds.map((round) => `round-${round.round}: ${round.audit.scope_verification.violations.filter((violation) => violation.kind === kind).map((violation) => violation.observed).join(", ")}`),
    });
  }
  return hypotheses;
}

/**
 * El dossier de la escalación: lo que necesita el debugger y, si el run termina
 * sin arreglo, el planner (N1, 9.0.0). Lleva cada auditoría, la de las rondas y
 * la de las vueltas del debugger, y cada diagnóstico.
 */
function buildEscalation(document) {
  const { unit } = document;
  return {
    created_at: new Date().toISOString(),
    unit,
    audit_reports: [
      ...document.rounds.map(auditReportOf),
      ...document.debug_rounds.map((entry) => (entry.audit ? { ...auditReportOf({ ...entry, round: entry.round ?? document.round }), debug: entry.index } : null)),
    ].filter(Boolean),
    diffs: document.rounds.map((round) => ({ round: round.round, ...round.developer.diff })),
    diagnoses: document.debug_rounds.map(({ index, agent_id: agentId, diagnosis, outcome }) => ({ index, agent_id: agentId, diagnosis, outcome })),
    hypotheses: hypothesesFrom(document),
    constraints: [
      `write_paths: ${unit.scope.write_paths.join(", ")}`,
      `forbidden_paths: ${unit.scope.forbidden_paths.join(", ") || t("(ninguna)")}`,
      `max_files_changed: ${unit.scope.max_files_changed}`,
      ...unit.implementation_guidance.forbidden.map((entry) => t`prohibido: ${entry}`),
      ...unit.contract.invariants.map((entry) => `invariante: ${entry}`),
    ],
    scope_authorization: null,
  };
}

/**
 * Anota sobre la entrega que juzgó el PASS lo que pasó después: en un bloque,
 * su commit. Sólo si el PASS sigue siendo ése.
 */
export async function annotatePass({ project, id, recordedAt, annotation }) {
  return mutateRun(project, id, async ({ document: current }) => {
    const target = auditTarget(current).entry;
    if (target?.audit && target.audit.recorded_at === recordedAt) Object.assign(target.audit, annotation);
    return current;
  });
}

/**
 * Los checks de una entrega que cierra su aceptación (A1, 20.0.0): cada check
 * del contrato se juzga con la ejecución real de `acceptance.test_command`, sin
 * un auditor que declare lo que observó.
 */
function acceptanceChecks(unit, command, { preexisting = false } = {}) {
  // Se acepta la entrega, conservando el rojo medido: el fallo previo tiene su seguimiento.
  const passed = command.exit_code === 0 || preexisting;
  const ran = command.command ?? unit.acceptance.test_command;
  const output = (command.stderr || command.stdout || "").trim().split("\n").slice(-3).join(" | ").slice(0, 400);
  return unit.acceptance.checks.map((check) => ({ check, status: passed ? "PASS" : "FAIL",
    expected: t`${ran} termina con exit 0`,
    observed: t`${ran} terminó con exit ${command.exit_code}${output ? `: ${output}` : t(" y sin salida")}`
      + (preexisting ? t("; PREEXISTENTE: el mismo comando falla también sobre la base") : ""),
    evidence: preexisting ? t("audit.commands: candidato, repetición y base; audit.acceptance_comparison") : t`aceptación ejecutada por Nilo en el host: ${ran}` + outputPlace(command),
    ...(passed ? {} : { constraint: t`acceptance.test_command del contrato: ${unit.acceptance.test_command}`,
      recommendation: t`corrige lo que hace fallar ${unit.acceptance.test_command} y vuelve a entregar` }) }));
}

/** Una entrega hecha contra los campos de antes de una interfaz: qué cambió y dónde está lo de ahora. */
function interfaceFailure(entry, unitId) {
  return { check: t`interfaz ${entry.id}`, cause: "interface-changed", expected: t`la entrega hecha contra ${interfaceMark(entry)}`,
    observed: t("se entregó contra otros campos: la interfaz se declaró o cambió después"),
    evidence: t`interfaces del árbol de la initiative y de la entrega de ${unitId}`,
    constraint: t("los dos lados de una interfaz trabajan contra los mismos campos"),
    recommendation: t`ajusta tu lado a los campos de ahora, que están en «Lo que te pasas con otras units» de tu brief, y vuelve a entregar` };
}

/**
 * El veredicto sobre la entrega que el run espera auditar, sin escribir nada:
 * alcance, checks del auditor, aceptación ejecutada, clase y recuperación.
 * Sin `checkResults` (`null`) la juzga su aceptación sola (A1, 20.0.0).
 *
 * Se calcula fuera del lock porque la aceptación puede tardar minutos, y por
 * eso lleva la identidad de la entrega (`audited`): `recordJudgement` sólo la
 * escribe si sigue siendo la activa.
 */
export async function judgeDelivery({ root, id, document, agentId, claimId, checkResults, runCommand, tree = null }) {
  assertState(document, "AUDITING", "auditBlock");
  const byAcceptance = checkResults === null;
  const { checks: declaredChecks, findings: findingChecks } = byAcceptance ? { checks: [], findings: [] } : splitFindingChecks(checkResults);
  await assertFindingChecks(root, id, findingChecks);
  const target = auditTarget(document);
  if (!target.entry) throw new Error(t`CODE-RUN-ROUND-MISSING: ${id} no tiene ronda que auditar`);
  // Se captura antes de ejecutar nada: es la entrega sobre la que va a valer el
  // veredicto, y dentro del lock se comprueba que sigue siendo la activa.
  const audited = roundIdentity(document, target);
  const { unit } = document;
  const scope = await guardedScope(root, id, deliveryScope(unit, target.entry));
  const delivery = target.kind === "debug" ? target.entry : target.entry.developer;
  // Lo que es de la entrega es lo que registró, medido sobre la reserva de la unit (L2, 9.0.0).
  const changes = { base: delivery.scope_base ?? delivery.diff?.base ?? null, paths: deliveredPathsOf(delivery) };
  // Defensa en profundidad: el alcance se vuelve a medir contra esa entrega y
  // contra la reserva de ahora, no contra lo que declare el auditor.
  const reservation = await unitReservation(root, id, scope.write_paths);
  const verification = verifyDiffScope(changes.paths, { ...scope, write_paths: reservation.patterns }, { created: createdPathsOf(delivery) });

  // Lo que se pasa con otra unit cambió después de entregar (CT1, 1.8.0): no hay nada que juzgar.
  const outdated = changedInterfaces(await unitInterfacesNow(root, id), delivery.interfaces);

  let checks = [];
  let failures = [];
  let commands = [];
  let declaredClass = null;
  let acceptanceComparison = null;
  // Una reorganización corre su aceptación primero en la base y después en el
  // candidato, en el mismo árbol aislado del bloque (F1, 22.8.0). Sin árbol (la
  // prueba previa del developer) no hay dónde volver a la base sin tocar el proyecto.
  const refactor = unit.intent === "refactor" && Boolean(tree);
  const accept = async () => {
    const run = (options = {}) => runAcceptanceCommand({ root, workItemId: id, unit, runCommand, claimId, owner: agentId, tree, ...options });
    const against = { root, base: changes.base, paths: changes.paths, untracked: candidateUntrackedBase(document), reservation };
    const base = () => onBaseContent({ ...against, tree,
      run: () => run({ label: "acceptance:base", against: "base" }) });
    let onBase = refactor ? await base() : null;
    const candidate = await run();
    // Sin el contenido de la base (una instantánea que sólo guarda hashes) no hay con qué comparar: el fallo cuenta
    // como siempre y se dice. Una reorganización sí lo necesita, y su base ya lo exigió arriba.
    const gap = candidate.exit_code !== 0 && tree && !onBase ? baseGap(against) : null;
    if (gap) {
      acceptanceComparison = { status: "UNAVAILABLE", reason: t`${gap}; no se compara el fallo con ella` };
      return [candidate];
    }
    // Uno que no termina no se repite dos veces más: costaría otras tantas esperas enteras, y ya dice qué pasa (RC1, 1.8.0).
    if (candidate.timed_out) {
      acceptanceComparison = { status: "UNAVAILABLE", reason: t("el comando no terminó en su tiempo máximo; no se repite para compararlo con la base") };
      return onBase ? [candidate, { ...onBase, against: "base" }] : [candidate];
    }
    if (candidate.exit_code !== 0 && tree) {
      const repeated = await run({ label: "acceptance:repeat" });
      onBase ??= await base();
      acceptanceComparison = { status: classifyAcceptance(candidate, repeated, onBase), level: "command", base: changes.base,
        write_paths: scope.write_paths,
        scope_notice: t("se clasifica el comando completo; la aceptación puede abarcar más que el write-set de la unit") };
      return [candidate, { ...repeated, attempt: 2 }, { ...onBase, against: "base" }];
    }
    if (candidate.exit_code !== 0) acceptanceComparison = { status: "UNAVAILABLE", reason: t("sin árbol aislado no se compara con la base") };
    // El del candidato va primero: es el que decide la aceptación de siempre.
    return onBase ? [candidate, { ...onBase, against: "base" }] : [candidate];
  };
  const preexisting = () => !refactor && acceptanceComparison?.status === "PREEXISTENTE";
  const baseFailures = () => {
    const base = commands.find((command) => command.against === "base");
    return refactor && base?.exit_code !== undefined && base.exit_code !== 0 ? [refactorBaseFailure(base, unit)] : [];
  };
  // Un check reprobado: lo decidió la aceptación, con la causa de su comando, o el juicio del auditor.
  const failedChecks = (cause) => checks.filter((entry) => entry.status === "FAIL").map(({ status, ...rest }) => ({ ...rest, cause }));
  if (!verification.ok) {
    // El diff ya incumple el contrato: el veredicto no depende de la suite.
    failures = scopeFailures(verification, changes, scope, scmFor(root));
  } else if (outdated.length) {
    failures = outdated.map((entry) => interfaceFailure(entry, id));
  } else if (byAcceptance) {
    commands = await accept();
    checks = normalizeCheckResults(acceptanceChecks(unit, commands[0], { preexisting: preexisting() }));
    failures = [...baseFailures(), ...failedChecks(commands[0].cause)];
  } else {
    assertCheckCoverage(unit.acceptance.checks, declaredChecks);
    checks = normalizeCheckResults(declaredChecks);
    // Antes de gastar la suite: una clasificación que no se sostiene no debe
    // costar una ejecución.
    declaredClass = declaredFailureClass(declaredChecks);
    commands = await accept();
    failures = [...baseFailures(), ...failedChecks("criterion")];
    if (commands[0].exit_code !== 0 && !preexisting() && !failures.some((entry) => !entry.check.includes("REFACTOR-BASE-RED"))) failures.push(commandFailure(commands[0], unit));
  }
  const visual = commands[0]?.visual_evidence;
  if (visual?.status === "MISSING") {
    failures.push({ check: t("evidencia visual de la aceptación"), cause: "visual-evidence", expected: t("capturas, consola y peticiones fallidas disponibles para el auditor"),
      observed: visual.reason, evidence: `acceptance.visual_evidence: ${visual.directory ?? t("sin declarar")}`,
      constraint: t("una unit visual:true de riesgo high, critical o l5 entrega evidencia visual"),
      recommendation: t("configura la herramienta de pruebas del proyecto para dejar su evidencia en acceptance.visual_evidence y vuelve a correr la aceptación") });
  }
  // Un hallazgo directo abierto reprueba la entrega hasta que el auditor lo
  // verifica corregido en esta auditoría (U3, 9.0.0): el PASS lo resuelve.
  const verifiedFindings = [];
  for (const findingId of await openDirectFindings(root, id)) {
    const verdict = findingChecks.find((entry) => entry.finding === findingId);
    if (verdict?.status === "PASS") { verifiedFindings.push({ finding: findingId, observed: verdict.observed, evidence: verdict.evidence }); continue; }
    failures.push({ check: t`hallazgo ${findingId}`, cause: "finding", expected: t("el defecto que señala, corregido y verificado en la auditoría del bloque"),
      observed: verdict ? verdict.observed : t("sin verificar en esta auditoría"),
      recommendation: verdict ? t`corrige lo que señala ${findingId}: ${verdict.evidence}`
        : t`verifícalo con un check {"unit": "${id}", "finding": "${findingId}", "status": "PASS|FAIL", "observed": "...", "evidence": "..."}` });
  }
  const contradicted = contradictedDeclarations(target.entry, unit, commands[0]);
  const followUps = await registeredFollowUps(root, id);
  const passed = verification.ok && !failures.length && (commands[0]?.exit_code === 0 || preexisting());
  // Una aceptación que falla con lo instalado distinto del
  // lockfile no dice nada del candidato hasta instalar (H3, 9.0.0).
  const dependencyDrift = failedCommandDrift(commands);
  const blocked = dependencyDrift.length > 0 || (!passed && (acceptanceComparison?.status === "INESTABLE" || isInfrastructureOrBindingFailure(failures, commands)));
  const result = blocked ? "BLOCKED" : (passed ? "PASS" : "FAIL");
  const classification = classifyAudit({ result, blocked, failures, commands, verification,
    pendingScopeFailure: !verification.ok, declared: declaredClass, dependencyDrift, acceptanceComparison });
  // El presupuesto cuenta los FAIL de auditoría (N1, 9.0.0): tras una vuelta del
  // debugger se sigue midiendo con la ronda del run.
  // Una entrega que venció el plan no gasta ronda: el presupuesto cuenta lo que el implementador hizo mal.
  const returned = verification.ok && outdated.length > 0;
  const maxRounds = document.max_rounds + (returned ? 1 : 0);
  const recovery = withRemedies(recoveryFor(classification, { round: document.round, maxRounds, scopeOk: verification.ok }), dependencyDrift);

  // Una deuda con unit responsable no es un defecto de este candidato, y sin
  // embargo reprobar por ella consume una ronda y acerca la escalación sin que
  // nadie pueda arreglarlo desde aquí: el trabajo es de otra unit. Cuando el
  // auditor ya encauzó deuda y además reprueba, tiene que decir qué defecto de
  // ESTE candidato sostiene el FAIL. No se escribe nada: se registra el finding y se repite.
  if (result === "FAIL" && followUps.length && !(await openDirectCandidate(root, id))) {
    const encauzada = followUps.map((entry) => entry.finding_id + " -> " + entry.target_work_item_id).join(", ");
    throw new Error(t("CODE-AUDIT-FAIL-REQUIRES-DIRECT-CANDIDATE: esta unit ya tiene deuda encauzada en ")
      + encauzada + t(". Una deuda con unit responsable no reprueba este candidato. Si además hay un defecto ",
      "del candidato, regístralo con nilo finding:add --classification DIRECT-CANDIDATE y repite la ",
      "auditoría; si no lo hay, el criterio va en PASS y la deuda se queda donde está."));
  }
  // La suite del proyecto no es de la unit: corre una vez por bloque (`auditBlock`).
  return { audited, result, blocked, checks, failures, commands, verification, contradicted, followUps, classification, recovery,
    dependencyDrift, verifiedFindings, acceptanceComparison, ...(returned ? { returned: { max_rounds: maxRounds } } : {}),
    // Una reorganización muestra lo que pesaba y pesa (F1, 22.8.0): la evidencia de que redujo.
    ...(unit.intent === "refactor" ? { weight: delivery.weight ?? [] } : {}) };
}

/**
 * Los checks de una unit en la auditoría: los de su aceptación y los que
 * verifican sus hallazgos DIRECT-CANDIDATE abiertos (`finding`, U3 de 9.0.0).
 */
export function splitFindingChecks(checkResults) {
  if (!Array.isArray(checkResults)) return { checks: checkResults, findings: [] };
  return { checks: checkResults.filter((entry) => entry?.finding === undefined), findings: checkResults.filter((entry) => entry?.finding !== undefined) };
}

/** Un check de hallazgo nombra un DIRECT-CANDIDATE abierto de la unit, una vez, y sostiene su veredicto con lo observado. */
export async function assertFindingChecks(root, unitId, findingChecks) {
  const open = new Set(await openDirectFindings(root, unitId));
  const seen = new Set();
  const problems = [];
  for (const entry of findingChecks) {
    if (!open.has(entry.finding)) problems.push(t`${JSON.stringify(entry.finding)} no es un hallazgo DIRECT-CANDIDATE abierto de ${unitId}`);
    else if (seen.has(entry.finding)) problems.push(t`${entry.finding} tiene más de un check`);
    else if (!["PASS", "FAIL"].includes(entry.status)) problems.push(t`${entry.finding}: status es PASS o FAIL`);
    else if (!usefulText(entry.observed, 12) || !usefulText(entry.evidence, 12)) {
      problems.push(t`${entry.finding}: el veredicto sobre un hallazgo se sostiene con observed y evidence reales`);
    }
    seen.add(entry.finding);
  }
  if (problems.length) throw new Error(`CODE-AUDIT-FINDING-CHECK-INVALID: ${problems.join("; ")}`);
}

/**
 * Lo que impide que el PASS del auditor lleve la unit a DONE. Una L5
 * mitigation-retest no llega a DONE con él: espera su retest, y lo que exija
 * su cierre lo comprueba quien la cierre.
 */
export async function passBlockers(root, item, resolving = []) {
  if (item.risk === "l5" && item.security?.phase === "mitigation-retest") return [];
  return finishBlockers(root, item, await readHistory(root, item.id), "auditor", { resolving });
}

/**
 * Escribe el veredicto de `judgeDelivery` sobre la entrega que juzgó, con la
 * transición que decide su clase, y lo lleva al historial y a la unit.
 */
export async function recordJudgement({ project, id, agentId, claimId, delegationId, model, judgement, block = null, role = "auditor", sessionId = null }) {
  const { audited, result, blocked, checks, failures, commands, verification, contradicted, followUps, classification, recovery,
    dependencyDrift = [], verifiedFindings = [], weight = null, architecture = null, acceptanceComparison = null } = judgement;
  // En un bloque que no pasó entero, un PASS espera a sus hermanas sin moverse de
  // AUDITING: la siguiente auditoría del bloque lo vuelve a juzgar (#84).
  const held = Boolean(block?.hold) && (result === "PASS" || classification?.class === "INESTABLE");
  // Lo que `history` exigirá para cerrar la unit se comprueba antes de mover el
  // run: un PASS que no puede llevarla a DONE no se escribe a medias.
  if (result === "PASS" && !held) {
    const root = await resolveProject(project);
    const blockers = await passBlockers(root, (await getWorkItem(root, id)).item, verifiedFindings.map((entry) => entry.finding));
    if (blockers.length) throw new Error(t`${blockers.map((entry) => entry.message).join(" ")} No se escribió nada.`);
  }
  const documentAfterAudit = await mutateRun(project, id, async ({ root, paths, document: current, log }) => {
    assertState(current, "AUDITING", "auditBlock");
    const now = auditTarget(current);
    // El veredicto pertenece a la entrega sobre la que se calculó. Si el run
    // avanzó mientras corría el comando, se aborta antes de tocar el documento:
    // ni auditoría parcial ni transición de estado. El auditor vuelve a leer y
    // audita la entrega que ahora está activa.
    const active = now.entry ? roundIdentity(current, now) : null;
    if (!active || canonicalJson(active) !== canonicalJson(audited)) {
      throw new Error(t(p`CODE-RUN-ROUND-MOVED: la auditoría se calculó sobre ${describeIdentity(audited)} `,
        p`y la entrega activa ahora es ${describeIdentity(active)}; no se escribió nada`));
    }
    const { item } = await getWorkItem(root, current.unit_id);
    // El juez es el auditor con su claim y su delegación, o la sesión con el claim
    // del bloque que tomó para cerrarlo por su aceptación (A1, 20.0.0).
    const actor = role === "orchestrator" ? await requireAcceptanceActor(paths, { unitId: current.unit_id, claimId, sessionId, item, returned: Boolean(judgement.returned) })
      : await requireRoundActor(paths, { unitId: current.unit_id, agentId, role: "auditor", claimId, delegationId,
        assignedRole: item.assigned_role, claimRole: "auditor" });
    const entry = now.entry;
    // Un PASS retenido que se vuelve a juzgar no se pierde: queda junto a la entrega.
    if (entry.audit?.block?.held) entry.held_audits = [...(entry.held_audits ?? []), entry.audit];
    entry.audit = {
      agent_id: agentId,
      ...(role === "orchestrator" ? { judged_by: "acceptance", session_id: sessionId } : {}),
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
      ...(acceptanceComparison ? { acceptance_comparison: acceptanceComparison } : {}),
      ...(dependencyDrift.length ? { dependency_drift: dependencyDrift } : {}),
      ...(weight ? { weight } : {}),
      // Lo que encogió el registro de lo existente de su arquitectura (A4, 22.8.0).
      ...(architecture ? { architecture } : {}),
      // Lo que este PASS juzgó: la huella de lo que la unit entregó y el auditor aprobó.
      // Sólo lo propio: que otro siga escribiendo lo suyo no cambia este candidato (#84).
      ...(result === "PASS" ? { candidate: { files: await contentFingerprint(root,
        deliveredPathsOf(now.kind === "debug" ? entry : entry.developer)) } } : {}),
      // La auditoría del bloque que la juzgó, su veredicto y sus culpables.
      ...(block ? { block: { ref: block.ref, verdict: block.verdict, culprits: block.culprits, ...(held ? { held: true } : {}) } } : {}),
      recorded_at: new Date().toISOString(),
    };
    if (held) {
      current.updated_at = entry.audit.recorded_at;
      log({ event: "block-hold", agent: role, agentId, model, result });
      return current;
    }
    if (result === "PASS") {
      applyTransition(current, "audit-pass", { actor: agentId, reason: t("aceptación verificada") });
    } else {
      const previousRound = current.round;
      if (judgement.returned) current.max_rounds = judgement.returned.max_rounds;
      // La clase decide la transición. `audit-fail` sigue siendo el evento del
      // reintento y del agotamiento del presupuesto; `audit-escalate` es el de una
      // clase que no se arregla con otra ronda del developer aunque quede presupuesto.
      const event = blocked ? "audit-block"
        : recovery.action === "retry" || current.round >= current.max_rounds ? "audit-fail" : "audit-escalate";
      const to = applyTransition(current, event, {
        actor: agentId,
        reason: blocked ? t("infraestructura o binding: bloqueo sin reintento")
          : t`${failures.length} fallo(s) de aceptación; ${classification.class} → ${recovery.route}`,
      });
      if (to === "DEVELOPING") {
        current.round = previousRound + 1;
        await freezeBriefReads(root, current);
      }
      if (to === "ESCALATED" || to === "FAILED") current.escalation = { ...buildEscalation(current), recovery };
    }
    log({ event: "audit-round", agent: role, agentId, model, result });
    return current;
  });
  if (held) return documentAfterAudit;
  noteForImprove({ causes: classification?.causes });
  const rootAfterAudit = await resolveProject(project);
  // Lo que el auditor verificó corregido queda resuelto con este PASS, sobre el candidato ya commiteado (U2, U3).
  if (result === "PASS") {
    for (const verified of verifiedFindings) {
      await resolveVerifiedFinding({ project: rootAfterAudit, id, findingId: verified.finding, auditor: agentId, block: block?.ref ?? null,
        observed: verified.observed, evidence: verified.evidence });
    }
  }
  await recordCodeRunHistory(rootAfterAudit, documentAfterAudit, role, result, agentId,
    [t`code-run ${documentAfterAudit.run_id}: auditoría de ronda ${documentAfterAudit.round} = ${result}${classification ? ` (${classification.class}, ${classification.origin})` : ""}`],
    { returned: Boolean(judgement.returned) });
  // El veredicto del auditor lo escribe `history` con su propia regla genérica;
  // en una unit con run abierto manda el run, que es quien conoce el presupuesto.
  await synchronizeUnitToRun(rootAfterAudit, documentAfterAudit);
  return documentAfterAudit;
}

/**
 * El claim vivo de la unit frente a quien pide la depuración. Lo pide su titular
 * con su `claimId`, y al abrir se suelta (el del bloque entero si es del auditor
 * del bloque), porque el debugger reclama la unit después. Un claim del debugger
 * ya no estorba. Sin claim lo pide el orchestrator.
 */
async function debugRequester(paths, unitId, claimId) {
  const claim = await readJson(unitFile(paths.claims, unitId)).catch(() => null);
  const live = await isClaimLive(paths.root, claim) ? claim : null;
  if (!live || live.role === "debugger") return { role: "orchestrator", handover: null };
  if (live.claim_id !== claimId) {
    throw new Error(t(p`CODE-DEBUG-UNIT-CLAIMED: ${unitId} la tiene ${live.owner} (${live.role}); si es quien pide el debugger, `,
      p`pasa su --claim-id y se suelta al abrir; si no, suéltalo antes: nilo release --id ${unitId} --claim-id UUID --owner ${live.owner}`));
  }
  return { role: live.role, handover: live };
}

/**
 * `nilo code:run:debug:open` (N2, 9.0.0): el debugger a demanda. Lo pide el
 * developer, el auditor o el orchestrator sobre una unit en desarrollo, esperando
 * auditoría o escalada, en cualquier fase, riesgo o bloque. La unit pasa a BLOCKED
 * (run DEBUGGING), donde el debugger la reclama, y no se gasta ronda. Hasta 8.1.0
 * sólo se abría desde ESCALATED. Con las sesiones gastadas no abre otra: el run
 * termina y la unit va al planner.
 */
export async function openDebuggingTask({ project = ".", id, claimId = null, reason = null } = {}) {
  let handover = null;
  const document = await mutateRun(project, id, async ({ root, paths, document: current, log }) => {
    if (!Object.hasOwn(DEBUG_ORIGINS, current.state)) {
      throw new Error(t`CODE-RUN-STATE-INVALID: la depuración se abre desde ${Object.keys(DEBUG_ORIGINS).join("|")}, estado actual ${current.state}`);
    }
    const escalated = current.state === "ESCALATED";
    if (!escalated && !usefulText(reason, 12)) {
      throw new Error(t`CODE-DEBUG-REASON-REQUIRED: el debugger a demanda dice por qué se le pide (--reason); ${current.unit_id} está en ${current.state}`);
    }
    // Una escalación cuyo bloqueo no es técnico no se le abre al debugger: exige
    // antes la decisión que su clase declara. Los runs anteriores a 5.5.0 no
    // llevan política y siguen el camino de siempre.
    const recovery = escalated ? current.escalation?.recovery : null;
    const policy = decisionPolicy(recovery);
    if (policy) {
      const { item } = await getWorkItem(root, current.unit_id);
      if (!decisionRecorded(item, current.escalation.created_at)) {
        throw new Error(t(p`CODE-RUN-DECISION-REQUIRED: ${current.unit_id} escaló por ${recovery.class} (${policy.route}); `,
          p`${recovery.reason}. Antes de abrir la depuración, la sesión del orchestrator registra su decisión: `,
          p`nilo decision:record --id ${current.unit_id} --session-id SESSION --decision TEXT`));
      }
    }
    const requester = await debugRequester(paths, current.unit_id, claimId);
    handover = requester.handover;
    const why = escalated ? (usefulText(reason, 12) ? reason.trim() : t("presupuesto de rondas agotado")) : reason.trim();
    if (debugSessions(current) >= MAX_DEBUG_SESSIONS) {
      applyTransition(current, "debug-exhausted", { actor: requester.role,
        reason: t`${MAX_DEBUG_SESSIONS} sesiones del debugger gastadas; decide la sesión del orchestrator. Pedido: ${why}` });
      current.escalation = { ...buildEscalation(current), recovery: current.escalation?.recovery ?? null };
      log({ event: "debug-exhausted", agent: requester.role, result: "FAILED" });
      return current;
    }
    applyTransition(current, "open-debug", { actor: requester.role, reason: why });
    current.transitions.at(-1).requested_by = requester.role;
    log({ event: "open-debug", agent: requester.role, result: current.transitions.at(-1).from });
    return { ...current, dossier: current.escalation ?? buildEscalation(current) };
  });
  const root = await resolveProject(project);
  if (handover?.block) await releaseBlockClaim({ project: root, block: handover.block, claimId: handover.claim_id, owner: handover.owner, via: "code:run:debug:open" });
  else if (handover) await releaseClaim({ project: root, id: document.unit_id, claimId: handover.claim_id, owner: handover.owner, via: "code:run:debug:open" });
  // Abrir la depuración no puede dejar la unit donde el debugger no la puede
  // reclamar: es el paso que la entrega a ese rol.
  await synchronizeUnitToRun(root, document);
  return document;
}

export function assertDiagnosis(diagnosis) {
  if (!diagnosis || typeof diagnosis !== "object" || Array.isArray(diagnosis)) {
    throw new Error(t("CODE-DEBUG-DIAGNOSIS-INCOMPLETE: falta el diagnóstico"));
  }
  const value = {};
  for (const field of ["cause", "minimal_reproduction", "proposed_change"]) {
    if (!usefulText(diagnosis[field], 12)) throw new Error(t`CODE-DEBUG-DIAGNOSIS-INCOMPLETE: falta ${field}`);
    value[field] = redactSecrets(diagnosis[field].trim());
  }
  return value;
}

function assertScopeAuthorization(authorization) {
  if (authorization === undefined || authorization === null) return null;
  if (typeof authorization !== "object" || Array.isArray(authorization)) {
    throw usageError(t("CODE-DEBUG-SCOPE-AUTHORIZATION-INVALID: debe ser un objeto"));
  }
  if (!usefulText(authorization.authorized_by, 1)) throw new Error(t("CODE-DEBUG-SCOPE-AUTHORIZATION-INVALID: falta authorized_by"));
  if (!usefulText(authorization.reason, 12)) throw new Error(t("CODE-DEBUG-SCOPE-AUTHORIZATION-INVALID: falta reason"));
  if (!Array.isArray(authorization.paths) || !authorization.paths.length) {
    throw new Error(t("CODE-DEBUG-SCOPE-AUTHORIZATION-INVALID: falta paths"));
  }
  return {
    authorized_by: authorization.authorized_by.trim(),
    reason: authorization.reason.trim(),
    paths: authorization.paths.map((path) => safeRelativePath(path, "scope_authorization.paths")),
    granted_at: new Date().toISOString(),
  };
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
/** Quien planifica (la sesión del orchestrator) termina un run abierto (FAILED) con `event`: el contrato cambió (`contractSha256`, el nuevo) o la unit se retiró. Corre con el turno del run y el candado `control` de quien planifica. */
export async function endRunByPlanning({ project = ".", id, runId, actor, reason, event, contractSha256 = null } = {}) {
  if (!PLANNING_END_EVENTS.has(event)) throw new Error(t`CODE-RUN-EVENT-INVALID: la planificación no termina un run con ${event}`);
  const document = await mutateRun(project, id, async ({ document, log }) => {
    if (document.run_id !== runId) throw new Error(t`CODE-RUN-CHANGED: el run de ${id} ya no es ${runId}`);
    if (TERMINAL_STATES.includes(document.state)) throw new Error(t`CODE-RUN-STATE-INVALID: el run de ${id} ya terminó en ${document.state}`);
    const at = new Date().toISOString();
    document.transitions.push({ from: document.state, to: "FAILED", event, actor, reason,
      ...(contractSha256 ? { contract_sha256: contractSha256 } : {}), nilo_version: VERSION, at });
    document.state = "FAILED";
    document.updated_at = at;
    log({ event, agent: "orchestrator", agentId: actor, result: "FAILED" });
    return document;
  }, { held: true });
  await synchronizeUnitToRun(await resolveProject(project), document, { controlHeld: true });
  return document;
}

/**
 * La entrega que vuelve a juzgarse al ampliar el alcance: la última auditoría la
 * reprobó por el alcance (sin llegar a correr la aceptación), nada se entregó
 * después y, medida contra el alcance nuevo, ya cabe. Si no, null: el run sigue
 * donde está, con el contrato nuevo.
 */
async function rejudgedDelivery(root, document) {
  const left = document.transitions.at(-1);
  if (left?.from !== "AUDITING" || !["DEVELOPING", "ESCALATED"].includes(document.state)) return null;
  const target = auditTarget(document);
  if (target.entry?.audit?.result !== "FAIL" || target.entry.audit.scope_verification?.ok !== false) return null;
  const scope = await guardedScope(root, document.unit_id, deliveryScope(document.unit, target.entry));
  const reservation = await unitReservation(root, document.unit_id, scope.write_paths);
  const delivery = target.kind === "debug" ? target.entry : target.entry.developer;
  return verifyDiffScope(deliveredPathsOf(delivery), { ...scope, write_paths: reservation.patterns }, { created: createdPathsOf(delivery) }).ok ? target : null;
}

/**
 * `work:update` que sólo amplía el alcance (C1, 20.1.0): el run abierto toma el
 * contrato nuevo en su sitio, con su ronda y su presupuesto. Si su última
 * entrega se reprobó por el alcance y con el nuevo cabe, vuelve a AUDITING con
 * esa misma entrega (la ronda que la entregó, sin escalación) y el bloque la
 * juzga otra vez; la auditoría que la reprobó queda en `superseded_audits`.
 * Hasta 20.0.0 cualquier cambio de contrato cerraba el run y costaba un ciclo.
 * Corre con el turno del run y el candado `control` de quien planifica.
 */
export async function widenRunContract({ project = ".", id, runId, actor, reason, unit, contractSha256 = null } = {}) {
  const validated = validateCodeUnit(unit);
  const document = await mutateRun(project, id, async ({ root, document, log }) => {
    if (document.run_id !== runId) throw new Error(t`CODE-RUN-CHANGED: el run de ${id} ya no es ${runId}`);
    if (TERMINAL_STATES.includes(document.state)) throw new Error(t`CODE-RUN-STATE-INVALID: el run de ${id} ya terminó en ${document.state}`);
    const at = new Date().toISOString();
    const amendment = { event: CONTRACT_WIDEN_EVENT, actor, reason, ...(contractSha256 ? { contract_sha256: contractSha256 } : {}),
      previous_scope: document.unit.scope, scope: validated.scope, state: document.state, round: document.round, at };
    document.unit = validated;
    document.unit_sha256 = sha256(validated);
    const back = await rejudgedDelivery(root, document);
    if (back) {
      back.entry.superseded_audits = [...(back.entry.superseded_audits ?? []), back.entry.audit];
      back.entry.audit = null;
      document.transitions.push({ from: document.state, to: "AUDITING", event: CONTRACT_WIDEN_EVENT, actor, reason,
        ...(contractSha256 ? { contract_sha256: contractSha256 } : {}), nilo_version: VERSION, at });
      document.state = "AUDITING";
      document.round = back.entry.round;
      document.escalation = null;
      amendment.returned_to = "AUDITING";
    } else if (document.state === "DEVELOPING") {
      // El developer que sigue lee lo que el alcance nuevo le deja leer.
      await freezeBriefReads(root, document);
    }
    document.contract_amendments = [...(document.contract_amendments ?? []), amendment];
    document.updated_at = at;
    log({ event: CONTRACT_WIDEN_EVENT, agent: "orchestrator", agentId: actor, result: document.state });
    return document;
  }, { held: true });
  await synchronizeUnitToRun(await resolveProject(project), document);
  return document;
}

export async function recordDebuggerRound({ project = ".", id, agentId, claimId, delegationId, model = null, diagnosis, outcome,
  scopeAuthorization, cliInputPaths: inputPaths = [] } = {}) {
  if (!usefulText(agentId, 1)) throw new Error(t("CODE-DEBUG-DIAGNOSIS-INCOMPLETE: falta agent_id"));
  const value = assertDiagnosis(diagnosis);
  const provided = deliveryExtensions(diagnosis.extensions);
  const authorization = assertScopeAuthorization(scopeAuthorization);
  const document = await mutateRun(project, id, async ({ root, paths, document, log }) => {
    assertState(document, "DEBUGGING", "recordDebuggerRound");
    // El debugger no cierra el run (9.0.0) y vuelve a quien lo pidió (N2): al
    // developer en su ronda (DEVELOPING) o al auditor independiente (AUDITING); lo
    // que no tiene corrección termina en FAILED y va al planner.
    const outcomes = debugOutcomes(document);
    if (!outcomes.includes(outcome)) {
      throw new Error(t(p`CODE-DEBUG-OUTCOME-INVALID: ${outcome} no está en ${outcomes.join("|")}; la sesión se abrió desde `,
        p`${debugOpening(document)?.from ?? "ESCALATED"} y vuelve ahí con --outcome ${outcomes[0]}`));
    }
    const { item } = await getWorkItem(root, document.unit_id);
    const actor = await requireRoundActor(paths, { unitId: document.unit_id, agentId, role: "debugger", claimId, delegationId,
      assignedRole: item.assigned_role, claimRole: "debugger" });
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
      // La ronda del developer en que entró: el brief de esa ronda lleva su diagnóstico.
      round: document.round,
      recorded_at: new Date().toISOString(),
    };
    if (outcome !== "FAILED") {
      // Lo que tocó queda medido y explicado: lo juzga el auditor o lo hereda el
      // developer en su entrega. La autorización amplía el write-set sólo para
      // esta comprobación; queda en el run porque es la única prueba de que
      // alguien la concedió.
      const scope = deliveryScope(document.unit, entry);
      const unchanged = await reserveDelivery(root, document, scope, provided.map((entry) => entry.path), { agentId, inputPaths });
      if (unchanged.length) entry.declared_unchanged = unchanged;
      const { diff, weight, verification } = await measureDelivery(root, document, scope, inputPaths);
      if (!verification.ok) {
        const violation = verification.violations.find((entry_) => entry_.path) ?? verification.violations[0];
        throw new Error(`CODE-DEBUG-SCOPE-AUTHORIZATION-REQUIRED: ${violation.path ?? violation.observed}`);
      }
      // Al developer le devuelve la ronda; a la auditoría, una entrega que dice contra qué campos se hizo.
      if (outcome === "AUDITING") {
        const interfaces = deliveryStamps(await unitInterfacesNow(root, document.unit_id), { opened: document.interfaces, acknowledged: diagnosis.interfaces,
          briefCommand: briefOf("debugger", document.unit_id) });
        if (interfaces.length) entry.interfaces = interfaces;
      }
      const extensions = await explainedExtensions(root, document.unit_id, diff, provided, agentId);
      if (extensions.length) entry.extensions = extensions;
      entry.diff = diff;
      entry.scope_base = diff.base;
      entry.scope_paths = diff.changed_paths;
      entry.weight = weight;
      entry.scope_verification = verification;
      entry.scope_used = scope;
    }
    document.debug_rounds.push(entry);
    if (authorization && document.escalation) document.escalation.scope_authorization = authorization;
    // Sin arreglo, la unit va al planner con los hallazgos y los diagnósticos (N1, 9.0.0).
    if (outcome === "FAILED") document.escalation = { ...buildEscalation(document), recovery: document.escalation?.recovery ?? null };
    const event = { AUDITING: "debug-retry", DEVELOPING: "debug-return", FAILED: "debug-fail" }[outcome];
    // Una vuelta del debugger no consume presupuesto: `round` no se toca. El
    // presupuesto cuenta los FAIL de auditoría; las sesiones tienen su propio tope.
    applyTransition(document, event, { actor: agentId, reason: value.cause });
    log({ event: "debugger-round", agent: "debugger", agentId, model, result: outcome });
    return document;
  });
  const root = await resolveProject(project);
  // La sesión terminó: su claim bloquearía a quien sigue, como el del developer al entregar.
  const holder = await readJson(unitFile(harnessPaths(root).claims, document.unit_id)).catch(() => null);
  if (holder?.claim_id === claimId) await releaseClaim({ project: root, id: document.unit_id, claimId, owner: holder.owner, via: "code:run:debug" });
  await synchronizeUnitToRun(root, document);
  await settleDelegation(root, delegationId, { evidence: [`code:run:debug ${outcome}`] });
  return document;
}
