import { createDelegation, startAgentSession } from "#agents/agents";
import { claimPlanningContext } from "#work/claims";
import { addWorkItem, getWorkItem, reviewNewWorkItem, updateWorkItem } from "#work/work-items";
import { archiveDoneWork, writeWorkPlan } from "#work/work-plan";
import { locateUnitInTree } from "#work/unit-placement";
import { updateWorkUnit } from "#work/work-update";
import { removeWorkUnit } from "#work/work-remove";
import { AUTHORIZE, answerQuestions, declareQuestions, pendingQuestions, readHumanGate } from "#work/human-gate";
import { recordRoleDecision } from "#work/role-decision";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { harnessPaths, resolveProject, writeManagedJson } from "#core/paths";
import { readJson } from "#core/json";
import { assertInitiativeAvailable, unitFileName, unitLocations } from "#work/unit-storage";
import { RESTRUCTURE_MARK, isMarkedForRestructure, normalizeScope, phaseKindsFor } from "#work/phase-kinds";
import { scopeFitsWorkSet } from "#execution/code-unit";
import { adoptWorkStore } from "#work/store-journal";

const authorities = new Map();

/**
 * Los fixtures que planifican trabajo describen el flujo de después de explorar
 * (F1, 18.0.0): una instalación nueva sólo trabajaría su exploración. Se les da
 * la forma de una instalación existente, sin la exploración obligatoria; los
 * tests de la exploración instalan sin pasar por aquí.
 */
export async function asExistingInstallation(project) {
  const config = harnessPaths(await resolveProject(project)).config;
  const value = await readJson(config);
  if (value.exploration?.mandatory !== true) return;
  const { exploration: _exploration, ...rest } = value;
  await writeManagedJson(config, rest);
}

async function authority(project, planningContext) {
  const key = `${project}\u0000${planningContext}`;
  if (!authorities.has(key)) {
    await asExistingInstallation(project);
    authorities.set(key, (async () => {
      const session = await startAgentSession({ project, provider: "codex", supportsSubagents: true, planningContext });
      const agentId = "test-planner";
      const delegation = await createDelegation({ project, sessionId: session.session_id, planningContext, role: "planner", agentId,
        mode: "sequential", objective: `Planificar contexto de prueba ${planningContext}` });
      return { agentId, delegationId: delegation.delegation_id, planningContext };
    })());
  }
  return authorities.get(key);
}

async function withAuthority(project, context, operation) {
  const base = await authority(project, context);
  const claim = await claimPlanningContext({ project, planningContext: context, owner: base.agentId });
  try { return await operation({ ...base, claimId: claim.claim_id }); }
  finally { await rm(join(harnessPaths(project).claims, `planning-${claim.claim_id}.json`), { force: true }); }
}

/**
 * Ubicacion por defecto de los fixtures.
 *
 * Desde 5.0.0 `work:add` rechaza una unit sin fase y bloque, asi que un
 * fixture sin ubicacion ya no describe nada que el producto pueda hacer. El
 * default se aplica solo cuando el test no declara la suya; los tests que
 * verifican el rechazo llaman a `addWorkItem` directamente. Desde 7.0.0 Nilo
 * numera los nodos, cada fase admite un solo tipo de trabajo y cada nivel
 * tiene tope y declaraciones: la unit va al primer bloque de una fase de su
 * tipo que tenga sitio y cuyo ámbito cubra lo que escribe; si no lo hay, se abre
 * un bloque en esa fase o, sin fase de su tipo, una fase.
 */
export const FIXTURE_PLACEMENT = Object.freeze({
  initiativeId: "fixture", phaseTitle: "Ejecución", blockTitle: "Bloque de prueba",
});

/** Lo que declara un nodo nuevo del fixture, salvo el ámbito del bloque, que es lo que escribe la unit. */
const FIXTURE_DECLARATIONS = Object.freeze({ initiativePurpose: "El problema que resuelve la initiative de prueba",
  initiativeRelease: "Lo que publica sola cuando termina", phaseDeliverable: "Lo que entrega la fase de prueba", phaseExitCriteria: "Sus units terminan en DONE" });

