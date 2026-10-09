import { isAbsolute, join, relative, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { INITIATIVE_ID, UNIT_REF, UPPER_ID, assertObject, describePattern, assertString, assertStringArray, readJson, sha256 } from "#core/json";
import { exists, harnessPaths, resolveProject, scopedRelativePath } from "#core/paths";
import { withLock } from "#core/lock";
import { discoverKnowledge } from "#knowledge/knowledge";
import { ASSIGNABLE_ROLE_IDS, retiredRoleError } from "#agents/roles";
import { assertInitiativeAvailable, ensureInitiative, previewInitiativeUnit, registerInitiativeUnit, removeUnitFile, unitFileName, unitLocation, unitLocations, unregisteredInitiatives, writeTree, writeUnit } from "#work/unit-storage";
import { NODE_FLAGS_BY_LEVEL, SESSION_RETIRED_ERROR, assertInitiativeTree, isNodeNumber, locateUnitInTree, normalizePlacement, placementWarning, readInitiativeTree, removeUnitFromTree, requiredPlacementError, reviewUnitPlacement } from "#work/unit-placement";
import { NODE_DECLARATIONS, declarationErrors, isPhaseKind, normalizeScope, phaseKindMismatches } from "#work/phase-kinds";
import { reviewUnitDefinition } from "#work/unit-definition";
import { isClosed, isOpenStatus, UNIT_STATUSES } from "#work/unit-states";
import { admitsField, CONTRACT_FIELDS, DERIVED_IN_CODE, needsPlanningAuthority, TREE_FIELDS, writableContract } from "#work/unit-fields";
import { pathsOverlap, reviewCodeUnit, scopeFitsWorkSet, validateCodeUnit } from "#execution/code-unit";
import { planningActor, requirePlanningAuthority } from "#work/planning-authority";
import { assertExecutionProfile, deriveExecutionProfile, isTestPath, normalizeSemanticProfile } from "#work/execution-profile";
import { validateExternalContractsForUnit } from "#knowledge/external-service-contracts";
import { requireApprover } from "#governance/owner-profile";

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
function addOversizeSignals(baseReview, item) {
  const signals = [];
  const declared = item?.risk ?? "medium";
  const writeSet = (item?.write_set ?? []).filter((v) => typeof v === "string" && v.trim());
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
      `write-set de ${writeSet.length} archivos excede lo típico para riesgo ${declared} ` +
      `(esperado <= ${limit}): revisa si hay múltiples entregables o si la unit podría dividirse`
    );
  }

  // Detectar múltiples aceptaciones que podrían indicar múltiples entregables
  // Nota: 4 aceptaciones es normal (4 criterios sobre 1 feature). 5+ es sospechoso.
  if (acceptance.length >= 5) {
    signals.push(
      `${acceptance.length} criterios de aceptación: verifica que todos hablen del MISMO entregable ` +
      `en lugar de múltiples features independientes`
    );
  }

  return {
    ...baseReview,
    advisory: [...baseReview.advisory, ...signals],
  };
}

const ID = UPPER_ID;
const RISKS = new Set(["docs", "low", "medium", "high", "critical", "l5"]);
const STATUSES = new Set(UNIT_STATUSES);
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
  return writeSet.some((path) => !/^(?:\.Nilo\/(?:docs|work|runtime|storage|knowledge|sessions|capabilities)(?:\/|$)|docs(?:\/|$)|[^/]+\.md$)/.test(path));
}

function assertCodeUnitAlignment(item, codeUnit) {
  // El work-item puede conservar un patrón más amplio por compatibilidad de
  // planificación, pero el contrato que ejecuta el flujo nunca puede leer o
  // escribir fuera de ese envolvente persistido.
  if (!scopeFitsWorkSet(item.read_set, codeUnit.scope.read_paths)) {
    throw new Error("CODE-UNIT-SCOPE-MISMATCH: code_unit.scope.read_paths sale de work-item.read_set");
  }
  if (!scopeFitsWorkSet(item.write_set, codeUnit.scope.write_paths)) {
    throw new Error("CODE-UNIT-SCOPE-MISMATCH: code_unit.scope.write_paths sale de work-item.write_set");
  }
  if (!(item.tests ?? []).includes(codeUnit.acceptance.test_command)) {
    throw new Error("CODE-UNIT-TEST-MISMATCH: work-item.tests debe incluir code_unit.acceptance.test_command");
  }
  if (item.assigned_role !== "developer") {
    throw new Error("CODE-UNIT-ROLE-MISMATCH: kind=code debe asignarse a developer");
  }
}

function normalizeKindAndCodeUnit(item, { legacy = false } = {}) {
  if (item.kind === undefined && legacy) return { kind: undefined, code_unit: item.code_unit };
  const kind = item.kind ?? "general";
  if (!UNIT_KINDS.has(kind)) throw new Error(`work-item.kind desconocido: ${kind}`);
  if (kind === "general" && hasProductWriteSet(item.write_set)) {
    throw new Error("CODE-UNIT-KIND-MISMATCH: una unit con write_set de producto debe declarar kind=code");
  }
  if (kind === "code") {
    if (item.code_unit === undefined || item.code_unit === null) throw new Error("CODE-UNIT-REQUIRED: kind=code exige code_unit");
    const codeUnit = validateCodeUnit(item.code_unit);
    if (codeUnit.id !== item.id) throw new Error(`CODE-UNIT-INVALID: code_unit.id debe coincidir con work-item.id (${item.id})`);
    assertCodeUnitAlignment(item, codeUnit);
    return { kind, code_unit: codeUnit };
  }
  if (item.code_unit !== undefined && item.code_unit !== null) throw new Error("CODE-UNIT-KIND-MISMATCH: code_unit solo se admite con kind=code");
  return { kind, code_unit: null };
}

function now() {
  return new Date().toISOString();
}

function normalizePaths(paths, label) {
  return [...new Set(assertStringArray(paths ?? [], label).map((path) => scopedRelativePath(path, label)))].sort();
}

async function validatePathScope(root, item) {
  const discovery = await discoverKnowledge(root);
  const scopeRoot = discovery.config.mode === "ecosystem" ? resolve(discovery.config.ecosystem_root) : root;
  for (const [field, values] of [["read_set", item.read_set], ["write_set", item.write_set]]) {
    for (const value of values) {
      const target = resolve(root, value);
      const child = relative(scopeRoot, target);
      if (child.startsWith("..") || isAbsolute(child)) {
        throw new Error(`work-item.${field} sale del alcance ${discovery.config.mode}: ${value}`);
      }
    }
  }
  return item;
}

