import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { INITIATIVE_ID, assertString, canonicalJson } from "#core/json";
import { containingProject, exists, resolveProject } from "#core/paths";
import { sameRoot } from "#autonomy/machine";
import { p, t } from "#core/texts";
import { createComposedUnit } from "#work/work-items";
import { machineIdentity, projectIdentity } from "#autonomy/identity";
import { requirePlanningAuthority } from "#work/planning-authority";
import { readInitiativeTree } from "#work/unit-placement";
import { HUB_SEGMENT, hubPaths, hubProjects, hubSync, projectOwner, readHubConfig, readHubFile, writeHubFile } from "#hub/hub";
import { publishHub } from "#hub/commands";
import { CONTRACT_ID, assertHubContract } from "#hub/contract-digest";
import { partRef, requestPath } from "#hub/part-state";
import { localParts, readPartRecord, writePartRecord } from "#hub/parts";
export { localParts, readPartRecord } from "#hub/parts";
export { PART_REF, partRef, partStatusPath, requestPath } from "#hub/part-state";

/**
 * Las initiatives compartidas (S1, 22.0.0): el trabajo que cruza máquinas.
 *
 * Una initiative compartida tiene un coordinador (la initiative local de un
 * proyecto, en su máquina) y una parte por cada proyecto de otra máquina que
 * tiene que hacer algo. El coordinador no entra en la otra máquina ni planifica
 * por ella: deja en el hub el encargo de cada parte, con su objetivo y el
 * contrato que espera, y la otra máquina lo trabaja con su propia cuenta.
 *
 * El id de la compartida es `<proyecto coordinador>.<initiative>`: dice quién la
 * escribe, y el hub sólo deja escribir su `request/` a la casa de ese proyecto.
 */

const OBJECTIVE_MIN = 10;

function shareError(code, message) {
  const error = new Error(`${code}: ${message}`);
  error.code = code;
  return error;
}

export const shareId = (projectId, initiative) => `${projectId}.${initiative}`;


/**
 * `nilo initiative:share --initiative ID --part PROYECTO --objective TEXT
 * [--contract ID] --session-id ID`: deja en el hub el encargo de una parte. La
 * parte es un proyecto de otra máquina que ya está en el hub (su ficha dice su
 * casa). Repetirlo con lo mismo no cambia nada; con otro objetivo o contrato es
 * un encargo nuevo (otra revisión): así se corrige un contrato que no sirve, sin
 * tocar la otra máquina.
 */
export async function shareInitiative({ project = ".", initiative, part, objective, contract = null, sessionId, env = process.env, now = new Date() } = {}) {
  const root = await resolveProject(project);
  await requirePlanningAuthority(root, { sessionId, adds: initiative, env });
  assertString(initiative, "--initiative", { pattern: INITIATIVE_ID });
  if (!(await readInitiativeTree(root, initiative))) throw shareError("SHARE-INITIATIVE-UNKNOWN", t`no hay initiative activa ${initiative} en este proyecto: la compartida es una initiative local que coordina`);
  assertString(objective, "--objective", { min: OBJECTIVE_MIN });
  if (contract !== null && contract !== undefined && !CONTRACT_ID.test(contract)) throw shareError("SHARE-CONTRACT-INVALID", t`--contract es el id del contrato que la parte publicará (MAYÚSCULAS), no ${JSON.stringify(contract)}`);
  // Antes de escribir el encargo: la ficha de este proyecto en el hub (lo hace casa del coordinador) y lo último de las demás.
  await publishHub({ project: root, env, now });
  const { machine_id: machine } = await machineIdentity(env);
  const { project_id: coordinator } = await projectIdentity(root);
  if (!HUB_SEGMENT.test(part ?? "") || part === coordinator) throw shareError("SHARE-PART-INVALID", t`--part es el id de un proyecto de otra máquina en el hub (nilo hub:show), no ${JSON.stringify(part ?? null)}`);
  const owner = await projectOwner(hubPaths(env).clone, coordinator);
  if (owner !== machine) throw shareError("SHARE-NOT-HOME", t`la casa de ${coordinator} en el hub es ${owner}: coordina desde esa máquina`);
  const partCard = await readHubFile(env, `projects/${part}/card.json`);
  if (!partCard?.machine) throw shareError("SHARE-PART-UNKNOWN", t`${part} no está en el hub: su máquina tiene que unirse (nilo hub:join --project RUTA) antes de recibir encargos`);
  if (partCard.machine === machine) {
    throw shareError("SHARE-PART-SAME-MACHINE", t`${part} vive en esta misma máquina: no hace falta compartir; trabájalo como una initiative más de ese proyecto`);
  }
  const share = shareId(coordinator, initiative);
  const path = requestPath(share, part);
  const current = await readHubFile(env, path);
  const request = { share_id: share, coordinator: { machine, project_id: coordinator, initiative }, part: { project_id: part, machine: partCard.machine },
    objective: objective.trim(), expected_contract: contract ?? null };
  const terms = ({ coordinator: c, part: p, objective: o, expected_contract: e }) => canonicalJson({ c, p, o, e });
  const same = current && terms(current) === terms(request);
  const result = { share_id: share, part: request.part, dependency: partRef(share, part),
    next: t`una unit de ${initiative} que necesite esta parte la espera con depends_on ["${partRef(share, part)}"] (nilo work:update)` };
  if (same) return { status: "unchanged", revision: current.revision, ...result };
  await writeHubFile(env, path, { schema_version: "1.0.0", ...request, author: machine, revision: (current?.revision ?? 0) + 1, requested_at: now.toISOString() });
  const sync = await hubSync({ env, message: t`${machine}: encarga a ${part} su parte de ${share}` });
  return { status: current ? "re-requested" : "requested", revision: (current?.revision ?? 0) + 1, pushed: sync.pushed, ...result };
}