/** Lo que declara una initiative nueva (19.0.0), si la ubicación abre una; una que existe ya lo tiene. */
async function initiativeDeclarations(project, initiativeId) {
  if (initiativeId === undefined || await readTree(project, initiativeId)) return {};
  return { initiativePurpose: FIXTURE_DECLARATIONS.initiativePurpose, initiativeRelease: FIXTURE_DECLARATIONS.initiativeRelease };
}

/**
 * Cuántas units pone el fixture en un bloque antes de abrir otro. Desde 9.0.0
 * el producto no tiene tope (A3); éste es cómo las pruebas arman sus árboles,
 * el reparto que tenían con el tope de 7.0.0.
 */
const FIXTURE_UNITS_PER_BLOCK = 4;

const fixtureScope = (unit) => (unit.write_set?.length ? unit.write_set : ["docs/**"]);

async function fixturePlacement(project, initiativeId, unit) {
  const tree = await readTree(project, initiativeId);
  // Si ningún tipo la admite tal como está declarada, va a la fase de su kind y el rechazo es el del producto.
  const kinds = phaseKindsFor(unit).length ? phaseKindsFor(unit) : phaseKindsFor({ kind: unit.kind });
  const newBlock = { blockTitle: FIXTURE_PLACEMENT.blockTitle, blockScope: fixtureScope(unit) };
  const covers = (block) => { try { return scopeFitsWorkSet(normalizeScope(block.scope), unit.write_set ?? []); } catch { return false; } };
  const phase = (tree?.phases ?? []).find((candidate) => kinds.includes(candidate.kind));
  if (phase) {
    const block = phase.blocks.find((candidate) => candidate.units.length < FIXTURE_UNITS_PER_BLOCK && covers(candidate));
    return block ? { initiativeId, phase: phase.id, block: block.id } : { initiativeId, phase: phase.id, ...newBlock };
  }
  return { initiativeId, ...(await initiativeDeclarations(project, initiativeId)), phaseTitle: `Fase ${kinds[0] ?? "sin tipo"}`, phaseKind: kinds[0],
    phaseDeliverable: FIXTURE_DECLARATIONS.phaseDeliverable, phaseExitCriteria: FIXTURE_DECLARATIONS.phaseExitCriteria, ...newBlock };
}

/**
 * Un test que declara un nodo nuevo (`phaseTitle`, `blockTitle`) y no escribe
 * lo que ese nivel declara recibe lo del fixture: el
 * tipo de la fase no, porque es lo que decide qué admite. Una initiative nueva
 * recibe su propósito y su publicación si el test no declara ninguno. Las
 * pruebas de esas declaraciones usan `addWorkItemAsPlanner`, sin adaptar.
 */
async function withDeclarations(project, input) {
  const declared = input.initiativePurpose !== undefined || input.initiativeRelease !== undefined;
  const out = { ...(declared ? {} : await initiativeDeclarations(project, input.initiativeId)), ...input };
  if (out.phaseTitle !== undefined) {
    out.phaseDeliverable ??= FIXTURE_DECLARATIONS.phaseDeliverable; out.phaseExitCriteria ??= FIXTURE_DECLARATIONS.phaseExitCriteria;
  }
  if (out.blockTitle !== undefined) out.blockScope ??= fixtureScope({ write_set: out.writeSet });
  return out;
}

/**
 * Los tests nombran sus units con ids propios ("UNIT-X") y los usan en cientos
 * de sitios. Desde 7.0.0 `work:add` asigna la referencia, así que el fixture
 * crea la unit por el camino real —validación, ubicación y numeración— y la deja
 * con el id del test como id legado: es la forma que tiene una unit de un
 * proyecto migrado, que el runtime sigue leyendo y trabajando. La referencia
 * nueva se prueba sin este paso, en las pruebas que la ejercen.
 */
