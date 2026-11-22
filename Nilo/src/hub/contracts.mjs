import { join } from "node:path";
import { assertObject, assertString, readJson, writeJsonAtomic } from "#core/json";
import { CONTRACT_ID, CONTRACT_PROJECT_ID, assertHubContract, contractDigest } from "#hub/contract-digest";
import { exists, resolveProject } from "#core/paths";
import { scmFor } from "#core/scm";
import { machineIdentity, projectIdentity } from "#autonomy/identity";
import { hubSync, readHubConfig, readHubFile, writeHubFile } from "#hub/hub";
import { publishHub } from "#hub/commands";

/**
 * Los contratos entre proyectos en el hub (H3, 22.0.0).
 *
 * Hasta 21.7.0 un contrato de servicio sólo vivía en el repo que lo consume
 * (`external-service-contracts`, anclado a un repo bajo la instalación): el
 * proyecto que expone no sabía quién lo usaba, y otra máquina no podía leerlo.
 * Ahora lo publica quien expone, en su ruta del hub, con la revisión de su
 * código y la huella de su contenido; quien consume lo lee de ahí, comprueba la
 * huella y lo ancla en su proyecto como hoy: uno alterado no valida.
 */

const ID = CONTRACT_ID;
const PROJECT_ID = CONTRACT_PROJECT_ID;
export const PINNED_DIRECTORY = join(".Nilo", "knowledge", "hub-contracts");
export { assertHubContract, contractDigest };

function contractError(code, message) {
  const error = new Error(`${code}: ${message}`);
  error.code = code;
  return error;
}

/**
 * `nilo hub:contract:publish --id ID --from FILE`: el proyecto que expone
 * publica su contrato en el hub con la revisión de su código. Republicar lo
 * mismo no cambia nada; otra revisión lo reemplaza con su huella nueva, y quien
 * lo ancló lo ve como cambio.
 */
export async function publishHubContract({ project = ".", id, document, env = process.env, now = new Date() } = {}) {
  const root = await resolveProject(project);
  assertString(id, "--id", { pattern: ID });
  assertObject(document, "el documento del contrato (--from)");
  const revision = scmFor(root).headId();
  if (!revision) throw contractError("HUB-CONTRACT-REVISION", `${root} no tiene ninguna revisión que anclar: commitea antes de publicar su contrato`);
  const { project_id: projectId } = await projectIdentity(root);
  const { machine_id: machine } = await machineIdentity(env);
  const path = `projects/${projectId}/contracts/${id}.json`;
  const unsigned = { id, project_id: projectId, revision, document };
  const digest = contractDigest(unsigned);
  const current = await readHubFile(env, path);
  if (current?.contract_sha256 === digest) return { status: "unchanged", project_id: projectId, id, revision, contract_sha256: digest };
  await writeHubFile(env, path, { schema_version: "1.0.0", ...unsigned, machine, published_at: now.toISOString(), contract_sha256: digest });
  const sync = await publishHub({ project: root, env, now });
  return { status: current ? "republished" : "published", project_id: projectId, id, revision, contract_sha256: digest, ...(current ? { previous_sha256: current.contract_sha256 } : {}),
    pushed: sync.pushed };
}

const pinnedPath = (root, projectId, id) => join(root, PINNED_DIRECTORY, projectId, `${id}.json`);

/** El contrato anclado en el proyecto, validado; null si no se ancló. */
export async function readPinnedHubContract(root, projectId, id) {
  const path = pinnedPath(root, projectId, id);
  if (!(await exists(path))) return null;
  return assertHubContract(await readJson(path), `el anclado ${PINNED_DIRECTORY}/${projectId}/${id}.json`);
}

/**
 * `nilo hub:contract:read --project-id P --id ID [--pin]`: lee del hub el
 * contrato de otro proyecto (antes baja lo último; sin red, lo último que bajó)
 * y comprueba su huella. Con `--pin` lo ancla en este proyecto; uno ya anclado
 * con otra huella no se pisa: el cambio se revisa antes.
 */
export async function readHubContract({ project = ".", projectId, id, pin = false, env = process.env, now = new Date() } = {}) {
  assertString(projectId, "--project-id", { pattern: PROJECT_ID });
  assertString(id, "--id", { pattern: ID });
  if (!(await readHubConfig(env))) throw contractError("HUB-NOT-JOINED", "esta máquina no está en ningún hub: nilo hub:join --remote URL");
  let synced = true, why = null;
  try { await hubSync({ env }); } catch (error) { synced = false; why = `se lee lo último que bajó esta máquina: ${error.message}`; }
  const hub = await readHubFile(env, `projects/${projectId}/contracts/${id}.json`);
  if (!hub) throw contractError("HUB-CONTRACT-NOT-FOUND", `${projectId} no publicó ${id} en el hub (nilo hub:show --project-id ${projectId} dice lo que expone)`);
  const contract = assertHubContract(hub, "el contrato del hub");
  const root = await resolveProject(project);
  const pinned = await readPinnedHubContract(root, projectId, id);
  const drift = pinned && pinned.contract_sha256 !== contract.contract_sha256;
  if (pin && drift) {
    throw contractError("HUB-CONTRACT-PINNED", `${projectId}/${id} está anclado con ${pinned.contract_sha256.slice(0, 12)} (revisión ${pinned.revision}) y el hub tiene `
      + `${contract.contract_sha256.slice(0, 12)} (revisión ${contract.revision}): revisa el cambio; para anclar el nuevo, borra ${PINNED_DIRECTORY}/${projectId}/${id}.json y vuelve a anclar`);
  }
  if (pin && !pinned) await writeJsonAtomic(pinnedPath(root, projectId, id), { ...contract, pinned_at: now.toISOString() });
  return { contract, synced, ...(why ? { why } : {}),
    ...(pinned ? { pinned: { contract_sha256: pinned.contract_sha256, revision: pinned.revision, drift: Boolean(drift) } } : pin ? { pinned: { contract_sha256: contract.contract_sha256, revision: contract.revision, drift: false, new: true } } : {}) };
}
