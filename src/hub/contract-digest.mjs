import { IDENTITY_ID, UPPER_ID, canonicalJson, sha256 } from "#core/json";
import { t } from "#core/texts";

/**
 * La huella de un contrato del hub (H3, 22.0.0), aparte de su publicación: la
 * leen quien publica y ancla (`#hub/contracts`) y quien juzga si una parte
 * entregó (`#hub/part-state`), que no puede depender de la publicación.
 */

/** El id de un contrato es un id de registro (`UPPER_ID`) y el de su proyecto, su identidad: un solo dueño, `#core/json`. */
export const CONTRACT_ID = UPPER_ID;
export const CONTRACT_PROJECT_ID = IDENTITY_ID;

function contractError(code, message) {
  const error = new Error(`${code}: ${message}`);
  error.code = code;
  return error;
}

/** La huella de un contrato: su id, su proyecto, la revisión y el documento, en JSON canónico. */
export const contractDigest = ({ id, project_id: projectId, revision, document }) => sha256(canonicalJson({ id, project_id: projectId, revision, document }));

/** Lo que no cuadra de un contrato, o null si su forma y su huella son las suyas. */
export function contractProblem(contract) {
  if (!contract || typeof contract !== "object") return { code: "HUB-CONTRACT-INVALID", detail: t("no es un objeto") };
  if (!CONTRACT_ID.test(contract.id ?? "") || !CONTRACT_PROJECT_ID.test(contract.project_id ?? "") || typeof contract.revision !== "string") {
    return { code: "HUB-CONTRACT-INVALID", detail: t("no tiene id, project_id y revisión") };
  }
  if (contract.contract_sha256 !== contractDigest(contract)) {
    return { code: "HUB-CONTRACT-TAMPERED", detail: t`${contract.project_id}/${contract.id} no coincide con su huella: el contenido cambió después de publicarse` };
  }
  return null;
}

/** Un contrato tal como está, o el error que dice qué no cuadra. */
export function assertHubContract(contract, label = t("el contrato")) {
  const problem = contractProblem(contract);
  if (problem) throw contractError(problem.code, `${label} ${problem.detail}`);
  return contract;
}