async function withLegacyId(project, created, legacyId) {
  const root = harnessPaths(project);
  const path = join(project, created.path);
  const stored = JSON.parse(await readFile(path, "utf8"));
  const renamed = { ...stored, id: legacyId, ...(stored.code_unit ? { code_unit: { ...stored.code_unit, id: legacyId } } : {}) };
  await rm(path, { force: true });
  await writeFile(join(path, "..", unitFileName(legacyId)), `${JSON.stringify(renamed, null, 2)}
`);
  const treePath = join(root.queue, created.path.split("/")[3], "initiative.json");
  const tree = JSON.parse(await readFile(treePath, "utf8"));
  for (const phase of tree.phases) for (const block of phase.blocks) {
    for (const unit of block.units) if (unit.work_item_id === created.id) unit.work_item_id = legacyId;
  }
  await writeFile(treePath, `${JSON.stringify(tree, null, 2)}
`);
  // Una unit con id legado la escribió una versión anterior: el diario la adopta, como `upgrade`.
  await adoptWorkStore(project);
  return { ...created, ...renamed, ref: legacyId, path: created.path.replace(/[^/]+.json$/, unitFileName(legacyId)) };
}

/**
 * Perfil semantico por defecto de los fixtures de codigo: rutina. Desde 5.5.0
 * una unit kind=code exige declararlo; los tests que verifican otra ruta (o el
 * rechazo) pasan su propio `executionProfile` o llaman a `addWorkItem`.
 */
export const FIXTURE_EXECUTION_PROFILE = Object.freeze({
  deterministic: true, ambiguity: "low", architecture_dependency: false,
  justification: "Fixture de prueba: cambio acotado con aceptacion por comando.",
});

/**
 * Una unit sin `kind` es anterior a los contratos de código: el CLI ya no la
 * crea, pero un proyecto migrado la tiene y la sigue trabajando. Su sitio es un
 * árbol anterior al estándar de fases —`kind: null`, marcado para
 * reestructurar— que `work:add` no admite, así que el fixture la valida como la
 * validaría `work:add` (`reviewNewWorkItem`) y la siembra en disco.
 */
async function seedLegacyUnit(input, legacyId) {
  const project = await resolveProject(input.project);
  const initiativeId = input.initiativeId ?? await defaultInitiative(project, true);
  const paths = harnessPaths(project);
  const treePath = join(paths.queue, initiativeId, "initiative.json");
  // Como `registerInitiativeUnit`: continúa la initiative que el manifiesto
  // registra con ese id exacto; cualquier otra es nueva y pasa por su slug.
  const registered = JSON.parse(await readFile(paths.workPlan, "utf8")).initiatives.includes(initiativeId);
  const existing = registered ? await readTree(project, initiativeId) : null;
  if (existing && !isMarkedForRestructure(existing)) {
    throw new Error(`fixture: ${initiativeId} tiene un árbol tipado; una unit legada (sin kind, o general sin rol) va en otra initiative`);
  }
  if (!existing) await assertInitiativeAvailable(project, initiativeId);
  const tree = existing ?? { $schema: "../../../schema/initiative-plan.schema.json", schema_version: "1.0.0", id: initiativeId,
    title: `Iniciativa ${initiativeId}`, status: "READY",
    [RESTRUCTURE_MARK]: { reason: "units anteriores al estándar de fases", marked_at: new Date().toISOString() },
    sequences: { phase: 1, block: 1, unit: 0 },
    phases: [{ id: "P-000", title: "Fase legada", status: "READY", kind: null,
      blocks: [{ id: "B-000", title: "Bloque legado", status: "READY", units: [] }] }] };
  const number = `U-${String(tree.sequences.unit).padStart(3, "0")}`;
  const ref = legacyId ?? `${initiativeId}/${number}`;
  const { item, definition } = await reviewNewWorkItem(project, input, ref);
  const locations = await unitLocations(project);
  if (locations.has(ref)) throw new Error(`El work-item ya existe: ${ref}`);
  const taken = new Set([...locations.values()].map((entry) => entry.file.replace(/\.json$/, "")));
  const directory = join(paths.queue, initiativeId, "units");
  await mkdir(directory, { recursive: true });
  const path = join(directory, unitFileName(ref, taken));
  await writeFile(path, `${JSON.stringify(item, null, 2)}\n`);
  tree.sequences.unit += 1;
  tree.phases[0].blocks[0].units.push({ id: number, title: item.goal, status: "READY", work_item_id: ref });
  await writeFile(treePath, `${JSON.stringify(tree, null, 2)}\n`);
  const manifest = JSON.parse(await readFile(paths.workPlan, "utf8"));
  if (!manifest.initiatives.includes(initiativeId)) await writeManagedJson(paths.workPlan, { ...manifest, initiatives: [...manifest.initiatives, initiativeId].sort() });
  // La unit legada la escribió una versión anterior: el diario la adopta, como `upgrade`.
  await adoptWorkStore(project);
  return { ...item, ref, path: relative(project, path).replaceAll("\\", "/"), definition_review: definition };
}

