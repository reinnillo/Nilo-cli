import { existsSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { usageError } from "#core/error-class";
import { INITIATIVE_ID, NOTE_ID, UNIT_REF, UPPER_ID, assertObject, describePattern, assertString, assertStringArray } from "#core/json";
import { exists, harnessPaths, resolveProject, scopedRelativePath } from "#core/paths";
import { withLock } from "#core/lock";
import { ASSIGNABLE_ROLE_IDS, CODE_ROLES, DEFAULT_CODE_ROLE, isCodeRole, retiredRoleError } from "#agents/roles";
import { p, t } from "#core/texts";
import { assertInitiativeAvailable, ensureInitiative, previewInitiativeUnit, registerInitiativeUnit, removeUnitFile, unitFileName, unitLocation, unitLocations, unregisteredInitiatives, writeUnit } from "#work/unit-storage";
import { assertStoreIntegrity } from "#work/store-journal";
import { SESSION_RETIRED_ERROR, assertInitiativeTree, isNodeNumber, locateUnitInTree, normalizePlacement, placementWarning, readArchivedTree, readInitiativeTree, requiredPlacementError, reviewUnitPlacement } from "#work/unit-placement";
import { NODE_DECLARATIONS, declarationErrors, isPhaseKind, normalizeScope, phaseKindMismatches } from "#work/phase-kinds";
import { RISK_LEVELS, reviewUnitDefinition, undeclaredRisk } from "#work/unit-definition";
import { isPartRef, partVerdict } from "#hub/part-state";
import { assertNoCrossInitiativeWait } from "#work/initiative-dependencies";
import { initiativeScope } from "#work/initiative-scope";
import { isClosed, isOpenStatus, UNIT_STATUSES } from "#work/unit-states";
import { admitsField, needsPlanningAuthority, TREE_FIELDS, UNIT_SCHEMA_VERSION } from "#work/unit-fields";
import { pathMatchesPattern, patternsIntersect, reviewCodeUnit, scopeFitsWorkSet, validateCodeUnit } from "#execution/code-unit";
import { creatorOf, planningActor, requirePlanningAuthority } from "#work/planning-authority";
import { carryInitiative } from "#agents/session-carry";
import { assertExecutionProfile, deriveExecutionProfile, isTestPath, normalizeSemanticProfile, semanticOf } from "#work/execution-profile";
import { PLAN_LINT_SIGNALS, assertPlanSignals, signalAdvisories, unitPlanSignals } from "#work/plan-lint";
import { validateExternalContractsForUnit } from "#knowledge/external-service-contracts";
import { writeOutsideProblem } from "#core/project-boundary";
import { uiPathsProblem } from "#work/ui-paths";
import { externalNeedProblems } from "#agents/external-capabilities";
import { plannedWeight } from "#quality/structure";
import { listExplorationFindings } from "#knowledge/findings-ledger";
import { describePlacement, listArchitectureContracts, misplacedPaths, placementAdvisory, protectedHits, provisionalContracts } from "#quality/architecture";
import { assertNotesLinkable } from "#knowledge/notes";
import { readStreams, prepareStream, saveStreams } from "#work/stream-registry";

/**
 * Detecta y agrega señales de sobredimensión a la revisión de una unit.
 * Las señales alertan cuando la unit podría tener múltiples entregables o
 * un alcance desproporcionado para su riesgo declarado.
 *
 * Thresholds (todos advisory, nunca blocking):
 * - write_set > 2 archivos para risk "low": sospechoso, la mayoría de cambios
 *   pequeños toca 1-2 archivos; 3+ sugiere múltiples cambios
 * - write_set > 3 archivos para risk "medium": cambios medianos suelen tocar
 *   1-3 archivos; 4+ sugiere acoplamiento o múltiples features
 * - write_set > 5 archivos para risk "high": cambios de alto riesgo pueden ser
 *   complejos, pero 6+ es excepcional incluso para refactoring
 * - acceptance >= 5: múltiples aceptaciones pueden indicar múltiples entregables
 *   en la misma unit; 4 es normal (4 criterios sobre el MISMO cambio)
 */
function addOversizeSignals(baseReview, item, { created = [] } = {}) {
  const signals = [];
  const declared = item?.risk ?? "medium";
  // Lo que la unit crea dentro de su write-set no la agranda (T1, 22.8.0): partir
  // un archivo en cinco nuevos es menos que sumarle 300 líneas a uno.
  const writeSet = (item?.write_set ?? []).filter((v) => typeof v === "string" && v.trim() && !created.includes(v));
  const acceptance = (item?.acceptance ?? []).filter((v) => typeof v === "string" && v.trim());

  // Detectar write-set desproporcionado para el riesgo
  const limits = {
    docs: 999,    // documentación puede tocar muchos archivos
    low: 2,       // cambios pequeños: 1-2 archivos es normal
    medium: 3,    // cambios medianos: 1-3 archivos es normal
    high: 5,      // cambios grandes: hasta 5 es aceptable
    critical: 999, // cambios críticos pueden ser muy complejos
    l5: 999,      // cambios L5 son excepcionales y pueden ser grandes
  };

  const limit = limits[declared] ?? 999;
  if (writeSet.length > limit) {
    signals.push(
      t(p`write-set de ${writeSet.length} archivos excede lo típico para riesgo ${declared} `,
      p`(esperado <= ${limit}): revisa si hay múltiples entregables o si la unit podría dividirse`)
    );
  }

  // Detectar múltiples aceptaciones que podrían indicar múltiples entregables
  // Nota: 4 aceptaciones es normal (4 criterios sobre 1 feature). 5+ es sospechoso.
  if (acceptance.length >= 5) {
    signals.push(
      t(p`${acceptance.length} criterios de aceptación: verifica que todos hablen del MISMO entregable `,
      `en lugar de múltiples features independientes`)
    );
  }

  return {
    ...baseReview,
    advisory: [...baseReview.advisory, ...signals],
  };
}

/**
 * La revisión de la definición que exige work:add, con las señales de
 * sobredimensión y, en una unit de código, qué parte de cada write recorta un
 * forbidden (R2, 20.1.0): la dice la revisión del code_unit, no se recalcula.
 */
export const reviewDefinition = (item, { created = [] } = {}) => ({ ...addOversizeSignals(reviewUnitDefinition(item), item, { created }),
  scope_notes: item?.code_unit ? reviewCodeUnit(item.code_unit).scope_notes ?? [] : [] });

/**
 * Planificar trabajo nuevo sobre un punto caliente (F2, 22.8.0). Una unit
 * `change` cuyo write-set toca un archivo con hallazgo de estructura abierto
 * (lo dejó `nilo inspect`, C1) exige antes una de dos cosas: depender de una unit
 * `refactor` de su initiative que cubra ese archivo, o `structure_decision`, el
 * motivo por el que la sesión decide no reorganizarlo ahora. No es una firma del
 * propietario: lo decide quien planifica, con su motivo. Una reorganización
 * sobre el punto caliente es justo el remedio y pasa siempre.
 */
export async function assertHotspotsAddressed(root, item, initiativeId) {
  if (item.kind !== "code" || item.code_unit?.intent === "refactor" || item.structure_decision) return;
  const writes = item.code_unit?.scope?.write_paths ?? item.write_set ?? [];
  const hot = (await listExplorationFindings(root)).filter((finding) => finding.status === "open" && finding.dimension === "estructura"
    && typeof finding.subject === "string" && writes.some((pattern) => pathMatchesPattern(finding.subject, pattern)));
  if (!hot.length) return;
  const reorganizations = [];
  for (const ref of item.depends_on ?? []) {
    if (isPartRef(ref)) continue;
    const found = await getWorkItem(root, ref).catch(() => null);
    if (found && found.initiative_id === initiativeId && found.item.code_unit?.intent === "refactor") reorganizations.push(found.item);
  }
  const covered = (path) => reorganizations.some((unit) => unit.code_unit.scope.write_paths.some((pattern) => pathMatchesPattern(path, pattern)));
  const unaddressed = hot.filter((finding) => !covered(finding.subject));
  if (!unaddressed.length) return;
  const named = unaddressed.map((finding) => `${finding.subject} (${finding.id}: ${finding.proof})`).join("; ");
  throw new Error(t(p`WORK-HOTSPOT-UNADDRESSED: la unit suma trabajo a lo que ya acumula: ${named}. Antes, una de dos: `,
    p`que dependa (depends_on) de una unit intent refactor de ${initiativeId ?? t("su initiative")} cuyo write_paths cubra ese archivo, `,
    "o structure_decision con el motivo por el que no se reorganiza ahora (work:add --from con \"structure_decision\": \"...\")"));
}

/**
 * Lo que la arquitectura elegida admite de una unit de código al planificarla
 * (A4, 22.8.0): ningún `write_paths` cae en lo que protege un contrato (la
 * configuración de su herramienta, su registro), salvo en su initiative de
 * adopción o migración. Un write-set más amplio que lo protegido se admite: lo
 * protegido se suma a su `forbidden_paths` al entregar.
 *
 * Mientras la app espera su pregunta de arquitectura (AQ2, 1.4.1), la misma
 * colocación se mide contra la opción que la pregunta propone y sólo avisa:
 * devuelve esos avisos, que la salida de work:add y work:update enseña.
 */
export async function assertArchitectureAdmits(root, item, initiativeId) {
  if (item.kind !== "code") return [];
  const contracts = await listArchitectureContracts(root);
  const provisional = await provisionalContracts(root, contracts);
  if (!contracts.length && !provisional.length) return [];
  const writes = item.code_unit?.scope?.write_paths ?? item.write_set ?? [];
  const guarded = writes.flatMap((write) => protectedHits(contracts, write, { initiativeId }).map((hit) => ({ write, ...hit })));
  if (guarded.length) {
    throw new Error(t(p`WORK-ARCHITECTURE-PROTECTED: ${guarded.map((hit) => t`${hit.write} cae en ${hit.pattern}, que protege el contrato de arquitectura de la app ${hit.contract.app}`).join("; ")}. `,
      "Sólo lo cambia la unit de su adopción o de su migración; si la tarea lo necesita, el cambio de arquitectura lo decide el propietario (nilo architecture:propose --change)"));
  }
  // Cada archivo nuevo cae en un lugar del contrato (A5): por rutas, sin depender del lenguaje. Lo que ya existe sólo lo juzga su check.
  const outside = misplacedPaths([...contracts, ...provisional], writes.filter((write) => isNewPath(root, write)), { initiativeId });
  const misplaced = outside.filter(({ contract }) => !contract.provisional);
  if (misplaced.length) {
    throw new Error(t(p`WORK-ARCHITECTURE-PLACEMENT: ${misplaced.map(({ path: write, contract }) => t(p`${write} no cae en ningún lugar del contrato de la app ${contract.app} `,
      p`(${contract.architecture}); sus lugares: ${describePlacement(contract)}`)).join(". ")}. Dos remedios: recoloca el archivo en el lugar de su tipo de código, `,
      "o pide al propietario un cambio de arquitectura (nilo architecture:propose --change --app APP); el contrato no lo cambia nadie más"));
  }
  return outside.filter(({ contract }) => contract.provisional).map(placementAdvisory);
}

/**
 * ¿Es nueva una ruta de escritura? Un literal, si no existe; un patrón, si no
 * existe el directorio fijo que lo precede (`web/src/features/fotos/**` en una app
 * sin esa funcionalidad). Lo nuevo es lo que la colocación juzga (A5).
 */
function isNewPath(root, write) {
  if (!/[*?]/.test(write)) return !existsSync(join(root, write));
  const fixed = [];
  for (const segment of write.split("/")) { if (/[*?]/.test(segment)) break; fixed.push(segment); }
  return fixed.length > 0 && !existsSync(join(root, ...fixed));
}

/** La decisión de no reorganizar ahora (F2, 22.8.0), con su fecha; null o ausente la quita. Sólo la lleva una unit de código. */
export function normalizeStructureDecision(text, kind = "code") {
  if (text === undefined || text === null) return undefined;
  if (kind !== "code") throw new Error(t("WORK-STRUCTURE-DECISION-INVALID: structure_decision sólo se declara en una unit kind=code"));
  if (typeof text !== "string" || text.trim().length < 12) {
    throw new Error(t("WORK-STRUCTURE-DECISION-INVALID: structure_decision dice en al menos 12 caracteres por qué no se reorganiza ahora el archivo que acumula"));
  }
  return { decision: text.trim(), decided_at: now() };
}

/**
 * El perfil de `patch` con el peso que observa ahora el árbol (T1, 22.8.0): los
 * archivos pesados que su code_unit planifica cambiar. Lo semántico es lo que
 * el perfil ya declara; sin perfil en el cambio, el cambio tal cual.
 */
export async function withObservedWeight(root, item, patch) {
  if (!patch.execution_profile) return patch;
  const unit = validateCodeUnit(patch.code_unit ?? item.code_unit);
  const { heavy_files: heavyFiles } = await plannedWeight(root, unit.scope.write_paths);
  const profile = patch.execution_profile;
  return { ...patch, execution_profile: deriveExecutionProfile(unit, semanticOf(profile), { heavyFiles }) };
}

const ID = UPPER_ID;
const RISKS = new Set(RISK_LEVELS);
const STATUSES = new Set(UNIT_STATUSES);
const REMOVAL_KEYS = Object.freeze(["reason", "agent_id", "delegation_id", "session_id", "removed_at", "status_when_removed", "run", "working_tree_changes", "moved_to"]);
const MOVED_FROM_KEYS = Object.freeze(["work_item_id", "initiative_id", "reason", "moved_at"]);
/**
 * Qué entrega la unit: código ejecutable o juicio escrito.
 *
 * No es lo mismo que `kind`. `kind` dice por qué ciclo pasa; `deliverable`
 * dice qué hay que saber hacer para entregarla, y de ahí sale el tier de
 * razonamiento de quien la trabaje. Una unit que entrega un informe resuelto
 * en el tier de ejecución es el caso que produce un PASS sin ejecución.
 */
const DELIVERABLES = new Set(["code", "report"]);
const RELATION_DIRECTIONS = new Set(["inbound", "outbound"]);
const ASSIGNABLE_ROLES = new Set(ASSIGNABLE_ROLE_IDS);
const UNIT_KINDS = new Set(["general", "code"]);

// This deliberately errs on the side of requiring the code contract.  A
// planner can still create a general unit for planning/status work, but it
// cannot label a product change as general to avoid the implementation brief.
function hasProductWriteSet(writeSet = []) {
  // Una unit "general" es para coordinación o documentación. Permitirle
  // scripts, configuración, schemas o tests la convertía en un atajo para
  // evitar el contrato de código simplemente cambiando el prefijo de la ruta.
  return writeSet.some((path) => !/^(?:\.Nilo\/(?:docs|work|runtime|knowledge|sessions|exploration)(?:\/|$)|docs(?:\/|$)|[^/]+\.md$)/.test(path));
}

function assertCodeUnitAlignment(item, codeUnit) {
  // El work-item puede conservar un patrón más amplio por compatibilidad de
  // planificación, pero el contrato que ejecuta el flujo nunca puede leer o
  // escribir fuera de ese envolvente persistido.
  if (!scopeFitsWorkSet(item.read_set, codeUnit.scope.read_paths)) {
    throw new Error(t("CODE-UNIT-SCOPE-MISMATCH: code_unit.scope.read_paths sale de work-item.read_set"));
  }
  if (!scopeFitsWorkSet(item.write_set, codeUnit.scope.write_paths)) {
    throw new Error(t("CODE-UNIT-SCOPE-MISMATCH: code_unit.scope.write_paths sale de work-item.write_set"));
  }
  if (!(item.tests ?? []).includes(codeUnit.acceptance.test_command)) {
    throw new Error(t("CODE-UNIT-TEST-MISMATCH: work-item.tests debe incluir code_unit.acceptance.test_command"));
  }
  if (!isCodeRole(item.assigned_role)) {
    throw new Error(t`CODE-UNIT-ROLE-MISMATCH: kind=code debe asignarse a ${CODE_ROLES.join(t(" o "))}`);
  }
}

function normalizeKindAndCodeUnit(item, { legacy = false } = {}) {
  if (item.kind === undefined && legacy) return { kind: undefined, code_unit: item.code_unit };
  const kind = item.kind ?? "general";
  if (!UNIT_KINDS.has(kind)) throw new Error(t`work-item.kind desconocido: ${kind}`);
  if (kind === "general" && hasProductWriteSet(item.write_set)) {
    throw new Error(t("CODE-UNIT-KIND-MISMATCH: una unit con write_set de producto debe declarar kind=code"));
  }
  if (kind === "code") {
    if (item.code_unit === undefined || item.code_unit === null) throw new Error(t("CODE-UNIT-REQUIRED: kind=code exige code_unit"));
    const codeUnit = validateCodeUnit(item.code_unit);
    if (codeUnit.id !== item.id) throw new Error(t`CODE-UNIT-INVALID: code_unit.id debe coincidir con work-item.id (${item.id})`);
    assertCodeUnitAlignment(item, codeUnit);
    return { kind, code_unit: codeUnit };
  }
  if (item.code_unit !== undefined && item.code_unit !== null) throw new Error(t("CODE-UNIT-KIND-MISMATCH: code_unit solo se admite con kind=code"));
  return { kind, code_unit: null };
}

function now() {
  return new Date().toISOString();
}

export function normalizePaths(paths, label) {
  return [...new Set(assertStringArray(paths ?? [], label).map((path) => scopedRelativePath(path, label)))].sort();
}

/** Las rutas que la unit declara que escribe: su `write_set` y el alcance de su `code_unit`. */
export function unitWritePaths(item) {
  return [...new Set([...(item.write_set ?? []), ...(item.code_unit?.scope?.write_paths ?? [])])];
}

/**
 * Si la unit escribe fuera de su repo (11.0.0): el problema `WRITE-OUTSIDE-PROJECT`
 * o null. Lo preguntan quien la crea o la cambia (que no la guarda), `claim` y
 * `next` (una unit anterior a 11.0.0 que escribe en un hermano no se abre: se
 * lleva al planner).
 */
export async function unitWriteOutsideProblem(root, item) {
  return writeOutsideProblem(root, "work-item.write_set / code_unit.scope.write_paths", unitWritePaths(item));
}

/** Por qué una unit abierta que escribe fuera no se abre, y lo que hace quien planifica (G1, 11.0.0). */
export function outsideWriteRetention(id, problem) {
  return t(p`UNIT-WRITES-OUTSIDE-PROJECT: ${id} no se abre hasta que la sesión del orchestrator la replanifique. ${problem}. `,
    p`Con nilo work:update --id ${id} --from FILE su write_set (y su code_unit) vuelve dentro, o nilo work:remove --id ${id} si ya no hace falta`);
}

/**
 * El alcance de una unit: lee y escribe dentro de la instalación (U1, 16.0.0;
 * hasta entonces leer llegaba al ecosistema). Se comprueba al escribirla
 * (`writing`, quien la crea o la cambia): una unit cerrada que leyó o escribió
 * fuera antes de 16.0.0 se sigue leyendo, porque su evidencia es historia, y una
 * abierta que escribe fuera no se abre (`unitWriteOutsideProblem`).
 */
export async function validatePathScope(root, item, { writing = false } = {}) {
  if (!writing) return item;
  const problem = await unitWriteOutsideProblem(root, item);
  if (problem) throw Object.assign(new Error(problem), { code: "WRITE-OUTSIDE-PROJECT" });
  // La interfaz es del agente UI/UX (R2, 14.0.0).
  const ui = await uiPathsProblem(root, item, unitWritePaths(item));
  if (ui) throw Object.assign(new Error(ui.message), { code: ui.code });
  for (const value of item.read_set ?? []) {
    const child = relative(root, resolve(root, value));
    if (child.startsWith("..") || isAbsolute(child)) throw new Error(t`work-item.read_set sale de la instalación: ${value}`);
  }
  return item;
}

function normalizeRelations(relations = []) {
  if (!Array.isArray(relations)) throw usageError(t("work-item.relations debe ser una lista"));
  return relations.map((relation, index) => {
    const value = assertObject(relation, `work-item.relations[${index}]`);
    if (value.type !== "RELATED-FOLLOW-UP") throw new Error(t`Relacion desconocida: ${value.type}`);
    if (!RELATION_DIRECTIONS.has(value.direction)) throw new Error(t`Direccion de relacion desconocida: ${value.direction}`);
    assertString(value.work_item_id, `work-item.relations[${index}].work_item_id`, { pattern: UNIT_REF });
    assertString(value.finding_id, `work-item.relations[${index}].finding_id`, { pattern: ID });
    return value;
  });
}

function normalizeSecurityProfile(profile, tests) {
  if (profile === null || profile === undefined) return null;
  const value = assertObject(profile, "work-item.security");
  if (value.level !== "L5") throw new Error(t("work-item.security.level debe ser L5"));
  if (!new Set(["passive", "active"]).has(value.mode)) throw new Error(t("work-item.security.mode debe ser passive o active"));
  if (!new Set(["discovery", "mitigation-retest"]).has(value.phase)) throw new Error(t("work-item.security.phase desconocida"));
  const surfaces = [...new Set(assertStringArray(value.surfaces ?? [], "work-item.security.surfaces"))].sort();
  if (!surfaces.length) throw new Error(t("L5 requiere al menos una superficie de seguridad"));
  assertString(value.rollback, "work-item.security.rollback", { min: 12 });
  assertString(value.safe_test, "work-item.security.safe_test", { min: 3 });
  if (!tests.includes(value.safe_test)) throw new Error(t("work-item.security.safe_test debe existir en work-item.tests"));
  return value;
}

export function validateWorkItem(value) {
  const item = assertObject(value, "work-item");
  if (item.schema_version !== UNIT_SCHEMA_VERSION) {
    // Una unit anterior la convierte upgrade, viva o archivada: no se lee de dos formas.
    throw new Error(/^1\.[0-6]\.0$/.test(item.schema_version)
      ? t`WORK-ITEM-SCHEMA-OUTDATED: ${item.id ?? "work-item"} está en el schema ${item.schema_version}, anterior al vigente; nilo upgrade --apply la lleva a ${UNIT_SCHEMA_VERSION}`
      : t`work-item.schema_version desconocido: ${item.schema_version}`);
  }
  assertString(item.id, "work-item.id", { pattern: UNIT_REF });
  assertString(item.goal, "work-item.goal", { min: 12 });
  if (!STATUSES.has(item.status)) throw new Error(t`work-item.status desconocido: ${item.status}`);
  if (!RISKS.has(item.risk)) throw new Error(t`work-item.risk desconocido: ${item.risk}`);
  normalizePaths(item.read_set, "work-item.read_set");
  normalizePaths(item.write_set, "work-item.write_set");
  const codeContract = normalizeKindAndCodeUnit(item, { legacy: item.kind === undefined });
  if (item.plan_signals !== undefined && (!Array.isArray(item.plan_signals) || !item.plan_signals.length
    || item.plan_signals.some((signal) => !PLAN_LINT_SIGNALS.includes(signal)) || new Set(item.plan_signals).size !== item.plan_signals.length)) {
    throw new Error(t`work-item.plan_signals son las señales con que se registró, sin repetir: ${PLAN_LINT_SIGNALS.join(", ")}`);
  }
  if (item.visual !== undefined && (item.kind !== "code" || typeof item.visual !== "boolean")) {
    throw new Error(t("work-item.visual debe ser boolean y sólo se admite con kind=code"));
  }
  // Un perfil sólo existe para una unit de código y sólo vale si es lo que el
  // code_unit y la declaración del planner derivan: la ruta no se escribe a mano.
  if (item.execution_profile !== undefined && item.execution_profile !== null) {
    if (!admitsField("execution_profile", item.kind)) throw new Error(t("EXECUTION-PROFILE-KIND-MISMATCH: execution_profile sólo se admite con kind=code"));
    assertExecutionProfile(item.execution_profile, codeContract.code_unit, item.id);
  }
  assertStringArray(item.acceptance ?? [], "work-item.acceptance");
  assertStringArray(item.tests ?? [], "work-item.tests");
  normalizeRelations(item.relations ?? []);
  if (item.assigned_role !== undefined && item.assigned_role !== null && !ASSIGNABLE_ROLES.has(item.assigned_role)) throw retiredRoleError(item.assigned_role) ?? new Error(t`work-item.assigned_role desconocido: ${item.assigned_role}`);
  const dependencies = item.depends_on ?? [];
  if (!Array.isArray(dependencies)) throw usageError(t("work-item.depends_on debe ser una lista"));
  for (const dependency of dependencies) {
    // Las peticiones entre servicios salen en 16.0.0 (U4): la que quedó la quita upgrade.
    if (typeof dependency === "string" && dependency.startsWith("request:")) {
      throw new Error(t(p`REQUEST-DEPENDENCY-RETIRED: ${item.id ?? "work-item"} espera ${dependency}, una petición a otro servicio; las peticiones ya no existen `,
        "y nilo upgrade --apply quita esa dependencia y la lista para replanificarla"));
    }
    // Una parte de una initiative compartida (S3, 22.0.0): part:<compartida>/<proyecto>.
    if (!isPartRef(dependency)) assertString(dependency, "work-item.depends_on", { pattern: UNIT_REF });
  }
  const security = normalizeSecurityProfile(item.security ?? null, item.tests ?? []);
  if (item.risk === "l5" && !security) throw new Error(t("work-item L5 requiere perfil security"));
  if (item.risk !== "l5" && security) throw new Error(t("perfil security sólo se admite para riesgo l5"));

  // Lo que la unit necesita de otro proveedor (W1, 21.3.0): opcional; sin él, nada.
  if (item.needs_external !== undefined && item.needs_external !== null) {
    const problems = externalNeedProblems(item.needs_external);
    if (problems.length) throw new Error(`work-item.needs_external: ${problems.join("; ")}`);
  }
  // Las notas que resuelve (NT2, 1.4.0): que existan y sigan abiertas lo comprueba quien escribe (`assertNotesLinkable`).
  if (item.notes !== undefined) {
    if (!Array.isArray(item.notes)) throw usageError(t("work-item.notes debe ser una lista de números de nota (N-NNN)"));
    for (const note of item.notes) assertString(note, "work-item.notes", { pattern: NOTE_ID });
    if (new Set(item.notes).size !== item.notes.length) throw new Error(t("work-item.notes repite una nota"));
  }
  if (item.structure_decision !== undefined) {
    const decision = assertObject(item.structure_decision, "work-item.structure_decision");
    if (typeof decision.decision !== "string" || decision.decision.trim().length < 12) {
      throw new Error(t("work-item.structure_decision.decision dice en al menos 12 caracteres por qué no se reorganiza ahora"));
    }
    assertString(decision.decided_at, "work-item.structure_decision.decided_at");
    const extra = Object.keys(decision).filter((key) => !["decision", "decided_at"].includes(key));
    if (extra.length) throw new Error(t`work-item.structure_decision no admite ${extra.join(", ")}`);
  }
  // `human_gate`, `awaiting_owner` y `owner_decisions` son de 7.x: upgrade los
  // convierte en las units abiertas (M1) y nadie los lee, así que no se validan.
  // Decisiones de rol (F1, 8.0.0): las registra el planner delegado (antes de 9.0.0, también el architect).
  if (item.decisions !== undefined && !(Array.isArray(item.decisions) && item.decisions.every((entry) => entry && typeof entry === "object"
    && typeof entry.role === "string" && typeof entry.agent_id === "string" && typeof entry.decision === "string"
    && Number.isFinite(Date.parse(entry.decided_at))))) {
    throw usageError(t("work-item.decisions debe ser una lista de { role, agent_id, decision, decided_at }"));
  }
  // Quién creó la unit (10.0.0): null en las anteriores, que no lo guardaban. El
  // planner la crea con su delegación; el orchestrator, con su sesión (F1, 15.0.0).
  if (item.created_by === undefined) throw new Error(t("work-item.created_by es obligatorio: quién la creó, o null si no se sabe"));
  if (item.created_by !== null) {
    const creator = assertObject(item.created_by, "work-item.created_by");
    const keys = ["agent_id", Object.hasOwn(creator, "session_id") ? "session_id" : "delegation_id", "planning_context"];
    for (const key of keys) assertString(creator[key], `work-item.created_by.${key}`);
    const extra = Object.keys(creator).filter((key) => !keys.includes(key));
    if (extra.length) throw new Error(t`work-item.created_by no admite ${extra.join(", ")}`);
  }
  // La constancia de work:remove (10.0.0): la lleva la unit retirada, y sólo ella.
  if ((item.status === "REMOVED") !== (item.removal !== undefined)) {
    throw new Error(item.removal === undefined ? t("work-item REMOVED requiere removal") : t("work-item.removal sólo se admite en una unit REMOVED"));
  }
  if (item.removal !== undefined) {
    const removal = assertObject(item.removal, "work-item.removal");
    // La retira el planner con su delegación o el orchestrator con su sesión (F1, 15.0.0).
    const by = Object.hasOwn(removal, "session_id") ? "session_id" : "delegation_id";
    for (const key of ["reason", "agent_id", by, "removed_at", "status_when_removed"]) assertString(removal[key], `work-item.removal.${key}`);
    const extra = Object.keys(removal).filter((key) => !REMOVAL_KEYS.includes(key));
    if (extra.length) throw new Error(t`work-item.removal no admite ${extra.join(", ")}`);
    if (removal.moved_to !== undefined) assertString(removal.moved_to, "work-item.removal.moved_to", { pattern: UNIT_REF });
  }
  // La unit que work:split recreó en otra initiative (PL2, 1.4.1): de cuál viene, por qué y cuándo.
  if (item.moved_from !== undefined) {
    const moved = assertObject(item.moved_from, "work-item.moved_from");
    assertString(moved.work_item_id, "work-item.moved_from.work_item_id", { pattern: UNIT_REF });
    for (const key of ["initiative_id", "reason", "moved_at"]) assertString(moved[key], `work-item.moved_from.${key}`);
    const extra = Object.keys(moved).filter((key) => !MOVED_FROM_KEYS.includes(key));
    if (extra.length) throw new Error(t`work-item.moved_from no admite ${extra.join(", ")}`);
  }
  if (item.deliverable !== undefined && item.deliverable !== null && !DELIVERABLES.has(item.deliverable)) {
    throw new Error(t`work-item.deliverable desconocido: ${item.deliverable}`);
  }
  // Una unit kind=code recorre el ciclo developer→auditor y se certifica
  // ejecutando su acceptance.test_command. Un informe no se certifica
  // ejecutando nada, así que declararlo aquí es decir que el ciclo va a probar
  // algo que no puede probar. Se rechaza al crearla, no al entregarla.
  if (item.deliverable === "report" && item.kind === "code") {
    throw new Error(t("CODE-UNIT-DELIVERABLE-MISMATCH: una unit kind=code entrega código ejecutable; ",
      "para un informe usa kind=general con el rol que lo escribe, o parte la unit en las dos entregas"));
  }
  // La constancia de work:update (10.0.0): una entrada por cambio, y sólo crece.
  // Sustituye a `risk_corrections` y `contract_amendments`, que upgrade trae aquí.
  if (!Array.isArray(item.changes)) throw usageError(t("work-item.changes debe ser una lista"));
  return { ...item, ...codeContract };
}

export async function addWorkItem({ project = ".", id, goal, risk, readSet = [], writeSet = [], acceptance = [], tests = [], initiativeId = null,
  initiativePurpose, initiativeRelease, initiativeSignals, stream, streamTitle, securityMode = "passive", securityPhase = "discovery", securitySurfaces = [], rollback = null, safeTest = null, assignedRole = null, dependsOn = [], kind, codeUnit, visual, deliverable = null, executionProfile, needsExternal = null, structureDecision = null, notes = [],
  phase, phaseTitle, phaseKind, phaseDeliverable, phaseExitCriteria, session, sessionTitle, sessionGoal, block, blockTitle, blockScope, dryRun = false,
  agentId, claimId, delegationId, planningContext, sessionId }) {
  const root = await resolveProject(project);
  if (!(await exists(harnessPaths(root).config))) throw new Error(t("Nilo no esta instalado"));
  // La autoridad va primero, siempre. Quien no puede planificar no tiene por
  // que enterarse de si su ubicacion era valida: el rechazo por autoridad es
  // cerrado y no se puede sondear con peticiones bien formadas.
  const authority = await requirePlanningAuthority(root, { agentId, claimId, delegationId, planningContext, sessionId, touches: [initiativeId],
    adds: initiativeId });
  const declaration = streamTitle === undefined ? stream : { id: stream, title: streamTitle };
  const created = await createWorkItem(root, { id, goal, risk, readSet, writeSet, acceptance, tests, initiativeId, initiativePurpose, initiativeRelease, initiativeSignals, stream: declaration, requireStream: true, securityMode, securityPhase,
    securitySurfaces, rollback, safeTest, assignedRole, dependsOn, kind, codeUnit, visual, deliverable, executionProfile, needsExternal, structureDecision, notes, phase, phaseTitle,
    phaseKind, phaseDeliverable, phaseExitCriteria, session, sessionTitle, sessionGoal, block, blockTitle, blockScope, dryRun,
    createdBy: creatorOf(planningActor(authority)) });
  // Quien planifica una initiative la lleva (SS1, 1.8.0): el fin de turno sigue con ella.
  if (!dryRun) await carryInitiative(root, authority.session, initiativeId ?? (await getWorkItem(root, created.id)).initiative_id);
  return created;
}

/**
 * Crea la unit: valida, ubica, numera y escribe. No comprueba autoridad: la
 * comprueba `addWorkItem` (`work:add`), su único llamador, con la sesión del
 * orchestrator.
 */
async function createWorkItem(root, { id, goal, risk, readSet = [], writeSet = [], acceptance = [], tests = [], initiativeId = null,
  initiativePurpose, initiativeRelease, initiativeSignals, stream, securityMode = "passive", securityPhase = "discovery", securitySurfaces = [], rollback = null, safeTest = null, assignedRole = null, dependsOn = [], kind, codeUnit, visual, deliverable = null, executionProfile, needsExternal = null, structureDecision = null, notes = [],
  phase, phaseTitle, phaseKind, phaseDeliverable, phaseExitCriteria, session, sessionTitle, sessionGoal, block, blockTitle, blockScope, dryRun = false, createdBy, requireStream = false }) {
  const paths = harnessPaths(root);
  // 7.0.0: la referencia de la unit la asigna Nilo (`<initiative>/U-000`). Un id
  // elegido por el planner repetiría números y no diría el nivel.
  if (id !== undefined && id !== null) throw new Error(t`WORK-ADD-ID-ASSIGNED: Nilo asigna la referencia de la unit (${initiativeId ?? "INITIATIVE"}/U-000); quita --id`);
  if (codeUnit && typeof codeUnit === "object" && codeUnit.id !== undefined) {
    throw new Error(t("WORK-ADD-ID-ASSIGNED: code_unit.id es la referencia de la unit y la asigna Nilo; quítalo del code_unit"));
  }
  const placement = normalizePlacement({ initiativePurpose, initiativeRelease, initiativeSignals, phase, phaseTitle, phaseKind, phaseDeliverable, phaseExitCriteria, session, sessionTitle, sessionGoal, block, blockTitle, blockScope });
  // 5.0.0: la ubicacion dejo de ser una advertencia. 4.2.0 la admitia omitida
  // durante una ventana de migracion y sus notas anunciaron que la siguiente
  // major la rechazaria; esta es. Una unit que nace sin fase y bloque
  // reales nace fuera del plan, y el unico gate que lo cazaba -`close`- llegaba
  // al final, cuando el trabajo ya estaba hecho.
  if (!placement) throw new Error(requiredPlacementError(initiativeId));
  if (!initiativeId) throw new Error(t("UNIT-PLACEMENT-INITIATIVE-REQUIRED: una fase y un bloque viven dentro de una initiative; declara --initiative"));
  // El kind decide qué fase admite la unit: sin él no cabe en ninguna. Una unit
  // sin kind sólo existe en un proyecto anterior a los contratos de código.
  if (kind === undefined || kind === null) throw usageError(t("WORK-ITEM-KIND-REQUIRED: work:add exige --kind general|code"));
  // Una initiative nueva se nombra con un slug y no puede chocar con otra: se
  // comprueba antes de validar nada más, también en --dry-run.
  await assertInitiativeAvailable(root, initiativeId);
  if (stream !== undefined) {
    const prior = (await readInitiativeTree(root, initiativeId))?.tree ?? await readArchivedTree(root, initiativeId);
    const streamId = typeof stream === "string" ? stream : stream?.id;
    if (prior && prior.stream !== streamId) throw new Error(t("STREAM-ASSIGN-REQUIRED: una initiative existente conserva su frente; usa nilo stream:assign"));
    if (prior) stream = undefined;
    else placement.stream = (await prepareStream(root, stream, { summary: stream?.summary, sessionId: createdBy?.session_id })).stream.id;
  }
  const input = { goal, risk, readSet, writeSet, acceptance, tests, securityMode, securityPhase, securitySurfaces, rollback, safeTest,
    assignedRole, dependsOn, kind, codeUnit, visual, deliverable, executionProfile, needsExternal, structureDecision, notes, createdBy };
  // La fase decide qué trabajo admite: se le pasa lo que la unit declara.
  const shape = { goal, kind: kind ?? "general", assigned_role: assignedRole ?? (kind === "code" ? DEFAULT_CODE_ROLE : null), deliverable,
    write_set: normalizePaths(writeSet, "write_set") };
  const preview = await previewInitiativeUnit(root, initiativeId, shape, placement);
  const { item, definition, build } = await reviewNewWorkItem(root, input, preview.node.work_item_id);
  if (requireStream && stream === undefined && !(await readInitiativeTree(root, initiativeId)) && !(await readArchivedTree(root, initiativeId))) {
    throw new Error(t("STREAM-REQUIRED: una initiative nueva necesita placement.stream con id y título"));
  }
  // Una initiative no espera a otra (N2, 19.0.0): la unit no depende de una sin terminar de otra initiative.
  await assertNoCrossInitiativeWait(root, [{ id: item.id, initiative: initiativeId, item }]);
  // Trabajo nuevo sobre un punto caliente: antes su reorganización o la decisión de no hacerla (F2, 22.8.0).
  await assertHotspotsAddressed(root, item, initiativeId);
  // Lo que la arquitectura elegida protege no lo escribe una unit ajena a su adopción (A4, 22.8.0).
  definition.advisory.push(...await assertArchitectureAdmits(root, item, initiativeId));
  const baseline = testsWithoutChange(item, initiativeId, [...(await unitLocations(root)).values()]);
  if (baseline) definition.advisory.push(baseline);
  // La revisión del plan con la unit dentro (PL1, 1.5.0): en riesgo alto lo que la cruza mal con las demás no se registra.
  const signals = await unitPlanSignals(root, item, initiativeId);
  assertPlanSignals(signals);
  definition.advisory.push(...signalAdvisories(signals));
  // La unit guarda con qué señales se registró (ME1, 1.5.0): `metrics:flow` mide si se corrigieron después.
  const registered = [...new Set(signals.map((entry) => entry.signal))].sort();
  const stamped = (unit) => (registered.length ? { ...unit, plan_signals: registered } : unit);
  // --dry-run: todo lo anterior ya se validó, ubicación y numeración incluidas
  // (sobre una copia del árbol); lo que queda es escribir.
  if (dryRun) {
    return { dry_run: true, written: false, ...stamped(item), definition_review: definition, placement: locateUnitInTree(preview.tree, item.id) };
  }
  return withLock(paths.locks, "control", async () => {
    // Crear escribe la unit y el árbol: ninguno de la initiative puede estar cambiado por fuera.
    await assertStoreIntegrity(root, { initiatives: [initiativeId] });
    const locked = await previewInitiativeUnit(root, initiativeId, shape, placement);
    const prepared = stream === undefined ? null : await prepareStream(root, stream, { summary: stream?.summary, sessionId: createdBy?.session_id });
    const assigned = locked.node.work_item_id;
    const final = stamped(assigned === item.id ? item : build(assigned));
    const locations = await unitLocations(root);
    if (locations.has(final.id)) throw new Error(t`El work-item ya existe: ${final.id}`);
    const directory = await ensureInitiative(root, initiativeId);
    const taken = new Set([...locations.values()].map((entry) => entry.file.replace(/\.json$/, "")));
    const path = join(directory, unitFileName(final.id, taken));
    const record = { event: "work-add", actor: createdBy?.agent_id ?? null };
    await writeUnit(root, path, final, record);
    // Una ubicacion que el arbol rechaza no puede dejar la unit persistida sin
    // nodo que la contenga: seria una unit huerfana, invisible para el plan y
    // para `work:review`.
    try {
      const registered = await registerInitiativeUnit(root, initiativeId, final, placement, record);
      if (registered.node?.work_item_id !== final.id) throw new Error(t`UNIT-PLACEMENT-FAILED: el árbol asignó ${registered.node?.work_item_id} y la unit es ${final.id}`);
    } catch (error) {
      await removeUnitFile(root, path, record);
      throw error;
    }
    // La ubicacion se verifica leyendo el arbol ya escrito, no confiando en lo
    // que se pidio: si la insercion no dejo la unit donde dice, esto lo caza
    // aqui y no tres pasos mas tarde en `close`.
    const placementReview = await reviewUnitPlacement(root, initiativeId, final.id);
    if (!placementReview.ok) throw new Error(`UNIT-PLACEMENT-FAILED: ${placementReview.reason}`);
    if (prepared?.created) await saveStreams(root, prepared.registry);
    return { ...final, ref: final.id, path: relative(root, path).replaceAll("\\", "/"), definition_review: definition, placement_review: placementReview, streams: (await readStreams(root)).streams };
  });
}

/**
 * Una unit del árbol que compone Nilo (18.0.0): la exploración y su limpieza.
 * El árbol es fijo y la autoridad la comprobó quien llama (`nilo explore` con la
 * sesión del orchestrator, `explore:apply` con el claim del planner), así que no
 * pasa por el límite del orchestrator, que deja una sola unit por bloque.
 */
export async function createComposedUnit(root, spec, { createdBy }) {
  return createWorkItem(root, { ...spec, createdBy, authority: null });
}

/**
 * La unit que `work:add` crearía con esta referencia, validada entera —forma,
 * contrato de código, contratos externos, alcance, definición y
 * dependencias— sin autoridad, ubicación ni escritura, que son de `work:add`.
 * Devuelve también `build`, para rehacerla con otra referencia.
 */
/**
 * Pruebas de algo que ninguna unit va a cambiar (#75).
 *
 * En una initiative de rediseño de UI, el planner creó dos units de línea base
 * con 124 tests sobre utils que estaban en los `forbidden_paths` de todas las
 * siguientes: horas de develop, audit y debug para proteger código que nada iba
 * a tocar. La prueba se dimensiona por la superficie de cambio. Una unit de
 * código que sólo escribe pruebas se justifica por lo que prueba: si ninguna otra
 * unit abierta de su initiative escribe nada de lo que lee (fuera de las propias
 * pruebas), se avisa. No bloquea: el planner puede saber algo que el plan todavía
 * no dice, y `work:review` lo vuelve a mirar con el plan completo.
 */
export function testsWithoutChange(item, initiativeId, locations) {
  const writes = item.write_set ?? [];
  if (item.kind !== "code" || !writes.length || !writes.every(isTestPath)) return null;
  const subjects = [...new Set([...(item.read_set ?? []), ...(item.code_unit?.scope?.read_paths ?? [])])].filter((path) => !isTestPath(path));
  if (!subjects.length) return null;
  const changing = locations.filter((entry) => entry.initiative_id === initiativeId && entry.item.id !== item.id && isOpenStatus(entry.item.status))
    .flatMap((entry) => (entry.item.write_set ?? []).filter((path) => !isTestPath(path)));
  if (subjects.some((subject) => changing.some((write) => patternsIntersect(subject, write)))) return null;
  return t(p`sólo escribe pruebas, y ninguna otra unit abierta de ${initiativeId} escribe lo que prueban (${subjects.join(", ")}): `,
    "una línea base de código que no va a cambiar no protege ningún cambio. Prueba sólo lo que un write_set del plan toca, ",
    "o justifica en el execution_profile por qué hace falta");
}

export async function reviewNewWorkItem(root, { goal, risk: declaredRisk, readSet = [], writeSet = [], acceptance = [], tests = [],
  securityMode = "passive", securityPhase = "discovery", securitySurfaces = [], rollback = null, safeTest = null, assignedRole = null, dependsOn = [],
  kind, codeUnit, visual, deliverable = null, executionProfile, needsExternal = null, structureDecision = null, notes = [], createdBy = null }, ref) {
  // Sin riesgo declarado, el que exige su alcance (E2, 20.1.0).
  const risk = declaredRisk ?? undeclaredRisk(normalizePaths(writeSet, "write_set"));
  // Una unit de código nace con su perfil: lo observable se deriva del
  // code_unit y sólo lo semántico lo declara el planner. Una unit que no es de
  // código no tiene perfil que declarar.
  if (kind !== "code" && executionProfile !== undefined) {
    throw new Error(t("EXECUTION-PROFILE-KIND-MISMATCH: el perfil de ejecución sólo se declara con kind=code"));
  }
  // El peso que el árbol tiene ahora (T1, 22.8.0): lo nuevo del write-set no agranda la unit y lo pesado es una señal del perfil.
  const planned = await plannedWeight(root, kind === "code" && Array.isArray(codeUnit?.scope?.write_paths) ? codeUnit.scope.write_paths
    : Array.isArray(writeSet) ? writeSet : []);
  // Por qué no se reorganiza ahora el punto caliente que toca (F2, 22.8.0): sólo en una unit de código.
  const decided = normalizeStructureDecision(structureDecision, kind);
  // La unit se valida con la referencia que recibiría ahora; bajo el lock se
  // vuelve a asignar y, si otro work:add se adelantó, se revalida con la suya.
  const build = (ref) => {
    const unit = codeUnit === undefined || codeUnit === null || typeof codeUnit !== "object" ? codeUnit : { ...codeUnit, id: ref };
    // Sin code_unit no hay nada que derivar: validateWorkItem rechaza esa unit
    // con CODE-UNIT-REQUIRED, que es el error que quien la escribe debe ver.
    const profiled = kind === "code" && unit !== undefined && unit !== null
      ? { execution_profile: deriveExecutionProfile(validateCodeUnit(unit), executionProfile, { heavyFiles: planned.heavy_files }) }
      : {};
    return validateWorkItem({
      $schema: "../schema/work-item.schema.json",
      schema_version: UNIT_SCHEMA_VERSION,
      id: ref,
      goal,
      ...(kind === undefined ? {} : { kind }),
      ...(unit === undefined ? {} : { code_unit: unit }),
      ...(visual === undefined ? {} : { visual }),
      ...profiled,
      deliverable,
      status: "READY",
      risk,
      read_set: normalizePaths(readSet, "read_set"),
      write_set: normalizePaths(writeSet, "write_set"),
      acceptance,
      tests,
      relations: [],
      // developer es el único rol válido para kind=code: exigirlo explícito sólo
      // añadía un rechazo. Un rol distinto declarado sigue rechazándose.
      assigned_role: assignedRole ?? (kind === "code" ? DEFAULT_CODE_ROLE : null),
      depends_on: [...new Set(dependsOn)].sort(),
      ...(needsExternal === null || needsExternal === undefined ? {} : { needs_external: needsExternal }),
      ...(decided ? { structure_decision: decided } : {}),
      ...(Array.isArray(notes) && notes.length ? { notes: [...new Set(notes)].sort() } : notes === undefined || Array.isArray(notes) ? {} : { notes }),
      security: risk === "l5" ? {
        level: "L5",
        mode: securityMode,
        phase: securityPhase,
        surfaces: [...new Set(securitySurfaces)].sort(),
        rollback,
        safe_test: safeTest,
        grants_automatic_permission: false,
      } : null,
      // Quién la creó, de la autoridad que work:add comprobó; null es «no se
      // sabe» (una unit sembrada sin planner). El instante es `created_at`.
      created_by: createdBy,
      changes: [],
      created_at: now(),
      updated_at: now(),
    });
  };
  const item = build(ref);
  await validateExternalContractsForUnit({ project: root, unit: item.code_unit });
  await validatePathScope(root, item, { writing: true });
  await assertNotesLinkable(root, item.notes ?? []);
  // Una unit mal definida arrastra su defecto a todo lo que viene despues: el
  // auditor ejecuta su aceptacion y el gate de auditoria lee su riesgo.
  const definition = reviewDefinition(item, { created: planned.created });
  if (!definition.ok) throw new Error(`UNIT-DEFINITION-INCOMPLETE: ${definition.blocking.join("; ")}`);
  for (const dependency of item.depends_on) {
    if (dependency === item.id) throw new Error(t("Una unit no puede depender de sí misma"));
    if (isPartRef(dependency)) {
      if ((await partVerdict(dependency)).status === null) throw new Error(t`depends_on: ${dependency} no es un encargo del hub de esta máquina (nilo initiative:share lo crea)`);
    } else await getWorkItem(root, dependency);
  }
  return { item, definition, build };
}

/**
 * `work:add --from FILE` (W1, 5.12.0): la unit en un fichero, validada entera.
 *
 * Crear una unit de código costó siete intentos: cada ejecución devolvía el
 * primer error y callaba los demás, y `--read/--write/--accept/--test` repetían
 * lo que el `code_unit` ya decía. Aquí se revisa el fichero completo y se
 * devuelven todos los errores juntos, cada uno con su campo y un ejemplo, y en
 * una unit de código el alcance, la aceptación, los tests y el rol se derivan
 * del `code_unit`: si además vienen escritos, tienen que coincidir.
 */
/** Lo que declara un nodo nuevo en claves planas de `--from`: `initiative_purpose`, `phase_kind`, `block_scope`… */
const FLAT_DECLARATIONS = Object.entries(NODE_DECLARATIONS).flatMap(([level, fields]) => Object.keys(fields)
  .map((field) => [`${level}_${field}`, level, field]));
/** La sesión salió del árbol (9.0.0): sus claves se leen sólo para rechazarlas con la forma nueva. */
const RETIRED_PLACEMENT_KEYS = Object.freeze(["session", "session_title", "session_goal"]);
const PLACEMENT_KEYS = ["initiative", "initiative_signals", "stream", "phase", "phase_title", "block", "block_title", ...FLAT_DECLARATIONS.map(([key]) => key), ...RETIRED_PLACEMENT_KEYS];
const SPEC_KEYS = new Set(["id", "goal", "kind", "visual", "risk", "deliverable", "placement", ...PLACEMENT_KEYS, "execution_profile", "code_unit", "depends_on",
  "read_set", "write_set", "acceptance", "tests", "assigned_role", "security", "needs_external", "structure_decision", "notes"]);
const DECLARATION_EXAMPLES = Object.freeze({ kind: '"desarrollo"', deliverable: t('"El helper de rutas normalizado y probado"'),
  exit_criteria: t('"La suite del helper pasa en verde"'), goal: t('"Normalizar las rutas del helper"'), scope: '["src/paths.mjs"]' });
const EXAMPLES = Object.freeze({
  id: null, goal: t('"Normalizar las rutas del proyecto en el helper compartido"'), kind: t('"code" o "general"'),
  risk: t('"low", "medium" o "high"'), deliverable: t('"code" o "report"'), initiative: '"normalizacion-rutas"',
  phase: t('"P-000" (una fase que ya existe) o {"title":"Implementación","kind":"desarrollo","deliverable":"...","exit_criteria":"..."} (una nueva)'),
  block: t('"B-000" (un bloque que ya existe) o {"title":"Normalizar","scope":["src/paths.mjs"]} (uno nuevo)'), title: t('"Normalización de rutas"'),
  execution_profile: t('{"deterministic":true,"ambiguity":"low","architecture_dependency":false,"justification":"Cambio acotado con aceptación por comando"}'),
  depends_on: '["normalizacion-rutas/U-000"]', notes: '["N-001"]', code_unit: t('{"title":"...","scope":{...},"acceptance":{"checks":[...],"test_command":"npm test"}, ...} o "ruta/a/code-unit.json"'),
});

/** Una referencia válida de la initiative para revisar la unit antes de que Nilo le asigne la suya. */
const sampleRef = (initiative) => `${INITIATIVE_ID.test(initiative ?? "") ? initiative : "revision"}/U-000`;

const sameSet = (left, right) => JSON.stringify([...new Set(left)].sort()) === JSON.stringify([...new Set(right)].sort());

/**
 * La ubicación de un fichero `--from` (`work:add`, y `work:update` con
 * `placement`, A3 de 10.0.0): el objeto `placement` y, en `work:add`, sus claves
 * planas. Una clave que Nilo no lee no puede pasar por declarada.
 */
export function placementWhere(placement, fail, flat = {}) {
  const where = { ...(placement && typeof placement === "object" && !Array.isArray(placement) ? placement : {}) };
  for (const key of Object.keys(where)) if (!PLACEMENT_KEYS.includes(key)) fail(`placement.${key}`, t("no es un campo de la ubicación"), null);
  for (const key of PLACEMENT_KEYS) if (flat[key] !== undefined) where[key] ??= flat[key];
  return where;
}

/**
 * La initiative y cada nivel de la ubicación: el número de un nodo que existe o
 * uno nuevo con lo que declara. Devuelve los nodos nuevos; lo que la unit les
 * exige lo comprueba quien la ubica al leer el árbol.
 */
export function reviewPlacementNodes(where, fail) {
  const newNodes = {};
  if (typeof where.initiative !== "string" || !INITIATIVE_ID.test(where.initiative)) fail("placement.initiative", t`falta o tiene formato inválido: ${JSON.stringify(where.initiative)} (${describePattern(INITIATIVE_ID)})`);
  // Cada nivel referencia un nodo que existe por su número o declara uno nuevo;
  // el id de un nodo nuevo lo asigna Nilo.
  // Un nodo nuevo declara lo que lo define (tipo, entregable, objetivo,
  // ámbito); uno existente ya lo tiene. Contra un nodo existente lo que la unit
  // tiene que cumplir lo comprueba work:add al leer el árbol.
  const retired = RETIRED_PLACEMENT_KEYS.filter((key) => where[key] !== undefined);
  if (retired.length) fail(`placement.${retired[0]}`, SESSION_RETIRED_ERROR, null);
  for (const node of ["phase", "block"]) {
    const value = where[node]; const title = where[`${node}_title`];
    const flat = Object.fromEntries(FLAT_DECLARATIONS.filter(([key, level]) => level === node && where[key] !== undefined).map(([key, , field]) => [field, where[key]]));
    let declared = null;
    if (typeof value === "string") {
      if (!isNodeNumber(value, node)) fail(`placement.${node}`, t`${JSON.stringify(value)} no es un número de ${node} asignado por Nilo; referencia uno existente o declara uno nuevo con su título`);
      else if (title !== undefined && title !== null) fail(`placement.${node}_title`, t`${value} ya existe; un título sólo declara una ${node} nueva`, null);
      for (const field of Object.keys(flat)) fail(`placement.${node}_${field}`, t`${value} ya existe y lo tiene declarado; ${node}_${field} sólo declara una ${node} nueva`, null);
    } else if (value && typeof value === "object" && !Array.isArray(value)) {
      if (value.id !== undefined) fail(`placement.${node}.id`, t("una nueva no trae id: Nilo le asigna el número"), null);
      for (const field of Object.keys(value).filter((key) => !["id", "title", ...Object.keys(NODE_DECLARATIONS[node])].includes(key))) {
        fail(`placement.${node}.${field}`, t`no es un campo de una ${node} nueva (declara title, ${Object.keys(NODE_DECLARATIONS[node]).join(", ")})`, null);
      }
      if (typeof value.title !== "string" || value.title.trim().length < 3) fail(`placement.${node}.title`, t("necesita al menos 3 caracteres"), EXAMPLES.title);
      declared = { ...flat, ...value };
    } else if (value === undefined || value === null) {
      if (title === undefined || title === null) {
        if (!Object.keys(flat).length) { fail(`placement.${node}`, t("falta: referencia una existente o declara una nueva")); continue; }
        fail(`placement.${node}_title`, t("una nueva declara su título (al menos 3 caracteres)"), EXAMPLES.title);
      } else if (String(title).trim().length < 3) fail(`placement.${node}_title`, t("necesita al menos 3 caracteres"), EXAMPLES.title);
      declared = { ...flat, title };
    } else fail(`placement.${node}`, t`tiene formato inválido: ${JSON.stringify(value)}`);
    if (!declared) continue;
    newNodes[node] = declared;
    for (const { field, problem } of declarationErrors(node, declared)) fail(`placement.${node}.${field}`, problem, DECLARATION_EXAMPLES[field]);
  }
  return newNodes;
}

/** La ubicación de `where` con la forma de `normalizePlacement`, y su initiative. */
export const placementOptions = (where) => ({ initiativeId: where.initiative, initiativePurpose: where.initiative_purpose,
  initiativeRelease: where.initiative_release, initiativeSignals: where.initiative_signals, stream: where.stream, phase: where.phase, phaseTitle: where.phase_title,
  phaseKind: where.phase_kind, phaseDeliverable: where.phase_deliverable, phaseExitCriteria: where.phase_exit_criteria,
  block: where.block, blockTitle: where.block_title, blockScope: where.block_scope });

/** Los errores de un fichero `--from`, cada uno con su campo y, si lo hay, un ejemplo. */
export function specErrors() {
  const errors = [];
  return { errors, fail: (field, problem, example = EXAMPLES[field.split(".").at(-1)] ?? null) => errors.push({ field, problem, example }) };
}

export async function reviewWorkAddSpec({ project = ".", spec, codeUnit = undefined } = {}) {
  const root = await resolveProject(project);
  const { errors, fail } = specErrors();
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
    fail(t("(fichero)"), t("debe ser un objeto JSON con la unit"), '{"goal":"...","kind":"code","placement":{...},...}');
    return { errors, options: null };
  }
  for (const key of Object.keys(spec)) {
    if (key === "human_gate") {
      fail(key, t("ya no existe: lo que sólo decide el propietario es una pregunta del Human-Gate de la initiative ",
        "(nilo human-gate:add --initiative ID --from FILE)"), null);
    } else if (!SPEC_KEYS.has(key)) fail(key, t("no es un campo de work:add --from"), null);
  }
  const where = placementWhere(spec.placement, fail, spec);
  if (spec.id !== undefined) fail("id", t`Nilo asigna la referencia de la unit (${where.initiative ?? "INITIATIVE"}/U-000); quita id del fichero`, null);
  if (typeof spec.goal !== "string" || spec.goal.trim().length < 12) fail("goal", t("necesita al menos 12 caracteres que digan qué se entrega"));
  if (!UNIT_KINDS.has(spec.kind)) fail("kind", t`falta o es desconocido: ${JSON.stringify(spec.kind)}`);
  if (spec.risk !== undefined && !RISKS.has(spec.risk)) fail("risk", t`desconocido: ${JSON.stringify(spec.risk)} (${[...RISKS].join("|")})`);
  if (spec.deliverable !== undefined && spec.deliverable !== null && !DELIVERABLES.has(spec.deliverable)) fail("deliverable", t`desconocido: ${JSON.stringify(spec.deliverable)}`);
  if (spec.kind === "code" && spec.deliverable === "report") fail("deliverable", t("una unit kind=code entrega código ejecutable, no un informe"), '"code"');
  const newNodes = reviewPlacementNodes(where, fail);
  if (spec.needs_external !== undefined && spec.needs_external !== null) {
    for (const problem of externalNeedProblems(spec.needs_external)) fail("needs_external", problem);
  }
  if (spec.notes !== undefined && (!Array.isArray(spec.notes) || spec.notes.some((note) => typeof note !== "string" || !NOTE_ID.test(note)))) {
    fail("notes", t("es la lista de las notas que la unit resuelve, por su número"));
  }
  const dependencies = spec.depends_on ?? [];
  if (!Array.isArray(dependencies)) fail("depends_on", t("debe ser una lista de ids"));
  else {
    for (const dependency of dependencies) {
      if (typeof dependency === "string" && isPartRef(dependency)) {
        if ((await partVerdict(dependency)).status === null) fail("depends_on", t`${dependency} no es un encargo del hub de esta máquina (nilo initiative:share lo crea; nilo hub:sync baja lo último)`);
        continue;
      }
      if (typeof dependency !== "string" || !UNIT_REF.test(dependency)) { fail("depends_on", t`id inválido: ${JSON.stringify(dependency)}`); continue; }
      await getWorkItem(root, dependency).catch(() => fail("depends_on", t`no existe la unit ${dependency}`));
    }
  }
  let derived = {};
  if (spec.kind === "code") {
    const unit = codeUnit ?? spec.code_unit;
    if (unit === undefined || unit === null) fail("code_unit", t("kind=code exige el code_unit (el objeto o la ruta a su JSON)"));
    else if (unit && typeof unit === "object" && unit.id !== undefined) {
      fail("code_unit.id", t("es la referencia de la unit y la asigna Nilo; quítalo del code_unit"), null);
    } else {
      // Se revisa con una referencia de muestra: la real se asigna al crearla.
      const review = reviewCodeUnit(unit && typeof unit === "object" ? { ...unit, id: sampleRef(where.initiative) } : unit);
      for (const problem of review.errors) fail("code_unit", problem, null);
      if (review.ok) {
        derived = { read_set: review.unit.scope.read_paths, write_set: review.unit.scope.write_paths,
          acceptance: review.unit.acceptance.checks, tests: [review.unit.acceptance.test_command],
          assigned_role: isCodeRole(spec.assigned_role) ? spec.assigned_role : DEFAULT_CODE_ROLE };
        // Lo que el code_unit ya dice no se repite; si se repite, tiene que coincidir.
        for (const field of ["read_set", "write_set", "acceptance", "tests"]) {
          if (spec[field] !== undefined && (!Array.isArray(spec[field]) || !sameSet(spec[field], derived[field]))) {
            fail(field, t`contradice al code_unit, que declara ${JSON.stringify(derived[field])}; omítelo y se deriva`, JSON.stringify(derived[field]));
          }
        }
        if (spec.assigned_role !== undefined && spec.assigned_role !== null && !isCodeRole(spec.assigned_role)) {
          fail("assigned_role", t`kind=code se asigna a ${CODE_ROLES.join(t(" o "))}, no a ${spec.assigned_role}; omítelo y es ${DEFAULT_CODE_ROLE}`, '"developer"');
        }
      }
    }
    try { normalizeSemanticProfile(spec.execution_profile); }
    catch (error) { fail("execution_profile", error.message.replace(/^EXECUTION-PROFILE-[A-Z]+: /, "")); }
  } else if (spec.kind === "general") {
    if (spec.code_unit !== undefined && spec.code_unit !== null) fail("code_unit", t("sólo se admite con kind=code"), null);
    if (spec.execution_profile !== undefined) fail("execution_profile", t("sólo se declara con kind=code"), null);
    for (const field of ["read_set", "write_set", "acceptance", "tests"]) {
      if (spec[field] !== undefined && (!Array.isArray(spec[field]) || spec[field].some((value) => typeof value !== "string" || !value.trim()))) {
        fail(field, t("debe ser una lista de textos no vacíos"), '["docs/guia.md"]');
      }
    }
    if (Array.isArray(spec.write_set) && hasProductWriteSet(spec.write_set)) {
      fail("write_set", t("incluye rutas de producto: una unit que cambia producto es kind=code"), '["docs/guia.md"]');
    }
  }
  // Lo que la unit exige a sus nodos nuevos: que la fase la admita y que el
  // bloque cubra lo que escribe. Sólo con lo que ya es válido por sí mismo: un
  // deliverable desconocido o un rol que contradice al code_unit tienen su error.
  if (newNodes.phase && isPhaseKind(newNodes.phase.kind) && UNIT_KINDS.has(spec.kind)) {
    const mismatches = phaseKindMismatches(newNodes.phase.kind, { kind: spec.kind, deliverable: DELIVERABLES.has(spec.deliverable) ? spec.deliverable : null,
      assigned_role: spec.kind === "code" ? (isCodeRole(spec.assigned_role) ? spec.assigned_role : DEFAULT_CODE_ROLE) : spec.assigned_role ?? null });
    if (mismatches.length) fail("placement.phase.kind", t`PHASE-KIND-MISMATCH: ${newNodes.phase.kind} no admite ${mismatches.join(", ")}`, null);
  }
  const writeSet = spec.write_set ?? derived.write_set ?? [];
  // Sin `risk`, el mínimo que exige el alcance (E2, 20.1.0); uno desconocido ya es error.
  const risk = spec.risk ?? undeclaredRisk(Array.isArray(writeSet) ? writeSet.filter((path) => typeof path === "string") : []);
  if (newNodes.block && !declarationErrors("block", newNodes.block).length && Array.isArray(writeSet)) {
    const scope = normalizeScope(newNodes.block.scope);
    const outside = writeSet.filter((path) => typeof path === "string" && !scopeFitsWorkSet(scope, [path]));
    if (outside.length) fail("placement.block.scope", t`WORK-TREE-SCOPE: la unit escribe ${outside.join(", ")} fuera del ámbito del bloque (${scope.join(", ")})`, JSON.stringify(writeSet));
  }
  const options = { goal: spec.goal, kind: spec.kind, visual: spec.visual, risk, deliverable: spec.deliverable ?? null,
    ...placementOptions(where),
    dependsOn: Array.isArray(dependencies) ? dependencies : [],
    readSet: spec.read_set ?? derived.read_set ?? [], writeSet: spec.write_set ?? derived.write_set ?? [],
    acceptance: spec.acceptance ?? derived.acceptance ?? [], tests: spec.tests ?? derived.tests ?? [],
    assignedRole: spec.assigned_role ?? derived.assigned_role ?? null,
    needsExternal: spec.needs_external ?? null, structureDecision: spec.structure_decision ?? null, notes: spec.notes ?? [],
    ...(spec.kind === "code" ? { codeUnit: codeUnit ?? spec.code_unit, executionProfile: spec.execution_profile } : {}),
    ...(spec.security ? { securityMode: spec.security.mode, securityPhase: spec.security.phase, securitySurfaces: spec.security.surfaces ?? [],
      rollback: spec.security.rollback ?? null, safeTest: spec.security.safe_test ?? null } : {}) };
  // Con la forma bien, la definición de la unit se revisa entera también: sus
  // bloqueos son errores del mismo fichero y se devuelven con los demás.
  if (!errors.length) {
    try {
      const ref = sampleRef(options.initiativeId);
      const item = validateWorkItem({ schema_version: UNIT_SCHEMA_VERSION, id: ref, goal: options.goal, kind: options.kind, visual: options.visual,
        ...(options.kind === "code" ? { code_unit: { ...options.codeUnit, id: ref } } : {}), status: "READY", risk, deliverable: options.deliverable,
        read_set: normalizePaths(options.readSet, "read_set"), write_set: normalizePaths(options.writeSet, "write_set"),
        acceptance: options.acceptance, tests: options.tests, relations: [], assigned_role: options.assignedRole,
        depends_on: options.dependsOn, security: null, created_by: null, changes: [] });
      for (const problem of addOversizeSignals(reviewUnitDefinition(item), item).blocking) fail("definition", problem, null);
    } catch (error) {
      if (!/security/.test(error.message)) fail("definition", error.message, null);
    }
  }
  return { errors, options };
}

