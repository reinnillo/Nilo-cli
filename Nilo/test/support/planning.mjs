import { createDelegation, startAgentSession } from "#agents/agents";
import { claimPlanningContext } from "#work/claims";
import { addWorkItem, correctWorkItemRisk, declareExecutionProfile, getWorkItem, placeWorkItem, updateWorkItem } from "#work/work-items";
import { writeWorkPlan } from "#work/work-plan";
import { amendWorkContract } from "#work/contract-amendment";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { harnessPaths } from "#core/paths";
import { unitFileName } from "#work/unit-storage";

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
 * numera los nodos: la primera unit los declara nuevos y las siguientes
 * reutilizan los que ya existen por su número.
 */
export const FIXTURE_PLACEMENT = Object.freeze({
  initiativeId: "fixture", phaseTitle: "Ejecución", sessionTitle: "Tramo de prueba", blockTitle: "Bloque de prueba",
});

async function fixturePlacement(project, initiativeId) {
  const tree = await readFile(join(harnessPaths(project).queue, initiativeId, "initiative.json"), "utf8").then(JSON.parse).catch(() => null);
  const phase = tree?.phases?.[0]; const session = phase?.sessions?.[0]; const block = session?.blocks?.[0];
  if (!block) return { ...FIXTURE_PLACEMENT, initiativeId };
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

export async function addAuthorizedWorkItem(input) {
  const { placed = true, id: legacyId, ...raw } = input;
  const profiled = raw.kind === "code" && raw.executionProfile === undefined ? { ...raw, executionProfile: FIXTURE_EXECUTION_PROFILE } : raw;
  // El code_unit del test lleva el id del test; el de la unit lo asigna Nilo.
  const rest = profiled.codeUnit && typeof profiled.codeUnit === "object" ? { ...profiled, codeUnit: withoutId(profiled.codeUnit) } : profiled;
  // `placed: false` es como un test pide el camino que 5.0.0 rechaza: pasar por
  // la misma autoridad de planner y llegar a `work:add` sin ubicacion.
  const declared = ["phase", "phaseTitle", "session", "sessionTitle", "block", "blockTitle"].some((key) => rest[key] !== undefined);
  const value = !placed || declared ? rest : { ...(await fixturePlacement(rest.project, rest.initiativeId ?? FIXTURE_PLACEMENT.initiativeId)), ...rest };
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