/**
 * Un proyecto anterior a 10.0.0 no tiene diario del almacén (I1): las pruebas
 * que arman uno viejo con los comandos actuales se lo quitan, y `upgrade` lo
 * adopta como haría con el real.
 */
export async function withoutJournal(project) {
  await rm(join(harnessPaths(await resolveProject(project)).work, "journal"), { recursive: true, force: true });
}

const readTree = (project, initiativeId) => readFile(join(harnessPaths(project).queue, initiativeId, "initiative.json"), "utf8").then(JSON.parse).catch(() => null);

/**
 * La initiative de una unit cuyo test no la nombra. Un árbol legado no admite
 * units tipadas ni al revés, así que si `fixture` ya tiene el árbol del otro
 * tipo, la unit va a una initiative aparte.
 */
async function defaultInitiative(project, legacy) {
  const tree = await readTree(project, FIXTURE_PLACEMENT.initiativeId);
  if (!tree || isMarkedForRestructure(tree) === legacy) return FIXTURE_PLACEMENT.initiativeId;
  return legacy ? "fixture-legada" : "fixture-tipada";
}

const PLACEMENT_FIELDS = ["phase", "phaseTitle", "phaseKind", "session", "sessionTitle", "sessionGoal", "block", "blockTitle"];

export async function addAuthorizedWorkItem(input) {
  const { placed = true, id: legacyId, ...raw } = input;
  await asExistingInstallation(raw.project);
  const declared = PLACEMENT_FIELDS.some((key) => raw[key] !== undefined);
  // Sin kind, o general sin rol: la forma de una unit anterior a 7.0.0.
  const legacy = raw.kind === undefined || (raw.kind === "general" && !raw.assignedRole);
  if (placed && !declared && legacy && !raw.dryRun) return seedLegacyUnit(raw, legacyId);
  const profiled = raw.kind === "code" && raw.executionProfile === undefined ? { ...raw, executionProfile: FIXTURE_EXECUTION_PROFILE } : raw;
  // El code_unit del test lleva el id del test; el de la unit lo asigna Nilo.
  const rest = profiled.codeUnit && typeof profiled.codeUnit === "object" ? { ...profiled, codeUnit: withoutId(profiled.codeUnit) } : profiled;
  // `placed: false` es como un test pide el camino que 5.0.0 rechaza: pasar por
  // la misma autoridad de planner y llegar a `work:add` sin ubicacion.
  const shape = { kind: rest.kind ?? "general", assigned_role: rest.assignedRole ?? (rest.kind === "code" ? "developer" : null), deliverable: rest.deliverable ?? null,
    write_set: rest.writeSet ?? [] };
  const initiativeId = rest.initiativeId ?? (placed && !declared ? await defaultInitiative(await resolveProject(rest.project), false) : FIXTURE_PLACEMENT.initiativeId);
  const value = !placed ? rest : declared ? await withDeclarations(rest.project, rest) : { ...(await fixturePlacement(rest.project, initiativeId, shape)), ...rest };
  const context = value.planningContext ?? value.initiativeId ?? "UNASSIGNED";
  const created = await withAuthority(value.project, context, (identity) => addWorkItem({ ...value, ...identity, planningContext: context }));
  return legacyId === undefined || created.dry_run ? created : withLegacyId(value.project, created, legacyId);
}

function withoutId({ id, ...unit }) { return unit; }

/**
 * Da al bloque de una unit una hermana ya cerrada (A3, 9.0.0). Un bloque se
 * lanza con al menos dos units, y las pruebas que recorren el ciclo de una sola
 * unit no tratan del reparto del bloque: la hermana nace en el mismo bloque, con
 * la misma forma, y queda en DONE y archivada, así que el bloque tiene dos units
 * y su auditoría sólo juzga la abierta.
 */