export function workAddSpecError(errors, source, code = "WORK-ADD-INVALID") {
  const lines = errors.map((entry) => `  - ${entry.field}: ${entry.problem}${entry.example ? t` (ejemplo: ${entry.example})` : ""}`);
  const error = usageError(t`${code}: ${errors.length} error(es) en ${source}; no se escribió nada:\n${lines.join("\n")}`);
  error.code = code;
  error.errors = errors;
  return error;
}

export async function addWorkItemFromSpec({ project = ".", spec, source = "--from", codeUnit, dryRun = false, agentId, claimId, delegationId, planningContext,
  sessionId } = {}) {
  const { errors, options } = await reviewWorkAddSpec({ project, spec, codeUnit });
  if (errors.length) throw workAddSpecError(errors, source);
  const root = await resolveProject(project);
  const current = (await readInitiativeTree(root, options.initiativeId))?.tree;
  const archived = await readArchivedTree(root, options.initiativeId);
  if (!current && !archived && options.stream === undefined) throw new Error(t("STREAM-REQUIRED: una initiative nueva necesita placement.stream con id y título"));
  const prior = current ?? archived;
  if (prior && options.stream !== undefined) {
    const id = typeof options.stream === "string" ? options.stream : options.stream?.id;
    if (id !== prior.stream) throw new Error(t("STREAM-ASSIGN-REQUIRED: una initiative existente conserva su frente; usa nilo stream:assign para cambiarlo"));
    options.stream = undefined;
  }
  return addWorkItem({ ...options, project, dryRun, agentId, claimId, delegationId, planningContext, sessionId });
}