function normalizeRelations(relations = []) {
  if (!Array.isArray(relations)) throw new Error("work-item.relations debe ser una lista");
  return relations.map((relation, index) => {
    const value = assertObject(relation, `work-item.relations[${index}]`);
    if (value.type !== "RELATED-FOLLOW-UP") throw new Error(`Relacion desconocida: ${value.type}`);
    if (!RELATION_DIRECTIONS.has(value.direction)) throw new Error(`Direccion de relacion desconocida: ${value.direction}`);
    assertString(value.work_item_id, `work-item.relations[${index}].work_item_id`, { pattern: UNIT_REF });
    assertString(value.finding_id, `work-item.relations[${index}].finding_id`, { pattern: ID });
    return value;
  });
}

function normalizeSecurityProfile(profile, tests) {
  if (profile === null || profile === undefined) return null;
  const value = assertObject(profile, "work-item.security");
  if (value.level !== "L5") throw new Error("work-item.security.level debe ser L5");
  if (!new Set(["passive", "active"]).has(value.mode)) throw new Error("work-item.security.mode debe ser passive o active");
  if (!new Set(["discovery", "mitigation-retest"]).has(value.phase)) throw new Error("work-item.security.phase desconocida");
  const surfaces = [...new Set(assertStringArray(value.surfaces ?? [], "work-item.security.surfaces"))].sort();
  if (!surfaces.length) throw new Error("L5 requiere al menos una superficie de seguridad");
  assertString(value.rollback, "work-item.security.rollback", { min: 12 });
  assertString(value.safe_test, "work-item.security.safe_test", { min: 3 });
  if (!tests.includes(value.safe_test)) throw new Error("work-item.security.safe_test debe existir en work-item.tests");
  return value;
}

export function validateWorkItem(value) {
  const item = assertObject(value, "work-item");
  if (!new Set(["1.0.0", "1.1.0", "1.2.0", "1.3.0"]).has(item.schema_version)) throw new Error(`work-item.schema_version desconocido: ${item.schema_version}`);
  assertString(item.id, "work-item.id", { pattern: UNIT_REF });
  assertString(item.goal, "work-item.goal", { min: 12 });
  if (!STATUSES.has(item.status)) throw new Error(`work-item.status desconocido: ${item.status}`);
  if (!RISKS.has(item.risk)) throw new Error(`work-item.risk desconocido: ${item.risk}`);
  normalizePaths(item.read_set, "work-item.read_set");
  normalizePaths(item.write_set, "work-item.write_set");
  const codeContract = normalizeKindAndCodeUnit(item, { legacy: item.kind === undefined });
  // Un perfil sólo existe para una unit de código y sólo vale si es lo que el
  // code_unit y la declaración del planner derivan: la ruta no se escribe a mano.
  if (item.execution_profile !== undefined && item.execution_profile !== null) {
    if (!admitsField("execution_profile", item.kind)) throw new Error("EXECUTION-PROFILE-KIND-MISMATCH: execution_profile sólo se admite con kind=code");
    assertExecutionProfile(item.execution_profile, codeContract.code_unit);
  }
  assertStringArray(item.acceptance ?? [], "work-item.acceptance");
  assertStringArray(item.tests ?? [], "work-item.tests");
  normalizeRelations(item.relations ?? []);
  if (item.assigned_role !== undefined && item.assigned_role !== null && !ASSIGNABLE_ROLES.has(item.assigned_role)) throw retiredRoleError(item.assigned_role) ?? new Error(`work-item.assigned_role desconocido: ${item.assigned_role}`);
  const dependencies = item.depends_on ?? [];
  if (!Array.isArray(dependencies)) throw new Error("work-item.depends_on debe ser una lista");
  for (const dependency of dependencies) assertString(dependency, "work-item.depends_on", { pattern: UNIT_REF });
  const security = normalizeSecurityProfile(item.security ?? null, item.tests ?? []);
  if (item.risk === "l5" && !security) throw new Error("work-item L5 requiere perfil security");
  if (item.risk !== "l5" && security) throw new Error("perfil security sólo se admite para riesgo l5");

  // `human_gate`, `awaiting_owner` y `owner_decisions` son de 7.x: upgrade los
  // convierte en las units abiertas (M1) y nadie los lee, así que no se validan.
  // Decisiones de rol (F1, 8.0.0): las registra el planner delegado (antes de 9.0.0, también el architect).
  if (item.decisions !== undefined && !(Array.isArray(item.decisions) && item.decisions.every((entry) => entry && typeof entry === "object"
    && typeof entry.role === "string" && typeof entry.agent_id === "string" && typeof entry.decision === "string"
    && Number.isFinite(Date.parse(entry.decided_at))))) {
    throw new Error("work-item.decisions debe ser una lista de { role, agent_id, decision, decided_at }");
  }
  // Quién creó la unit (10.0.0): null en las anteriores, que no lo guardaban.
  if (item.created_by !== undefined && item.created_by !== null) {
    const creator = assertObject(item.created_by, "work-item.created_by");
    const keys = ["agent_id", "delegation_id", "planning_context"];
    for (const key of keys) assertString(creator[key], `work-item.created_by.${key}`);
    const extra = Object.keys(creator).filter((key) => !keys.includes(key));
    if (extra.length) throw new Error(`work-item.created_by no admite ${extra.join(", ")}`);
  }
  if (item.deliverable !== undefined && item.deliverable !== null && !DELIVERABLES.has(item.deliverable)) {
    throw new Error(`work-item.deliverable desconocido: ${item.deliverable}`);
  }
  // Una unit kind=code recorre el ciclo developer→auditor y se certifica
  // ejecutando su acceptance.test_command. Un informe no se certifica
  // ejecutando nada, así que declararlo aquí es decir que el ciclo va a probar
  // algo que no puede probar. Se rechaza al crearla, no al entregarla.
  if (item.deliverable === "report" && item.kind === "code") {
    throw new Error("CODE-UNIT-DELIVERABLE-MISMATCH: una unit kind=code entrega código ejecutable; "
      + "para un informe usa kind=general con el rol que lo escribe, o parte la unit en las dos entregas");
  }
  // El historial de correcciones de riesgo es inmutable y sólo crece.
  if (item.risk_corrections !== undefined && !Array.isArray(item.risk_corrections)) {
    throw new Error("work-item.risk_corrections debe ser una lista");
  }
  // Igual que el de riesgo: la constancia de las enmiendas del contrato sólo crece.
  if (item.contract_amendments !== undefined && !Array.isArray(item.contract_amendments)) {
    throw new Error("work-item.contract_amendments debe ser una lista");
  }
  return { ...item, ...codeContract };
}