export async function withClosedSibling(project, unitId) {
  const { item, initiative_id: initiativeId } = await getWorkItem(project, unitId);
  const tree = await readTree(project, initiativeId);
  const { phase, block } = locateUnitInTree(tree, unitId);
  const sibling = await addAuthorizedWorkItem({ project, initiativeId, phase: phase.id, block: block.id, goal: `Hermana ya cerrada de ${unitId} en su bloque`,
    kind: item.kind, assignedRole: item.assigned_role, deliverable: item.deliverable ?? null, risk: "low", readSet: item.read_set, writeSet: item.write_set,
    acceptance: item.acceptance, tests: item.tests, ...(item.code_unit ? { codeUnit: item.code_unit } : {}) });
  await updateWorkItem(project, sibling.id, { status: "DONE" });
  await archiveDoneWork({ project });
  return sibling;
}

/**
 * Unit de código que ejecuta `command` como aceptación. Corre en el carril por
 * defecto, el host (H1, 9.0.0): es la fixture de las pruebas que ejercen la
 * ejecución real.
 */
export async function addCodeUnit({ project, id, command, risk = "low" }) {
  const check = `${command} termina en verde`;
  return addAuthorizedWorkItem({ project, id, goal: `Ejecutar ${command} en el host`, risk, kind: "code", assignedRole: "developer",
    readSet: ["src/**"], writeSet: ["src/**"], acceptance: [check], tests: [command],
    codeUnit: { id, title: `Ejecutar ${command} en el host`,
      objective: { outcome: "La operación corre en el host y su registro lo dice", non_goals: ["Aislarla"] },
      scope: { read_paths: ["src/**"], write_paths: ["src/**"], forbidden_paths: [], max_files_changed: 5 },
      contract: { inputs: ["El comando"], outputs: ["Su salida"], invariants: ["Corre sin shell"], edge_cases: ["Binario ausente"] },
      implementation_guidance: { required: ["Usar el comando declarado"], forbidden: ["Abrir shell"], references: ["src/**"] },
      acceptance: { checks: [check], test_command: command } } });
}

/** `work:add` tal cual lo recibe el producto, sin ubicación ni id adaptados: para probar sus rechazos. */
export async function addWorkItemAsPlanner(input) {
  const context = input.planningContext ?? input.initiativeId ?? "UNASSIGNED";
  return withAuthority(input.project, context, (identity) => addWorkItem({ ...input, ...identity, planningContext: context }));
}

/** `work:plan:write` tal cual lo recibe el producto, sin declaraciones del fixture: para probar sus rechazos. */
export async function writeWorkPlanAsPlanner(input) {
  const context = input.planningContext ?? input.plan.initiatives[0]?.id;
  return withAuthority(input.project, context, (identity) => writeWorkPlan({ ...input, ...identity, planningContext: context }));
}

/** Las claves de `placement` en `--from` para cada opción de ubicación de los fixtures. */
const PLACEMENT_KEYS = Object.freeze({ initiativeId: "initiative", initiativePurpose: "initiative_purpose", initiativeRelease: "initiative_release", phase: "phase", phaseTitle: "phase_title", phaseKind: "phase_kind",
  phaseDeliverable: "phase_deliverable", phaseExitCriteria: "phase_exit_criteria", block: "block", blockTitle: "block_title", blockScope: "block_scope",
  session: "session", sessionTitle: "session_title", sessionGoal: "session_goal" });

/**
 * Reubica una unit con `work:update` y `placement` (A3, 10.0.0). Los fixtures
 * declaran la ubicación con las opciones de `work:add` y aquí pasan a la forma
 * de `--from`, con lo que un nivel nuevo declara y el test no escribe.
 */
export async function placeAuthorizedUnit({ project, id, planningContext, ...where }) {
  const declared = await withDeclarations(project, where);
  const placement = Object.fromEntries(Object.entries(PLACEMENT_KEYS).filter(([option]) => declared[option] !== undefined)
    .map(([option, key]) => [key, declared[option]]));
  return withAuthority(project, planningContext ?? where.initiativeId, (identity) => updateWorkUnit({ project, id, spec: { placement },
    reason: "El planner reubica la unit en el árbol", ...identity, planningContext: planningContext ?? where.initiativeId }));
}

/**
 * Como `withDeclarations`, para el árbol de `work:plan:write`: lo que un nivel
 * declara y el test no escribe lo pone el fixture —el propósito y la publicación
 * de la initiative, el ámbito de un bloque, lo que escriben sus units—, salvo el
 * tipo de la fase.
 */