export async function listWorkItems(project = ".") {
  const root = await resolveProject(project);
  const items = [];
  for (const entry of (await unitLocations(root)).values()) {
    items.push(await validatePathScope(root, validateWorkItem(entry.item)));
  }
  return items.sort((left, right) => left.id.localeCompare(right.id));
}

export async function getWorkItem(root, id) {
  assertString(id, "id", { pattern: UNIT_REF });
  // La identidad es el campo `id` del fichero, no su nombre: renombrarlo no
  // pierde la unit.
  const location = await unitLocation(root, id, { archived: true });
  if (!location) throw new Error(t`Work-item inexistente: ${id}`);
  return { path: location.path, initiative_id: location.initiative_id, archived: location.archived === true,
    item: await validatePathScope(root, validateWorkItem(location.item)) };
}

/**
 * Cambiar el contrato de una unit con perfil cambia lo observable (archivos,
 * módulos, comando): el perfil se re-deriva con la misma declaración del
 * planner en vez de quedar obsoleto o requerir escribirlo a mano.
 */
export function withDerivedProfile(item, patch) {
  if (patch.code_unit === undefined || !item.execution_profile || patch.execution_profile !== undefined) return patch;
  return { ...patch, execution_profile: deriveExecutionProfile(validateCodeUnit(patch.code_unit), semanticOf(item.execution_profile)) };
}