/*
 * El buzón (S2, 22.0.0): lo que hace el `wake` de la máquina de una parte con
 * los encargos dirigidos a ella. Sin modelo: baja el hub, y por cada encargo
 * nuevo (o revisado) para un proyecto suyo crea la initiative local ligada a la
 * compartida, con la unit en que su orchestrator planifica la parte. Después,
 * el mismo tick decide como siempre: `next` tiene esa unit ejecutable y la
 * sesión se lanza con la cuenta de esta máquina. El coordinador nunca lanza nada
 * para la parte.
 */

// Planificar la parte es escribir el plan de este proyecto: su alcance es el estado de plan.
export const PART_SCOPE = ".Nilo/work";

const MAX_PART_SLUG = 40;

/** El nombre de la initiative local de una parte: `parte-<initiative del coordinador>`, libre en el proyecto. */
async function freeInitiativeName(root, coordinatorInitiative) {
  let base = `parte-${coordinatorInitiative.toLowerCase()}`;
  while (base.length > MAX_PART_SLUG && base.includes("-")) base = base.slice(0, base.lastIndexOf("-"));
  const used = new Set((await localParts(root)).map((record) => record.initiative));
  for (let suffix = 1; ; suffix += 1) {
    const name = suffix === 1 ? base : `${base}-${suffix}`;
    if (!used.has(name) && !(await readInitiativeTree(root, name))) return name;
  }
}

/** La unit con que el orchestrator de la parte la planifica: el encargo entero va en su objetivo y su aceptación. */
async function createPartUnit(root, initiative, request, { revised }) {
  const contract = request.expected_contract;
  const acceptance = [
    t`La parte queda planificada en units de la initiative ${initiative} (nilo work:add) que la trabajan en este proyecto`,
    contract ? t`Al terminarla, el contrato ${contract} está publicado en el hub (nilo hub:contract:publish --id ${contract} --from FILE)`
      : t("Al terminarla, lo que espera el coordinador está publicado en el hub"),
    t`La entrega se marca con nilo hub:part:deliver --share ${request.share_id}${contract ? ` --contract ${contract}` : ""}`,
  ];
  const goal = t(p`${revised ? t`Replanificar la parte con el encargo revisado (revisión ${request.revision})` : t("Planificar y trabajar la parte")} de la initiative compartida `,
    p`${request.share_id}, que coordina ${request.coordinator.project_id}: ${request.objective}`);
  const existing = await readInitiativeTree(root, initiative);
  const placement = existing ? { phaseTitle: t`Revisión ${request.revision} del encargo`, phaseKind: "planeacion", phaseDeliverable: t("Las units que trabajan la parte revisada"),
    phaseExitCriteria: t("La parte revisada está planificada"), blockTitle: t("Plan de la parte revisada"), blockScope: [PART_SCOPE] }
    : { initiativePurpose: t`La parte de este proyecto en la initiative compartida ${request.share_id}: ${request.objective}`,
      initiativeRelease: t`${request.coordinator.project_id} recibe ${contract ? t`el contrato ${contract}` : t("la entrega")} publicado en el hub`,
      phaseTitle: t("Planeación de la parte"), phaseKind: "planeacion", phaseDeliverable: t("Las units que trabajan la parte"), phaseExitCriteria: t("La parte está planificada"),
      blockTitle: t("Plan de la parte"), blockScope: [PART_SCOPE] };
  return createComposedUnit(root, { goal, kind: "general", risk: "medium", deliverable: "report", assignedRole: "orchestrator", writeSet: [PART_SCOPE], acceptance,
    initiativeId: initiative, ...placement }, { createdBy: null });
}

