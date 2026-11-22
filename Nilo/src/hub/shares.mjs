import { INITIATIVE_ID, assertString, canonicalJson } from "#core/json";
import { resolveProject } from "#core/paths";
import { machineIdentity, projectIdentity } from "#autonomy/identity";
import { requirePlanningAuthority } from "#work/planning-authority";
import { readInitiativeTree } from "#work/unit-placement";
import { HUB_SEGMENT, hubPaths, hubSync, projectOwner, readHubFile, writeHubFile } from "#hub/hub";
import { publishHub } from "#hub/commands";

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

const CONTRACT_ID = /^[A-Z0-9][A-Z0-9._-]{2,79}$/;
const OBJECTIVE_MIN = 10;

function shareError(code, message) {
  const error = new Error(`${code}: ${message}`);
  error.code = code;
  return error;
}

export const shareId = (projectId, initiative) => `${projectId}.${initiative}`;
export const requestPath = (share, partProject) => `initiatives/${share}/request/${partProject}.json`;
export const partStatusPath = (share, machine) => `initiatives/${share}/parts/${machine}/status.json`;

/** La referencia de `depends_on` con que una unit del coordinador espera a una parte (S3). */
export const PART_REF = /^part:([A-Za-z0-9][A-Za-z0-9._-]{0,160})\/([a-z0-9][a-z0-9-]{0,80})$/;
export const partRef = (share, partProject) => `part:${share}/${partProject}`;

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
  if (!(await readInitiativeTree(root, initiative))) throw shareError("SHARE-INITIATIVE-UNKNOWN", `no hay initiative activa ${initiative} en este proyecto: la compartida es una initiative local que coordina`);
  assertString(objective, "--objective", { min: OBJECTIVE_MIN });
  if (contract !== null && contract !== undefined && !CONTRACT_ID.test(contract)) throw shareError("SHARE-CONTRACT-INVALID", `--contract es el id del contrato que la parte publicará (MAYÚSCULAS), no ${JSON.stringify(contract)}`);
  // Antes de escribir el encargo: la ficha de este proyecto en el hub (lo hace casa del coordinador) y lo último de las demás.
  await publishHub({ project: root, env, now });
  const { machine_id: machine } = await machineIdentity(env);
  const { project_id: coordinator } = await projectIdentity(root);
  if (!HUB_SEGMENT.test(part ?? "") || part === coordinator) throw shareError("SHARE-PART-INVALID", `--part es el id de un proyecto de otra máquina en el hub (nilo hub:show), no ${JSON.stringify(part ?? null)}`);
  const owner = await projectOwner(hubPaths(env).clone, coordinator);
  if (owner !== machine) throw shareError("SHARE-NOT-HOME", `la casa de ${coordinator} en el hub es ${owner}: coordina desde esa máquina`);
  const partCard = await readHubFile(env, `projects/${part}/card.json`);
  if (!partCard?.machine) throw shareError("SHARE-PART-UNKNOWN", `${part} no está en el hub: su máquina tiene que unirse (nilo hub:join --project RUTA) antes de recibir encargos`);
  if (partCard.machine === machine) {
    throw shareError("SHARE-PART-SAME-MACHINE", `${part} vive en esta misma máquina: no hace falta compartir; trabájalo como una initiative más de ese proyecto`);
  }
  const share = shareId(coordinator, initiative);
  const path = requestPath(share, part);
  const current = await readHubFile(env, path);
  const request = { share_id: share, coordinator: { machine, project_id: coordinator, initiative }, part: { project_id: part, machine: partCard.machine },
    objective: objective.trim(), expected_contract: contract ?? null };
  const terms = ({ coordinator: c, part: p, objective: o, expected_contract: e }) => canonicalJson({ c, p, o, e });
  const same = current && terms(current) === terms(request);
  const result = { share_id: share, part: request.part, dependency: partRef(share, part),
    next: `una unit de ${initiative} que necesite esta parte la espera con depends_on ["${partRef(share, part)}"] (nilo work:update)` };
  if (same) return { status: "unchanged", revision: current.revision, ...result };
  await writeHubFile(env, path, { schema_version: "1.0.0", ...request, author: machine, revision: (current?.revision ?? 0) + 1, requested_at: now.toISOString() });
  const sync = await hubSync({ env, message: `${machine}: encarga a ${part} su parte de ${share}` });
  return { status: current ? "re-requested" : "requested", revision: (current?.revision ?? 0) + 1, pushed: sync.pushed, ...result };
}