async function planWithDeclarations(project, plan) {
  const scopeOf = async (units) => {
    const paths = [];
    for (const unit of units ?? []) paths.push(...((await getWorkItem(project, unit.work_item_id).catch(() => null))?.item.write_set ?? []));
    return fixtureScope({ write_set: [...new Set(paths)] });
  };
  const initiatives = [];
  for (const initiative of plan.initiatives ?? []) {
    if (!initiative || typeof initiative !== "object" || !Array.isArray(initiative.phases)) { initiatives.push(initiative); continue; }
    const phases = [];
    for (const phase of initiative.phases) {
      // Una fase con sesiones se pasa tal cual: es la forma que el producto rechaza.
      if (Object.hasOwn(phase, "sessions")) { phases.push(phase); continue; }
      const blocks = [];
      for (const block of phase.blocks ?? []) blocks.push({ ...block, scope: block.scope ?? await scopeOf(block.units) });
      phases.push({ ...phase, deliverable: phase.deliverable ?? FIXTURE_DECLARATIONS.phaseDeliverable,
        exit_criteria: phase.exit_criteria ?? FIXTURE_DECLARATIONS.phaseExitCriteria, blocks });
    }
    initiatives.push({ purpose: FIXTURE_DECLARATIONS.initiativePurpose, release: FIXTURE_DECLARATIONS.initiativeRelease, ...initiative, phases });
  }
  return { ...plan, initiatives };
}

export async function writeAuthorizedWorkPlan(input) {
  const context = input.planningContext ?? input.plan.initiatives[0]?.id;
  const plan = await planWithDeclarations(await resolveProject(input.project), input.plan);
  return withAuthority(input.project, context, (identity) => writeWorkPlan({ ...input, plan, ...identity, planningContext: context }));
}

/** El orchestrator delega la decisión de una escalación a `role` y el agente la registra (F1). */
export async function decideAsRole(project, id, role, decision, agentId = `${role}-decisor`) {
  const delegationId = `decision-${role}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const directory = join(harnessPaths(project).runtime, "agents", "delegations");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, `${delegationId}.json`), JSON.stringify({ delegation_id: delegationId, work_item_id: id,
    from_role: "orchestrator", to_role: role, agent_id: agentId, status: "DISPATCHED", dispatched_at: new Date().toISOString() }), "utf8");
  return recordRoleDecision({ project, id, role, agentId, delegationId, decision });
}

/** El propietario responde "Autorizar" a las preguntas de autorización pendientes que afectan a la unit (H5). */
export async function authorizeInHumanGate(project, unitId) {
  const { initiative_id: initiative } = await getWorkItem(project, unitId);
  const pending = pendingQuestions(await readHumanGate(project, initiative))
    .filter((question) => question.kind === "authorization" && (!question.affects.length || question.affects.includes(unitId)));
  if (!pending.length) return null;
  return answerQuestions(project, initiative, pending.map((question) => ({ question_id: question.id, choice: AUTHORIZE })), { via: "ask" });
}

export async function declareHumanGateAsPlanner(input) {
  const context = input.planningContext ?? input.initiative;
  return withAuthority(input.project, context, (identity) => declareQuestions({ ...input, ...identity, planningContext: context }));
}

export async function updateAuthorizedWorkItem(project, id, update) {
  const { initiative_id: context } = await getWorkItem(project, id);
  return withAuthority(project, context, (identity) => updateWorkItem(project, id, update, identity));
}

/** `work:update` con la autoridad de planner de la initiative de la unit. */
export async function updateAuthorizedUnit(input) {
  const context = input.planningContext ?? (await getWorkItem(input.project, input.id)).initiative_id;
  return withAuthority(input.project, context, (identity) => updateWorkUnit({ ...input, ...identity, planningContext: context }));
}

/** `work:remove` con la autoridad de planner de la initiative de la unit. */
export async function removeAuthorizedUnit(input) {
  const context = input.planningContext ?? (await getWorkItem(input.project, input.id)).initiative_id;
  return withAuthority(input.project, context, (identity) => removeWorkUnit({ ...input, ...identity, planningContext: context }));
}