/** Los encargos del hub: cada `request/<parte>.json` de cada compartida. */
async function hubRequests(env) {
  const directory = join(hubPaths(env).clone, "initiatives");
  if (!(await exists(directory))) return [];
  const requests = [];
  for (const share of (await readdir(directory)).sort()) {
    const folder = join(directory, share, "request");
    if (!HUB_SEGMENT.test(share) || !(await exists(folder))) continue;
    for (const name of (await readdir(folder)).filter((entry) => entry.endsWith(".json")).sort()) {
      requests.push({ share, path: `initiatives/${share}/request/${name}` });
    }
  }
  return requests;
}

/**
 * Toma los encargos de esta máquina: baja el hub (sin red, trabaja con lo último
 * que bajó) y crea la initiative local de cada encargo nuevo o revisado. Sin hub,
 * null. Lo que no puede tomar lo dice, con su motivo.
 */
export async function takeMailbox({ env = process.env, now = new Date() } = {}) {
  const config = await readHubConfig(env);
  if (!config) return null;
  let offline = null;
  try { await hubSync({ env }); } catch (error) { offline = error.message; }
  const { machine_id: machine } = await machineIdentity(env);
  const projects = new Map();
  for (const root of await hubProjects(env)) {
    const installed = await containingProject(root);
    if (installed && sameRoot(installed, root)) projects.set((await projectIdentity(root)).project_id, root);
  }
  const taken = [], skipped = [];
  for (const { share, path } of await hubRequests(env)) {
    const request = await readHubFile(env, path);
    if (request?.part?.machine !== machine) continue;
    const root = projects.get(request.part.project_id);
    if (!root) { skipped.push({ share, part: request.part.project_id, why: t`${request.part.project_id} no es un proyecto de esta máquina en el hub` }); continue; }
    const record = await readPartRecord(root, share);
    if (record && record.revision >= request.revision) continue;
    const initiative = record?.initiative ?? await freeInitiativeName(root, request.coordinator.initiative);
    const unit = await createPartUnit(root, initiative, request, { revised: Boolean(record) });
    await writePartRecord(root, { schema_version: "1.0.0", share_id: share, initiative,
      origin: { hub: config.remote, share, part: request.part.project_id }, coordinator: request.coordinator, objective: request.objective,
      expected_contract: request.expected_contract ?? null, revision: request.revision, taken_at: now.toISOString(), delivered: record?.delivered ?? null });
    taken.push({ share, project: root, initiative, unit: unit.id, revision: request.revision });
  }
  return { status: offline ? "offline" : "synced", ...(offline ? { why: t`se leyó lo último que bajó esta máquina: ${offline}` } : {}), taken, ...(skipped.length ? { skipped } : {}) };
}

/**
 * `nilo hub:part:deliver --share ID [--contract ID] --session-id ID` (S3,
 * 22.0.0): la sesión de la parte marca su entrega. Si el encargo esperaba un
 * contrato, tiene que estar publicado por este proyecto en el hub (y se entrega
 * con su huella); el coordinador sólo lo da por cumplido con esa huella. Después
 * publica el estado y sincroniza.
 */
export async function deliverPart({ project = ".", share, contract = null, sessionId, env = process.env, now = new Date() } = {}) {
  const root = await resolveProject(project);
  const record = HUB_SEGMENT.test(share ?? "") ? await readPartRecord(root, share) : null;
  if (!record) throw shareError("PART-UNKNOWN", t`este proyecto no trabaja ninguna parte de ${JSON.stringify(share ?? null)}: sus partes las toma wake del hub`);
  await requirePlanningAuthority(root, { sessionId, adds: record.initiative, env });
  const expected = contract ?? record.expected_contract;
  if (record.expected_contract && expected !== record.expected_contract) {
    throw shareError("PART-CONTRACT-MISMATCH", t`el encargo espera el contrato ${record.expected_contract}, no ${expected}`);
  }
  let delivered = null;
  if (expected) {
    const { project_id: projectId } = await projectIdentity(root);
    const published = await readHubFile(env, `projects/${projectId}/contracts/${expected}.json`);
    if (!published) throw shareError("PART-CONTRACT-MISSING", t`${expected} no está publicado en el hub: nilo hub:contract:publish --id ${expected} --from FILE, y después entrega`);
    assertHubContract(published, t("el contrato publicado"));
    delivered = { project_id: projectId, id: expected, contract_sha256: published.contract_sha256, revision: published.revision };
  }
  await writePartRecord(root, { ...record, delivered: { at: now.toISOString(), ...(delivered ? { contract: delivered } : {}) } });
  const sync = await publishHub({ project: root, env, now });
  return { status: "delivered", share_id: share, initiative: record.initiative, ...(delivered ? { contract: delivered } : {}), pushed: sync.pushed };
}