export async function addWorkItem({ project = ".", id, goal, risk = "medium", readSet = [], writeSet = [], acceptance = [], tests = [], initiativeId = null,
  securityMode = "passive", securityPhase = "discovery", securitySurfaces = [], rollback = null, safeTest = null, assignedRole = null, dependsOn = [], kind, codeUnit, deliverable = null, executionProfile,
  phase, phaseTitle, phaseKind, phaseDeliverable, phaseExitCriteria, session, sessionTitle, sessionGoal, block, blockTitle, blockScope, dryRun = false,
  agentId, claimId, delegationId, planningContext }) {
  const root = await resolveProject(project);
  if (!(await exists(harnessPaths(root).config))) throw new Error("Nilo no esta instalado");
  // La autoridad va primero, siempre. Quien no puede planificar no tiene por
  // que enterarse de si su ubicacion era valida: el rechazo por autoridad es
  // cerrado y no se puede sondear con peticiones bien formadas.
  const authority = await requirePlanningAuthority(root, { agentId, claimId, delegationId, planningContext, touches: [initiativeId] });
  return createWorkItem(root, { id, goal, risk, readSet, writeSet, acceptance, tests, initiativeId, securityMode, securityPhase,
    securitySurfaces, rollback, safeTest, assignedRole, dependsOn, kind, codeUnit, deliverable, executionProfile, phase, phaseTitle,
    phaseKind, phaseDeliverable, phaseExitCriteria, session, sessionTitle, sessionGoal, block, blockTitle, blockScope, dryRun,
    createdBy: planningActor(authority) });
}

/**
 * Crea la unit: valida, ubica, numera y escribe. No comprueba autoridad: la
 * comprueba `addWorkItem` (`work:add`) con la del planner, su único llamador.
 * Desde 9.0.0 el flash no crea units, así que no hay otra vía de creación.
 */
async function createWorkItem(root, { id, goal, risk = "medium", readSet = [], writeSet = [], acceptance = [], tests = [], initiativeId = null,
  securityMode = "passive", securityPhase = "discovery", securitySurfaces = [], rollback = null, safeTest = null, assignedRole = null, dependsOn = [], kind, codeUnit, deliverable = null, executionProfile,
  phase, phaseTitle, phaseKind, phaseDeliverable, phaseExitCriteria, session, sessionTitle, sessionGoal, block, blockTitle, blockScope, dryRun = false, createdBy }) {
  const paths = harnessPaths(root);
  // 7.0.0: la referencia de la unit la asigna Nilo (`<initiative>/U-000`). Un id
  // elegido por el planner repetiría números y no diría el nivel.
  if (id !== undefined && id !== null) throw new Error(`WORK-ADD-ID-ASSIGNED: Nilo asigna la referencia de la unit (${initiativeId ?? "INITIATIVE"}/U-000); quita --id`);
  if (codeUnit && typeof codeUnit === "object" && codeUnit.id !== undefined) {
    throw new Error("WORK-ADD-ID-ASSIGNED: code_unit.id es la referencia de la unit y la asigna Nilo; quítalo del code_unit");
  }
  const placement = normalizePlacement({ phase, phaseTitle, phaseKind, phaseDeliverable, phaseExitCriteria, session, sessionTitle, sessionGoal, block, blockTitle, blockScope });
  // 5.0.0: la ubicacion dejo de ser una advertencia. 4.2.0 la admitia omitida
  // durante una ventana de migracion y sus notas anunciaron que la siguiente
  // major la rechazaria; esta es. Una unit que nace sin fase y bloque
  // reales nace fuera del plan, y el unico gate que lo cazaba -`close`- llegaba
  // al final, cuando el trabajo ya estaba hecho.
  if (!placement) throw new Error(requiredPlacementError(initiativeId));
  if (!initiativeId) throw new Error("UNIT-PLACEMENT-INITIATIVE-REQUIRED: una fase y un bloque viven dentro de una initiative; declara --initiative");
  // El kind decide qué fase admite la unit: sin él no cabe en ninguna. Una unit
  // sin kind sólo existe en un proyecto anterior a los contratos de código.
  if (kind === undefined || kind === null) throw new Error("WORK-ITEM-KIND-REQUIRED: work:add exige --kind general|code");
  // Una initiative nueva se nombra con un slug y no puede chocar con otra: se
  // comprueba antes de validar nada más, también en --dry-run.
  await assertInitiativeAvailable(root, initiativeId);
  const input = { goal, risk, readSet, writeSet, acceptance, tests, securityMode, securityPhase, securitySurfaces, rollback, safeTest,
    assignedRole, dependsOn, kind, codeUnit, deliverable, executionProfile, createdBy };
  // La fase decide qué trabajo admite: se le pasa lo que la unit declara.
  const shape = { goal, kind: kind ?? "general", assigned_role: assignedRole ?? (kind === "code" ? "developer" : null), deliverable,
    write_set: normalizePaths(writeSet, "write_set") };
  const preview = await previewInitiativeUnit(root, initiativeId, shape, placement);
  const { item, definition, build } = await reviewNewWorkItem(root, input, preview.node.work_item_id);
  const baseline = testsWithoutChange(item, initiativeId, [...(await unitLocations(root)).values()]);
  if (baseline) definition.advisory.push(baseline);
  // --dry-run: todo lo anterior ya se validó, ubicación y numeración incluidas
  // (sobre una copia del árbol); lo que queda es escribir.
  if (dryRun) {
    return { dry_run: true, written: false, ...item, definition_review: definition, placement: locateUnitInTree(preview.tree, item.id) };
  }
  return withLock(paths.locks, "control", async () => {
    const assigned = (await previewInitiativeUnit(root, initiativeId, shape, placement)).node.work_item_id;
    const final = assigned === item.id ? item : build(assigned);
    const locations = await unitLocations(root);
    if (locations.has(final.id)) throw new Error(`El work-item ya existe: ${final.id}`);
    const directory = await ensureInitiative(root, initiativeId);
    const taken = new Set([...locations.values()].map((entry) => entry.file.replace(/\.json$/, "")));
    const path = join(directory, unitFileName(final.id, taken));
    await writeUnit(root, path, final, { event: "work-add" });
    // Una ubicacion que el arbol rechaza no puede dejar la unit persistida sin
    // nodo que la contenga: seria una unit huerfana, invisible para el plan y
    // para `work:placement`.
    try {
      const registered = await registerInitiativeUnit(root, initiativeId, final, placement);
      if (registered.node?.work_item_id !== final.id) throw new Error(`UNIT-PLACEMENT-FAILED: el árbol asignó ${registered.node?.work_item_id} y la unit es ${final.id}`);
    } catch (error) {
      await removeUnitFile(root, path, { event: "work-add" });
      throw error;
    }
    // La ubicacion se verifica leyendo el arbol ya escrito, no confiando en lo
    // que se pidio: si la insercion no dejo la unit donde dice, esto lo caza
    // aqui y no tres pasos mas tarde en `close`.
    const placementReview = await reviewUnitPlacement(root, initiativeId, final.id);
    if (!placementReview.ok) throw new Error(`UNIT-PLACEMENT-FAILED: ${placementReview.reason}`);
    return { ...final, ref: final.id, path: relative(root, path).replaceAll("\\", "/"), definition_review: definition, placement_review: placementReview };
  });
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
  if (subjects.some((subject) => changing.some((write) => pathsOverlap(subject, write)))) return null;
  return `sólo escribe pruebas, y ninguna otra unit abierta de ${initiativeId} escribe lo que prueban (${subjects.join(", ")}): `
    + "una línea base de código que no va a cambiar no protege ningún cambio. Prueba sólo lo que un write_set del plan toca, "
    + "o justifica en el execution_profile por qué hace falta";
}

