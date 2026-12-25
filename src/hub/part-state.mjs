import { t } from "#core/texts";
import { readHubConfig, readHubFile } from "#hub/hub";
import { contractProblem } from "#hub/contract-digest";

/**
 * La dependencia de tipo parte (S3, 22.0.0): una unit del coordinador que
 * necesita lo que entrega otra máquina pone en su `depends_on`
 * `part:<compartida>/<proyecto de la parte>`. Se cumple sólo con la parte
 * entregada en el hub (su estado `delivered` y, si el encargo esperaba un
 * contrato, ese contrato publicado con la huella que se entregó).
 *
 * Este módulo sólo lee el clon del hub —lo último que bajó esta máquina— y no
 * importa nada del trabajo: lo llama el resolutor de dependencias
 * (`#work/dependency-graph`), que es el único dueño de esa respuesta.
 */

export const PART_REF = /^part:([A-Za-z0-9][A-Za-z0-9._-]{0,160})\/([a-z0-9][a-z0-9-]{0,80})$/;
export const partRef = (share, partProject) => `part:${share}/${partProject}`;
export const isPartRef = (ref) => PART_REF.test(String(ref ?? ""));
export const requestPath = (share, partProject) => `initiatives/${share}/request/${partProject}.json`;
export const partStatusPath = (share, machine) => `initiatives/${share}/parts/${machine}/status.json`;

/** Los estados que publica una parte, en palabras del coordinador. */
export const PART_STATES = Object.freeze(["working", "paused", "waiting-owner", "delivered"]);

/** Lo que el coordinador sabe de una parte: el encargo, lo que publicó la otra máquina y su ficha. */
export async function readPart(ref, env = process.env) {
  const [, share, project] = PART_REF.exec(String(ref)) ?? [];
  if (!share || !(await readHubConfig(env))) return null;
  const request = await readHubFile(env, requestPath(share, project));
  if (!request) return null;
  const machine = request.part?.machine ?? null;
  const status = machine ? await readHubFile(env, partStatusPath(share, machine)) : null;
  const card = machine ? await readHubFile(env, `nodes/${machine}/card.json`) : null;
  return { share, project, machine, request, status, last_wake_at: status?.last_wake_at ?? card?.last_wake_at ?? null };
}

/** ¿Cumple la entrega? Entregada y, si se esperaba un contrato, publicado y con la huella que se entregó. */
async function delivered(part, env) {
  if (part.status?.state !== "delivered") return false;
  const expected = part.request.expected_contract;
  if (!expected) return true;
  const contract = await readHubFile(env, `projects/${part.project}/contracts/${expected}.json`);
  if (contractProblem(contract)) return false;
  return part.status.contract?.contract_sha256 === contract.contract_sha256;
}

/**
 * El estado de una parte en una frase: lo que publicó la otra máquina, con su
 * hora, sin comparar relojes («según publicó a las X»).
 */
export function describePart(part) {
  if (!part) return t("el encargo no está en el hub de esta máquina (nilo hub:sync baja lo último)");
  const who = t`${part.project} (máquina ${part.machine})`;
  const wake = part.last_wake_at ? t`último despertar publicado ${part.last_wake_at}` : t("sin despertares publicados");
  const status = part.status;
  if (!status) return t`${who} sin despertar: aún no tomó el encargo (${wake})`;
  const at = status.at ? t`según publicó el ${status.at}` : t("sin hora publicada");
  if (status.state === "delivered") return t`${who} entregó su parte (${at})${status.contract ? t`: contrato ${status.contract.id}` : ""}`;
  if (status.state === "paused") return t`${who} en pausa${status.until ? t` hasta ${status.until}` : ""} (${at}; ${wake})`;
  if (status.state === "waiting-owner") return t`${who} esperando al propietario: ${status.pending ?? t("hay")} pregunta(s) en su Human-Gate (${at}; ${wake})`;
  return t`${who} trabajando en su parte (${at}; ${wake})`;
}

/** El veredicto de una referencia de parte, con la forma del de una unit (`#work/dependency-graph`). */
export async function partVerdict(ref, env = process.env) {
  const part = await readPart(ref, env);
  if (!part) return { ref, kind: "part", status: null, satisfied: false, never: false, blocking: null, part: null, why: describePart(null) };
  const satisfied = await delivered(part, env);
  const status = part.status?.state ?? "requested";
  return { ref, kind: "part", status, satisfied, never: false, blocking: satisfied ? null : "PART-PENDING",
    part: { share: part.share, project: part.project, machine: part.machine, state: status, until: part.status?.until ?? null, at: part.status?.at ?? null,
      last_wake_at: part.last_wake_at }, why: describePart(part) };
}