/**
 * Cambia campos de una unit. `record` es la constancia de la escritura en el
 * diario del almacén: el comando que la hace (`event`) y su agente (`actor`).
 */
export async function updateWorkItem(root, id, patch, authority = null, { event = "work-update", actor = authority?.agentId ?? null } = {}) {
  const { path, item, initiative_id: initiativeId } = await getWorkItem(root, id);
  const update = await withObservedWeight(root, item, withDerivedProfile(item, patch));
  if (Object.keys(update).some(needsPlanningAuthority)) {
    await requirePlanningAuthority(root, { ...authority, unitId: item.id });
  }
  const next = validateWorkItem({ ...item, ...update, id: item.id, updated_at: now() });
  if (TREE_FIELDS.some((field) => field in update)) await assertTreeAdmits(root, initiativeId, next);
  await writeUnit(root, path, next, { event, actor });
  return next;
}

/**
 * Cambiar lo que el árbol comprueba de una unit es mutar el árbol: se valida
 * con la unit cambiada dentro, antes de escribir nada, como en work:add y en
 * work:update con placement. Una unit que no está en el árbol activo no tiene árbol que validar.
 */
export async function assertTreeAdmits(root, initiativeId, next) {
  const found = await readInitiativeTree(root, initiativeId);
  if (!found || !locateUnitInTree(found.tree, next.id)) return;
  const items = new Map([...(await unitLocations(root)).values()].filter((entry) => entry.initiative_id === initiativeId).map((entry) => [entry.item.id, entry.item]));
  assertInitiativeTree(found.tree, items.set(next.id, next));
}

