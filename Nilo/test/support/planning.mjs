import { createDelegation, startAgentSession } from "#agents/agents";
import { claimPlanningContext } from "#work/claims";
import { addWorkItem, correctWorkItemRisk, declareExecutionProfile, getWorkItem, placeWorkItem, reviewNewWorkItem, updateWorkItem } from "#work/work-items";
import { writeWorkPlan } from "#work/work-plan";
import { amendWorkContract } from "#work/contract-amendment";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { harnessPaths, resolveProject, writeManagedJson } from "#core/paths";
import { assertInitiativeAvailable, unitFileName, unitLocations } from "#work/unit-storage";
import { RESTRUCTURE_MARK, isMarkedForRestructure, phaseKindsFor } from "#work/phase-kinds";

const authorities = new Map();

async function authority(project, planningContext) {
  const key = `${project}\u0000${planningContext}`;
  if (!authorities.has(key)) {
    authorities.set(key, (async () => {
      const session = await startAgentSession({ project, provider: "codex", supportsSubagents: true, planningContext });
      const agentId = "test-planner";
      const delegation = await createDelegation({ project, sessionId: session.session_id, planningContext, role: "planner", agentId,
        mode: "sequential", objective: `Planificar contexto de prueba ${planningContext}`, skillDecision: { mode: "none", reason: "Fixture local sin capability adicional." } });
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
 * Desde 5.0.0 `work:add` rechaza una unit sin fase, sesion y bloque, asi que un
 * fixture sin ubicacion ya no describe nada que el producto pueda hacer. El
 * default se aplica solo cuando el test no declara la suya; los tests que
 * verifican el rechazo llaman a `addWorkItem` directamente. Desde 7.0.0 Nilo
 * numera los nodos y cada fase admite un solo tipo de trabajo: la unit va a la
 * primera fase cuyo tipo la admite, y si no hay ninguna se abre una del tipo
 * que le corresponde.
 */
export const FIXTURE_PLACEMENT = Object.freeze({
  initiativeId: "fixture", phaseTitle: "Ejecución", sessionTitle: "Tramo de prueba", blockTitle: "Bloque de prueba",
});

async function fixturePlacement(project, initiativeId, unit) {
  const tree = await readFile(join(harnessPaths(project).queue, initiativeId, "initiative.json"), "utf8").then(JSON.parse).catch(() => null);
  // Si ningún tipo la admite tal como está declarada, va a la fase de su kind y el rechazo es el del producto.
  const kinds = phaseKindsFor(unit).length ? phaseKindsFor(unit) : phaseKindsFor({ kind: unit.kind });
  const phase = tree?.phases?.find((candidate) => kinds.includes(candidate.kind)); const session = phase?.sessions?.[0]; const block = session?.blocks?.[0];
  if (!block) return { ...FIXTURE_PLACEMENT, initiativeId, phaseTitle: `Fase ${kinds[0] ?? "sin tipo"}`, phaseKind: kinds[0] };
  return { initiativeId, phase: phase.id, session: session.id, block: block.id };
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
  for (const phase of tree.phases) for (const session of phase.sessions) for (const block of session.blocks) {
    for (const unit of block.units) if (unit.work_item_id === created.id) unit.work_item_id = legacyId;
  }
  await writeFile(treePath, `${JSON.stringify(tree, null, 2)}
`);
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
    sequences: { phase: 1, session: 1, block: 1, unit: 0 },
    phases: [{ id: "P-000", title: "Fase legada", status: "READY", kind: null, sessions: [{ id: "S-000", title: "Sesión legada", status: "READY",
      blocks: [{ id: "B-000", title: "Bloque legado", status: "READY", units: [] }] }] }] };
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
  tree.phases[0].sessions[0].blocks[0].units.push({ id: number, title: item.goal, status: "READY", work_item_id: ref });
  await writeFile(treePath, `${JSON.stringify(tree, null, 2)}\n`);
  const manifest = JSON.parse(await readFile(paths.workPlan, "utf8"));
  if (!manifest.initiatives.includes(initiativeId)) await writeManagedJson(paths.workPlan, { ...manifest, initiatives: [...manifest.initiatives, initiativeId].sort() });
  return { ...item, ref, path: relative(project, path).replaceAll("\\", "/"), definition_review: definition };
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

const PLACEMENT_FIELDS = ["phase", "phaseTitle", "phaseKind", "session", "sessionTitle", "block", "blockTitle"];

export async function addAuthorizedWorkItem(input) {
  const { placed = true, id: legacyId, ...raw } = input;
  const declared = PLACEMENT_FIELDS.some((key) => raw[key] !== undefined);
  // Sin kind, o general sin rol: la forma de una unit anterior a 7.0.0.
  const legacy = raw.kind === undefined || (raw.kind === "general" && !raw.assignedRole);
  if (placed && !declared && legacy && !raw.dryRun) return seedLegacyUnit(raw, legacyId);
  const profiled = raw.kind === "code" && raw.executionProfile === undefined ? { ...raw, executionProfile: FIXTURE_EXECUTION_PROFILE } : raw;
  // El code_unit del test lleva el id del test; el de la unit lo asigna Nilo.
  const rest = profiled.codeUnit && typeof profiled.codeUnit === "object" ? { ...profiled, codeUnit: withoutId(profiled.codeUnit) } : profiled;
  // `placed: false` es como un test pide el camino que 5.0.0 rechaza: pasar por
  // la misma autoridad de planner y llegar a `work:add` sin ubicacion.
  const shape = { kind: rest.kind ?? "general", assigned_role: rest.assignedRole ?? (rest.kind === "code" ? "developer" : null), deliverable: rest.deliverable ?? null };
  const initiativeId = rest.initiativeId ?? (placed && !declared ? await defaultInitiative(await resolveProject(rest.project), false) : FIXTURE_PLACEMENT.initiativeId);
  const value = !placed || declared ? rest : { ...(await fixturePlacement(rest.project, initiativeId, shape)), ...rest };
  const context = value.planningContext ?? value.initiativeId ?? "UNASSIGNED";
  const created = await withAuthority(value.project, context, (identity) => addWorkItem({ ...value, ...identity, planningContext: context }));
  return legacyId === undefined || created.dry_run ? created : withLegacyId(value.project, created, legacyId);
}

function withoutId({ id, ...unit }) { return unit; }

/** `work:add` tal cual lo recibe el producto, sin ubicación ni id adaptados: para probar sus rechazos. */
export async function addWorkItemAsPlanner(input) {
  const context = input.planningContext ?? input.initiativeId ?? "UNASSIGNED";
  return withAuthority(input.project, context, (identity) => addWorkItem({ ...input, ...identity, planningContext: context }));
}

export async function placeAuthorizedWorkItem(input) {
  const context = input.planningContext ?? input.initiativeId ?? "UNASSIGNED";
  return withAuthority(input.project, context, (identity) => placeWorkItem({ ...input, ...identity, planningContext: context }));
}

export async function writeAuthorizedWorkPlan(input) {
  const context = input.planningContext ?? input.plan.initiatives[0]?.id;
  return withAuthority(input.project, context, (identity) => writeWorkPlan({ ...input, ...identity, planningContext: context }));
}

export async function correctAuthorizedWorkItemRisk(input) {
  const context = input.planningContext ?? "UNASSIGNED";
  return withAuthority(input.project, context, (identity) => correctWorkItemRisk({ ...input, ...identity, planningContext: context }));
}

export async function updateAuthorizedWorkItem(project, id, update) {
  const { initiative_id: context } = await getWorkItem(project, id);
  return withAuthority(project, context, (identity) => updateWorkItem(project, id, update, identity));
}

export async function amendAuthorizedContract(input) {
  const { initiative_id: context } = await getWorkItem(input.project, input.id);
  return withAuthority(input.project, context, (identity) => amendWorkContract({ ...input, ...identity, planningContext: context }));
}

export async function declareAuthorizedExecutionProfile(input) {
  const { initiative_id: context } = await getWorkItem(input.project, input.id);
  return withAuthority(input.project, context, (identity) => declareExecutionProfile({ ...input, ...identity, planningContext: context }));
}