export async function reviewNewWorkItem(root, { goal, risk = "medium", readSet = [], writeSet = [], acceptance = [], tests = [],
  securityMode = "passive", securityPhase = "discovery", securitySurfaces = [], rollback = null, safeTest = null, assignedRole = null, dependsOn = [],
  kind, codeUnit, deliverable = null, executionProfile, createdBy = null }, ref) {
  // Una unit de código nace con su perfil: lo observable se deriva del
  // code_unit y sólo lo semántico lo declara el planner. Una unit que no es de
  // código no tiene perfil que declarar.
  if (kind !== "code" && executionProfile !== undefined) {
    throw new Error("EXECUTION-PROFILE-KIND-MISMATCH: el perfil de ejecución sólo se declara con kind=code");
  }
  // La unit se valida con la referencia que recibiría ahora; bajo el lock se
  // vuelve a asignar y, si otro work:add se adelantó, se revalida con la suya.
  const build = (ref) => {
    const unit = codeUnit === undefined || codeUnit === null || typeof codeUnit !== "object" ? codeUnit : { ...codeUnit, id: ref };
    // Sin code_unit no hay nada que derivar: validateWorkItem rechaza esa unit
    // con CODE-UNIT-REQUIRED, que es el error que quien la escribe debe ver.
    const profiled = kind === "code" && unit !== undefined && unit !== null
      ? { execution_profile: deriveExecutionProfile(validateCodeUnit(unit), executionProfile) }
      : {};
    return validateWorkItem({
      $schema: "../schema/work-item.schema.json",
      schema_version: "1.3.0",
      id: ref,
      goal,
      ...(kind === undefined ? {} : { kind }),
      ...(unit === undefined ? {} : { code_unit: unit }),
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
      assigned_role: assignedRole ?? (kind === "code" ? "developer" : null),
      depends_on: [...new Set(dependsOn)].sort(),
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
      created_at: now(),
      updated_at: now(),
    });
  };
  const item = build(ref);
  await validateExternalContractsForUnit({ project: root, unit: item.code_unit });
  await validatePathScope(root, item);
  // Una unit mal definida arrastra su defecto a todo lo que viene despues: el
  // Quality Plan lee su aceptacion y el gate de auditoria lee su riesgo.
  const definition = addOversizeSignals(reviewUnitDefinition(item), item);
  if (!definition.ok) throw new Error(`UNIT-DEFINITION-INCOMPLETE: ${definition.blocking.join("; ")}`);
  for (const dependency of item.depends_on) {
    if (dependency === item.id) throw new Error("Una unit no puede depender de sí misma");
    await getWorkItem(root, dependency);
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
/** Lo que declara un nodo nuevo en claves planas de `--from`: `phase_kind`, `session_goal`, `block_scope`… */
const FLAT_DECLARATIONS = Object.entries(NODE_DECLARATIONS).flatMap(([level, fields]) => Object.keys(fields)
  .map((field) => [`${level}_${field}`, level, field]));
/** La sesión salió del árbol (9.0.0): sus claves se leen sólo para rechazarlas con la forma nueva. */
const RETIRED_PLACEMENT_KEYS = Object.freeze(["session", "session_title", "session_goal"]);
const PLACEMENT_KEYS = ["initiative", "phase", "phase_title", "block", "block_title", ...FLAT_DECLARATIONS.map(([key]) => key), ...RETIRED_PLACEMENT_KEYS];
const SPEC_KEYS = new Set(["id", "goal", "kind", "risk", "deliverable", "placement", ...PLACEMENT_KEYS, "execution_profile", "code_unit", "depends_on",
  "read_set", "write_set", "acceptance", "tests", "assigned_role", "security"]);
const DECLARATION_EXAMPLES = Object.freeze({ kind: '"desarrollo"', deliverable: '"El helper de rutas normalizado y probado"',
  exit_criteria: '"La suite del helper pasa en verde"', goal: '"Normalizar las rutas del helper"', scope: '["src/paths.mjs"]' });
const EXAMPLES = Object.freeze({
  id: null, goal: '"Normalizar las rutas del proyecto en el helper compartido"', kind: '"code" o "general"',
  risk: '"low", "medium" o "high"', deliverable: '"code" o "report"', initiative: '"normalizacion-rutas"',
  phase: '"P-000" (una fase que ya existe) o {"title":"Implementación","kind":"desarrollo","deliverable":"...","exit_criteria":"..."} (una nueva)',
  block: '"B-000" (un bloque que ya existe) o {"title":"Normalizar","scope":["src/paths.mjs"]} (uno nuevo; "audit":"block" lo audita entero)', title: '"Normalización de rutas"',
  execution_profile: '{"deterministic":true,"ambiguity":"low","architecture_dependency":false,"justification":"Cambio acotado con aceptación por comando"}',
  depends_on: '["normalizacion-rutas/U-000"]', code_unit: '{"title":"...","scope":{...},"acceptance":{"checks":[...],"test_command":"npm test"}, ...} o "ruta/a/code-unit.json"',
});

/** Una referencia válida de la initiative para revisar la unit antes de que Nilo le asigne la suya. */
const sampleRef = (initiative) => `${INITIATIVE_ID.test(initiative ?? "") ? initiative : "revision"}/U-000`;

const sameSet = (left, right) => JSON.stringify([...new Set(left)].sort()) === JSON.stringify([...new Set(right)].sort());

export async function reviewWorkAddSpec({ project = ".", spec, codeUnit = undefined } = {}) {
  const root = await resolveProject(project);
  const errors = [];
  const fail = (field, problem, example = EXAMPLES[field.split(".").at(-1)] ?? null) => errors.push({ field, problem, example });
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
    fail("(fichero)", "debe ser un objeto JSON con la unit", '{"goal":"...","kind":"code","placement":{...},...}');
    return { errors, options: null };
  }
  for (const key of Object.keys(spec)) {
    if (key === "human_gate") {
      fail(key, "se retiró en 8.0.0: lo que sólo decide el propietario es una pregunta del Human-Gate de la initiative "
        + "(nilo human-gate:add --initiative ID --from FILE)", null);
    } else if (!SPEC_KEYS.has(key)) fail(key, "no es un campo de work:add --from", null);
  }
  const where = { ...(spec.placement && typeof spec.placement === "object" ? spec.placement : {}) };
  // Una clave de la ubicación que Nilo no lee no puede pasar por declarada.
  for (const key of Object.keys(where)) if (!PLACEMENT_KEYS.includes(key)) fail(`placement.${key}`, "no es un campo de la ubicación", null);
  for (const key of PLACEMENT_KEYS) if (spec[key] !== undefined) where[key] ??= spec[key];
  if (spec.id !== undefined) fail("id", `Nilo asigna la referencia de la unit (${where.initiative ?? "INITIATIVE"}/U-000); quita id del fichero`, null);
  if (typeof spec.goal !== "string" || spec.goal.trim().length < 12) fail("goal", "necesita al menos 12 caracteres que digan qué se entrega");
  if (!UNIT_KINDS.has(spec.kind)) fail("kind", `falta o es desconocido: ${JSON.stringify(spec.kind)}`);
  const risk = spec.risk ?? "medium";
  if (!RISKS.has(risk)) fail("risk", `desconocido: ${JSON.stringify(risk)} (${[...RISKS].join("|")})`);
  if (spec.deliverable !== undefined && spec.deliverable !== null && !DELIVERABLES.has(spec.deliverable)) fail("deliverable", `desconocido: ${JSON.stringify(spec.deliverable)}`);
  if (spec.kind === "code" && spec.deliverable === "report") fail("deliverable", "una unit kind=code entrega código ejecutable, no un informe", '"code"');
  if (typeof where.initiative !== "string" || !INITIATIVE_ID.test(where.initiative)) fail("placement.initiative", `falta o tiene formato inválido: ${JSON.stringify(where.initiative)} (${describePattern(INITIATIVE_ID)})`);
  // Cada nivel referencia un nodo que existe por su número o declara uno nuevo;
  // el id de un nodo nuevo lo asigna Nilo.
  // Un nodo nuevo declara lo que lo define (tipo, entregable, objetivo,
  // ámbito); uno existente ya lo tiene. Contra un nodo existente lo que la unit
  // tiene que cumplir lo comprueba work:add al leer el árbol.
  const newNodes = {};
  const retired = RETIRED_PLACEMENT_KEYS.filter((key) => where[key] !== undefined);
  if (retired.length) fail(`placement.${retired[0]}`, SESSION_RETIRED_ERROR, null);
  for (const node of ["phase", "block"]) {
    const value = where[node]; const title = where[`${node}_title`];
    const flat = Object.fromEntries(FLAT_DECLARATIONS.filter(([key, level]) => level === node && where[key] !== undefined).map(([key, , field]) => [field, where[key]]));
    let declared = null;
    if (typeof value === "string") {
      if (!isNodeNumber(value, node)) fail(`placement.${node}`, `${JSON.stringify(value)} no es un número de ${node} asignado por Nilo; referencia uno existente o declara uno nuevo con su título`);
      else if (title !== undefined && title !== null) fail(`placement.${node}_title`, `${value} ya existe; un título sólo declara una ${node} nueva`, null);
      for (const field of Object.keys(flat)) fail(`placement.${node}_${field}`, `${value} ya existe y lo tiene declarado; ${node}_${field} sólo declara una ${node} nueva`, null);
    } else if (value && typeof value === "object" && !Array.isArray(value)) {
      if (value.id !== undefined) fail(`placement.${node}.id`, "una nueva no trae id: Nilo le asigna el número", null);
      for (const field of Object.keys(value).filter((key) => !["id", "title", ...Object.keys(NODE_DECLARATIONS[node])].includes(key))) {
        fail(`placement.${node}.${field}`, `no es un campo de una ${node} nueva (declara title, ${Object.keys(NODE_DECLARATIONS[node]).join(", ")})`, null);
      }
      if (typeof value.title !== "string" || value.title.trim().length < 3) fail(`placement.${node}.title`, "necesita al menos 3 caracteres", EXAMPLES.title);
      declared = { ...flat, ...value };
    } else if (value === undefined || value === null) {
      if (title === undefined || title === null) {
        if (!Object.keys(flat).length) { fail(`placement.${node}`, "falta: referencia una existente o declara una nueva"); continue; }
        fail(`placement.${node}_title`, "una nueva declara su título (al menos 3 caracteres)", EXAMPLES.title);
      } else if (String(title).trim().length < 3) fail(`placement.${node}_title`, "necesita al menos 3 caracteres", EXAMPLES.title);
      declared = { ...flat, title };
    } else fail(`placement.${node}`, `tiene formato inválido: ${JSON.stringify(value)}`);
    if (!declared) continue;
    newNodes[node] = declared;
    for (const { field, problem } of declarationErrors(node, declared)) fail(`placement.${node}.${field}`, problem, DECLARATION_EXAMPLES[field]);
  }
  const dependencies = spec.depends_on ?? [];
  if (!Array.isArray(dependencies)) fail("depends_on", "debe ser una lista de ids");
  else {
    for (const dependency of dependencies) {
      if (typeof dependency !== "string" || !UNIT_REF.test(dependency)) { fail("depends_on", `id inválido: ${JSON.stringify(dependency)}`); continue; }
      await getWorkItem(root, dependency).catch(() => fail("depends_on", `no existe la unit ${dependency}`));
    }
  }
  let derived = {};
  if (spec.kind === "code") {
    const unit = codeUnit ?? spec.code_unit;
    if (unit === undefined || unit === null) fail("code_unit", "kind=code exige el code_unit (el objeto o la ruta a su JSON)");
    else if (unit && typeof unit === "object" && unit.id !== undefined) {
      fail("code_unit.id", "es la referencia de la unit y la asigna Nilo; quítalo del code_unit", null);
    } else {
      // Se revisa con una referencia de muestra: la real se asigna al crearla.
      const review = reviewCodeUnit(unit && typeof unit === "object" ? { ...unit, id: sampleRef(where.initiative) } : unit);
      for (const problem of review.errors) fail("code_unit", problem, null);
      if (review.ok) {
        derived = { read_set: review.unit.scope.read_paths, write_set: review.unit.scope.write_paths,
          acceptance: review.unit.acceptance.checks, tests: [review.unit.acceptance.test_command], assigned_role: "developer" };
        // Lo que el code_unit ya dice no se repite; si se repite, tiene que coincidir.
        for (const field of ["read_set", "write_set", "acceptance", "tests"]) {
          if (spec[field] !== undefined && (!Array.isArray(spec[field]) || !sameSet(spec[field], derived[field]))) {
            fail(field, `contradice al code_unit, que declara ${JSON.stringify(derived[field])}; omítelo y se deriva`, JSON.stringify(derived[field]));
          }
        }
        if (spec.assigned_role !== undefined && spec.assigned_role !== null && spec.assigned_role !== "developer") {
          fail("assigned_role", `kind=code se asigna a developer, no a ${spec.assigned_role}; omítelo`, '"developer"');
        }
      }
    }
    try { normalizeSemanticProfile(spec.execution_profile); }
    catch (error) { fail("execution_profile", error.message.replace(/^EXECUTION-PROFILE-[A-Z]+: /, "")); }
  } else if (spec.kind === "general") {
    if (spec.code_unit !== undefined && spec.code_unit !== null) fail("code_unit", "sólo se admite con kind=code", null);
    if (spec.execution_profile !== undefined) fail("execution_profile", "sólo se declara con kind=code", null);
    for (const field of ["read_set", "write_set", "acceptance", "tests"]) {
      if (spec[field] !== undefined && (!Array.isArray(spec[field]) || spec[field].some((value) => typeof value !== "string" || !value.trim()))) {
        fail(field, "debe ser una lista de textos no vacíos", '["docs/guia.md"]');
      }
    }
    if (Array.isArray(spec.write_set) && hasProductWriteSet(spec.write_set)) {
      fail("write_set", "incluye rutas de producto: una unit que cambia producto es kind=code", '["docs/guia.md"]');
    }
  }
  // Lo que la unit exige a sus nodos nuevos: que la fase la admita y que el
  // bloque cubra lo que escribe. Sólo con lo que ya es válido por sí mismo: un
  // deliverable desconocido o un rol que contradice al code_unit tienen su error.
  if (newNodes.phase && isPhaseKind(newNodes.phase.kind) && UNIT_KINDS.has(spec.kind)) {
    const mismatches = phaseKindMismatches(newNodes.phase.kind, { kind: spec.kind, deliverable: DELIVERABLES.has(spec.deliverable) ? spec.deliverable : null,
      assigned_role: spec.kind === "code" ? "developer" : spec.assigned_role ?? null });
    if (mismatches.length) fail("placement.phase.kind", `PHASE-KIND-MISMATCH: ${newNodes.phase.kind} no admite ${mismatches.join(", ")}`, null);
  }
  const writeSet = spec.write_set ?? derived.write_set ?? [];
  if (newNodes.block && !declarationErrors("block", newNodes.block).length && Array.isArray(writeSet)) {
    const scope = normalizeScope(newNodes.block.scope);
    const outside = writeSet.filter((path) => typeof path === "string" && !scopeFitsWorkSet(scope, [path]));
    if (outside.length) fail("placement.block.scope", `WORK-TREE-SCOPE: la unit escribe ${outside.join(", ")} fuera del ámbito del bloque (${scope.join(", ")})`, JSON.stringify(writeSet));
  }
  const options = { goal: spec.goal, kind: spec.kind, risk, deliverable: spec.deliverable ?? null,
    initiativeId: where.initiative, phase: where.phase, phaseTitle: where.phase_title, phaseKind: where.phase_kind,
    phaseDeliverable: where.phase_deliverable, phaseExitCriteria: where.phase_exit_criteria,
    block: where.block, blockTitle: where.block_title, blockScope: where.block_scope,
    dependsOn: Array.isArray(dependencies) ? dependencies : [],
    readSet: spec.read_set ?? derived.read_set ?? [], writeSet: spec.write_set ?? derived.write_set ?? [],
    acceptance: spec.acceptance ?? derived.acceptance ?? [], tests: spec.tests ?? derived.tests ?? [],
    assignedRole: spec.assigned_role ?? derived.assigned_role ?? null,
    ...(spec.kind === "code" ? { codeUnit: codeUnit ?? spec.code_unit, executionProfile: spec.execution_profile } : {}),
    ...(spec.security ? { securityMode: spec.security.mode, securityPhase: spec.security.phase, securitySurfaces: spec.security.surfaces ?? [],
      rollback: spec.security.rollback ?? null, safeTest: spec.security.safe_test ?? null } : {}) };
  // Con la forma bien, la definición de la unit se revisa entera también: sus
  // bloqueos son errores del mismo fichero y se devuelven con los demás.
  if (!errors.length) {
    try {
      const ref = sampleRef(options.initiativeId);
      const item = validateWorkItem({ schema_version: "1.3.0", id: ref, goal: options.goal, kind: options.kind,
        ...(options.kind === "code" ? { code_unit: { ...options.codeUnit, id: ref } } : {}), status: "READY", risk, deliverable: options.deliverable,
        read_set: normalizePaths(options.readSet, "read_set"), write_set: normalizePaths(options.writeSet, "write_set"),
        acceptance: options.acceptance, tests: options.tests, relations: [], assigned_role: options.assignedRole,
        depends_on: options.dependsOn, security: null });
      for (const problem of addOversizeSignals(reviewUnitDefinition(item), item).blocking) fail("definition", problem, null);
    } catch (error) {
      if (!/security/.test(error.message)) fail("definition", error.message, null);
    }
  }
  return { errors, options };
}

export function workAddSpecError(errors, source) {
  const lines = errors.map((entry) => `  - ${entry.field}: ${entry.problem}${entry.example ? ` (ejemplo: ${entry.example})` : ""}`);
  const error = new Error(`WORK-ADD-INVALID: ${errors.length} error(es) en ${source}; no se escribió nada:\n${lines.join("\n")}`);
  error.code = "WORK-ADD-INVALID";
  error.errors = errors;
  return error;
}

export async function addWorkItemFromSpec({ project = ".", spec, source = "--from", codeUnit, dryRun = false, agentId, claimId, delegationId, planningContext } = {}) {
  const { errors, options } = await reviewWorkAddSpec({ project, spec, codeUnit });
  if (errors.length) throw workAddSpecError(errors, source);
  return addWorkItem({ ...options, project, dryRun, agentId, claimId, delegationId, planningContext });
}

/**
 * Reubica una unit existente en una fase, sesion y bloque reales.
 *
 * Es la salida para las units huérfanas que `work:reconcile` bloquea: las que
 * no están en ningún bloque, como las de un almacén sin árbol. Mover una unit
 * es planificacion, asi que
 * exige la misma autoridad de planner que crearla; nadie mas puede recolocar
 * el trabajo de un plan.
 *
 * Cuando la unit cambia de initiative, su fichero se mueve de directorio y se
 * retira del arbol anterior: dos arboles que declaran la misma unit dejarian el
 * plan sin una respuesta unica a donde vive.
 */
export async function placeWorkItem({ project = ".", id, initiativeId, phase, phaseTitle, phaseKind, phaseDeliverable, phaseExitCriteria, session, sessionTitle,
  sessionGoal, block, blockTitle, blockScope,
  apply = false, agentId, claimId, delegationId, planningContext }) {
  const root = await resolveProject(project);
  const paths = harnessPaths(root);
  const placement = normalizePlacement({ phase, phaseTitle, phaseKind, phaseDeliverable, phaseExitCriteria, session, sessionTitle, sessionGoal, block, blockTitle, blockScope });
  if (!placement) throw new Error(`UNIT-PLACEMENT-REQUIRED: work:place exige, por nivel, el número de un nodo existente o uno nuevo: ${Object.values(NODE_FLAGS_BY_LEVEL).join(" ")}`);
  if (!initiativeId) throw new Error("UNIT-PLACEMENT-INITIATIVE-REQUIRED: work:place exige --initiative");
  const current = await getWorkItem(root, id);
  // Reubicar toca el árbol de destino; el de origen sólo pierde la unit.
  await requirePlanningAuthority(root, { agentId, claimId, delegationId, planningContext, unitId: id, touches: [initiativeId] });
  const from = current.initiative_id;
  // Una referencia `<initiative>/U-000` lleva su initiative dentro: moverla a
  // otra dejaría una clave de runtime que dice una initiative y vive en otra.
  if (from !== initiativeId && typeof id === "string" && id.startsWith(`${from}/`)) {
    throw new Error(`UNIT-PLACE-CROSS-INITIATIVE: ${id} pertenece a ${from} por su referencia y no se mueve a ${initiativeId}; crea la unit en ${initiativeId} con work:add`);
  }
  if (!apply) {
    return { schema_version: "1.0.0", applied: false, id, from_initiative: from, to_initiative: initiativeId, placement,
      note: "work:place requiere --apply" };
  }
  return withLock(paths.locks, "control", async () => {
    if (from !== initiativeId) {
      const previous = await readInitiativeTree(root, from);
      if (previous) {
        removeUnitFromTree(previous.tree, id);
        await writeTree(root, previous.path, previous.tree, { event: "work-place" });
      }
      const directory = await ensureInitiative(root, initiativeId);
      const locations = await unitLocations(root);
      const taken = new Set([...locations.values()].filter((entry) => entry.item.id !== id).map((entry) => entry.file.replace(/\.json$/, "")));
      const destination = join(directory, unitFileName(id, taken));
      await writeUnit(root, destination, current.item, { event: "work-place" });
      await removeUnitFile(root, current.path, { event: "work-place" });
    }
    await registerInitiativeUnit(root, initiativeId, current.item, placement, { event: "work-place" });
    const review = await reviewUnitPlacement(root, initiativeId, id);
    if (!review.ok) throw new Error(`UNIT-PLACEMENT-FAILED: ${review.reason}`);
    return { schema_version: "1.0.0", applied: true, id, from_initiative: from, to_initiative: initiativeId, placement: review.placement };
  });
}

/** Units que todavia no viven en una fase, sesion y bloque reales. */
export async function reviewUnitPlacements(project = ".") {
  const root = await resolveProject(project);
  const entries = [];
  for (const location of (await unitLocations(root)).values()) {
    const review = await reviewUnitPlacement(root, location.initiative_id, location.item.id);
    entries.push({ id: location.item.id, initiative_id: location.initiative_id, status: location.item.status,
      ...review, warning: placementWarning(review) });
  }
  entries.sort((left, right) => left.id.localeCompare(right.id));
  return { schema_version: "1.0.0", units: entries.length, unplaced: entries.filter((entry) => !entry.ok).length, placements: entries };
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
  if (!location) throw new Error(`Work-item inexistente: ${id}`);
  return { path: location.path, initiative_id: location.initiative_id, archived: location.archived === true,
    item: await validatePathScope(root, validateWorkItem(location.item)) };
}

/**
 * Cambiar el contrato de una unit con perfil cambia lo observable (archivos,
 * módulos, comando): el perfil se re-deriva con la misma declaración del
 * planner en vez de quedar obsoleto o requerir escribirlo a mano.
 */
function withDerivedProfile(item, patch) {
  if (patch.code_unit === undefined || !item.execution_profile || patch.execution_profile !== undefined) return patch;
  return { ...patch, execution_profile: deriveExecutionProfile(validateCodeUnit(patch.code_unit), {
    deterministic: item.execution_profile.acceptance.deterministic, ambiguity: item.execution_profile.ambiguity,
    architecture_dependency: item.execution_profile.architecture_dependency, justification: item.execution_profile.justification }) };
}

export async function updateWorkItem(root, id, patch, authority = null) {
  const { path, item, initiative_id: initiativeId } = await getWorkItem(root, id);
  const update = withDerivedProfile(item, patch);
  if (Object.keys(update).some(needsPlanningAuthority)) {
    await requirePlanningAuthority(root, { ...authority, unitId: item.id });
  }
  const next = validateWorkItem({ ...item, ...update, id: item.id, updated_at: now() });
  if (TREE_FIELDS.some((field) => field in update)) await assertTreeAdmits(root, initiativeId, next);
  await writeUnit(root, path, next, { event: "work-update" });
  return next;
}

/**
 * Cambiar lo que el árbol comprueba de una unit es mutar el árbol: se valida
 * con la unit cambiada dentro, antes de escribir nada, como en work:add y
 * work:place. Una unit que no está en el árbol activo no tiene árbol que validar.
 */
async function assertTreeAdmits(root, initiativeId, next) {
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
    // superficie -`work:placement`- y su propio bloqueo -`close`-.
    const placement = await reviewUnitPlacement(root, initiative, item.id);
    const base = missing
      ? { ...review, id: item.id, status: item.status, ok: false, blocking: [...review.blocking, `initiative no registrada: ${initiative}`] }
      : { id: item.id, status: item.status, ...review };
    reviewed.push({ ...base, placement, placement_warning: placementWarning(placement) });
  }
  return {
    schema_version: "1.0.0",
    units: reviewed.length,
    blocking: reviewed.filter((entry) => !entry.ok).length,
    advisory_only: reviewed.filter((entry) => entry.ok && entry.advisory.length).length,
    unplaced: reviewed.filter((entry) => !entry.placement.ok).length,
    clean: reviewed.filter((entry) => entry.ok && !entry.advisory.length).length,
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
  return {
    schema_version: "1.0.0",
    units: reviewed.length,
    conform: reviewed.filter((entry) => entry.ok).length,
    non_conform: reviewed.filter((entry) => !entry.ok).length,
    definitions: reviewed.sort((left, right) => left.id.localeCompare(right.id)).map((entry) => ({
      id: entry.id,
      status: entry.status,
      conform: entry.ok,
      reasons: entry.blocking.length ? entry.blocking : [],
      warnings: entry.advisory.length ? entry.advisory : [],
    })),
  };
}

/**
 * Corrige el riesgo declarado de una unit **dejando constancia**.
 *
 * Medido en `products/audit`: 30 units cerradas se declararon por debajo de lo
 * que su alcance implicaba, y asi esquivaron al auditor. Reescribir su `risk` a
 * secas haria que el historial afirmara que se gobernaron a ese nivel, cuando no
 * ocurrio: borraria justo la evidencia de que se esquivo el control.
 *
 * Por eso la correccion no sustituye el pasado, lo anota. `risk_corrections`
 * guarda el valor anterior, el nuevo, quien lo corrigio, cuando y por que. El
 * registro pasa a decir "se declaro medium y se corrigio despues", que es
 * verdad, en vez de "siempre fue critical", que no lo es.
 *
 * Subir el riesgo no necesita mas que una razon. Bajarlo exige ademas que el
 * alcance lo sostenga: bajarse el riesgo es como se esquiva al auditor.
 */
export async function correctWorkItemRisk({ project = ".", id, risk, correctedBy, reason, agentId, claimId, delegationId, planningContext }) {
  assertString(id, "id", { pattern: UNIT_REF });
  assertString(risk, "risk");
  assertString(reason, "reason", { min: 12 });
  if (!RISKS.has(risk)) throw new Error(`work-item.risk desconocido: ${risk}`);
  const root = await resolveProject(project);
  const corrector = await requireApprover(root, correctedBy, "corrected-by debe ser texto no vacío", { actor: agentId });
  assertString(corrector.id, "corrected-by", { min: 2 });
  const { item } = await getWorkItem(root, id);
  if (item.risk === risk) throw new Error(`${id} ya está declarado ${risk}`);

  const review = reviewUnitDefinition({ ...item, risk });
  const lowering = review.blocking.some((entry) => entry.includes("por debajo"));
  if (lowering) throw new Error(`RISK-CORRECTION-BELOW-SCOPE: ${review.blocking.find((entry) => entry.includes("por debajo"))}`);

  const correction = { from: item.risk, to: risk, corrected_by: corrector.id, corrector, reason, corrected_at: now(),
    status_when_corrected: item.status, derived_risk: review.derived_risk };
  return updateWorkItem(root, id, { risk, risk_corrections: [...(item.risk_corrections ?? []), correction] }, { agentId, claimId, delegationId, planningContext });
}

/**
 * Declara (o corrige) el perfil de una unit de código ya existente.
 *
 * Es la salida para las units anteriores a 5.5.0: sin perfil se enrutan a
 * control, y esto es lo que un planner usa para dejar una explícita. Reusa la
 * autoridad de planificación de `work:add`; nadie más puede declarar que una
 * unit es rutina.
 */
export async function declareExecutionProfile({ project = ".", id, executionProfile, agentId, claimId, delegationId, planningContext }) {
  assertString(id, "id", { pattern: UNIT_REF });
  const root = await resolveProject(project);
  const { item } = await getWorkItem(root, id);
  if (!admitsField("execution_profile", item.kind)) throw new Error("EXECUTION-PROFILE-KIND-MISMATCH: el perfil de ejecución sólo se declara con kind=code");
  const profile = deriveExecutionProfile(item.code_unit, executionProfile);
  return updateWorkItem(root, id, { execution_profile: profile }, { agentId, claimId, delegationId, planningContext });
}

export function unitContract(item) {
  return Object.fromEntries(CONTRACT_FIELDS.map((field) => [field, item[field] ?? null]));
}

const isRecord = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** Los campos del contrato que difieren, con el detalle de sección dentro del code_unit. */
export function contractChanges(previous, next) {
  const changed = [];
  const differ = (left, right) => sha256(left ?? null) !== sha256(right ?? null);
  for (const field of CONTRACT_FIELDS) {
    const [left, right] = [previous[field], next[field]];
    if (field !== "code_unit" || !isRecord(left) || !isRecord(right)) {
      if (differ(left, right)) changed.push(field);
      continue;
    }
    for (const section of new Set([...Object.keys(left), ...Object.keys(right)])) {
      if (!isRecord(left[section]) || !isRecord(right[section])) {
        if (differ(left[section], right[section])) changed.push(`code_unit.${section}`);
        continue;
      }
      for (const key of new Set([...Object.keys(left[section]), ...Object.keys(right[section])])) {
        if (differ(left[section][key], right[section][key])) changed.push(`code_unit.${section}.${key}`);
      }
    }
  }
  return changed.sort();
}

/**
 * La unit con el contrato enmendado, validada como la valida `work:add`: forma,
 * alineación con el code_unit, rutas y los bloqueos de su definición (un
 * alcance por encima del riesgo declarado pide antes `work:risk`). No escribe.
 */
export async function amendedWorkItem(root, item, contract) {
  const invalid = (detail) => new Error(`CONTRACT-AMEND-INVALID: ${detail}`);
  if (!isRecord(contract)) throw invalid("el contrato debe ser un objeto JSON");
  const kind = item.kind ?? "general";
  // En kind=code el alcance, la aceptación y los tests se derivan del code_unit, como en work:add.
  const allowed = writableContract(kind);
  const keys = Object.keys(contract);
  if (!keys.length) throw invalid(`no trae ningún campo del contrato (${allowed.join(", ")})`);
  for (const key of keys) {
    if (allowed.includes(key)) continue;
    const derived = kind === "code" && DERIVED_IN_CODE.includes(key) ? "; en kind=code se deriva del code_unit" : "";
    throw invalid(`${key} no se enmienda en una unit kind=${kind}${derived}`);
  }
  const patch = contract.goal === undefined ? {} : { goal: contract.goal };
  if (admitsField("code_unit", kind) && contract.code_unit !== undefined) {
    const review = reviewCodeUnit(contract.code_unit);
    if (!review.ok) throw invalid(`code_unit: ${review.errors.join("; ")}`);
    Object.assign(patch, { code_unit: contract.code_unit, read_set: review.unit.scope.read_paths, write_set: review.unit.scope.write_paths,
      acceptance: review.unit.acceptance.checks, tests: [review.unit.acceptance.test_command] });
  }
  if (kind !== "code") {
    for (const field of DERIVED_IN_CODE) if (contract[field] !== undefined) patch[field] = contract[field];
  }
  let next;
  try {
    for (const field of ["read_set", "write_set"]) if (patch[field] !== undefined) patch[field] = normalizePaths(patch[field], field);
    next = await validatePathScope(root, validateWorkItem({ ...item, ...withDerivedProfile(item, patch) }));
  } catch (error) { throw invalid(error.message); }
  const { blocking } = addOversizeSignals(reviewUnitDefinition(next), next);
  if (blocking.length) throw invalid(blocking.join("; "));
  // Antes de que work:amend toque nada (el run abierto incluido): el árbol
  // tiene que admitir la unit enmendada.
  if (TREE_FIELDS.some((field) => field in patch)) await assertTreeAdmits(root, (await getWorkItem(root, item.id)).initiative_id, next);
  return { patch, next };
}

export const workItemConstants = Object.freeze({ risks: [...RISKS], statuses: [...STATUSES] });

export function newRunId() {
  return `run-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
}