/**
 * Revisa la definicion de las units que YA existen, sin tocarlas. Sirve para ver
 * el estado real antes de decidir si un gate merece la pena, y para encontrar
 * las que se declararon mal en su dia.
 */
export async function reviewWorkItems(project = ".") {
  const root = await resolveProject(project);
  const items = await listWorkItems(root);
  const initiativeReport = await unregisteredInitiatives(root);
  const locations = await unitLocations(root);
  const reviewed = [];
  for (const item of items) {
    const review = addOversizeSignals(reviewUnitDefinition(item), item);
    const initiative = locations.get(item.id)?.initiative_id;
    const baseline = isClosed(item.status) ? null : testsWithoutChange(item, initiative, [...locations.values()]);
    if (baseline) review.advisory.push(baseline);
    const missing = initiativeReport.unregistered.includes(initiative);
    // La ubicacion viaja en cada fila y en un contador propio, pero NO se
    // mezcla con `advisory`: ese contador mide la definicion de la unit y
    // significa lo mismo que antes de esta version. Confundir las dos cosas
    // convertiria cada proyecto en migracion en un informe lleno de ruido y
    // dejaria `clean` sin querer decir nada. La ubicacion tiene su propia
    // superficie -`work:review`- y su propio bloqueo -`close`-.
    const placement = await reviewUnitPlacement(root, initiative, item.id);
    const base = missing
      ? { ...review, id: item.id, status: item.status, ok: false, blocking: [...review.blocking, t`initiative no registrada: ${initiative}`] }
      : { id: item.id, status: item.status, ...review };
    reviewed.push({ ...base, placement, placement_warning: placementWarning(placement) });
  }
  // Qué resuelve y publica cada initiative, y lo que la hace esperar a otra (N4, 19.0.0).
  const scope = await initiativeScope(root);
  return {
    schema_version: "1.0.0",
    units: reviewed.length,
    blocking: reviewed.filter((entry) => !entry.ok).length,
    advisory_only: reviewed.filter((entry) => entry.ok && entry.advisory.length).length,
    unplaced: reviewed.filter((entry) => !entry.placement.ok).length,
    clean: reviewed.filter((entry) => entry.ok && !entry.advisory.length).length,
    undeclared_initiatives: scope.undeclared.length,
    cross_initiative_dependencies: scope.cross_initiative.length,
    initiatives: scope,
    reviews: reviewed.sort((left, right) => left.id.localeCompare(right.id)),
  };
}

/**
 * Reporta qué units abiertas no alcanzan el estándar de definición vigente.
 * No modifica nada: es lectura pura e informe.
 * Reutiliza la lógica de reviewUnitDefinition (lo que ya valida work:add).
 */
export async function reportWorkDefinition(project = ".") {
  const root = await resolveProject(project);
  const items = await listWorkItems(root);
  const openItems = items.filter((item) => isOpenStatus(item.status));
  const reviewed = openItems.map((item) => ({ id: item.id, status: item.status, ...addOversizeSignals(reviewUnitDefinition(item), item) }));
  const scope = await initiativeScope(root);
  return {
    schema_version: "1.0.0",
    units: reviewed.length,
    conform: reviewed.filter((entry) => entry.ok).length,
    non_conform: reviewed.filter((entry) => !entry.ok).length,
    undeclared_initiatives: scope.undeclared.length,
    cross_initiative_dependencies: scope.cross_initiative.length,
    initiatives: scope,
    definitions: reviewed.sort((left, right) => left.id.localeCompare(right.id)).map((entry) => ({
      id: entry.id,
      status: entry.status,
      conform: entry.ok,
      reasons: entry.blocking.length ? entry.blocking : [],
      warnings: entry.advisory.length ? entry.advisory : [],
    })),
  };
}

export const workItemConstants = Object.freeze({ risks: [...RISKS], statuses: [...STATUSES] });

export function newRunId() {
  return `run-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
}
