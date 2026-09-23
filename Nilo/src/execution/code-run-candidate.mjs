import { join } from "node:path";
import { readJson } from "#core/json";
import { exists, harnessPaths } from "#core/paths";

/**
 * Entregas del candidato registradas en el documento del code-run: cada ronda
 * de developer y cada vuelta de debugger que dejó diff, en orden.
 *
 * El documento del run es la fuente de verdad de quién entregó qué; el
 * historial es un log secundario que puede haber perdido el evento `developer`
 * (#43). `audit:create` (H2, 5.14.0) y los lectores del rol obligatorio (#46)
 * tienen que responder lo mismo a "¿hay candidato?", así que leen de aquí.
 * Vive sin dependencias de la CLI porque lo consultan el cierre, `next` y la
 * auditoría.
 */
export function codeRunDeliveries(run) {
  return [
    ...(run?.rounds ?? []).filter((round) => round.developer?.agent_id).map((round) => ({ agent_id: round.developer.agent_id,
      run_id: `code-run-${run.run_id}-developer-${round.round}`, audit: round.audit, at: round.developer.recorded_at })),
    ...(run?.debug_rounds ?? []).filter((round) => round.agent_id && round.diff).map((round) => ({ agent_id: round.agent_id,
      run_id: `code-run-${run.run_id}-debugger-${round.index}`, audit: round.audit, at: round.recorded_at })),
  ].sort((left, right) => Date.parse(left.at) - Date.parse(right.at));
}

/** El documento del code-run de la unit, o `null` si no tiene o no se puede leer. */
export async function readUnitCodeRun(root, id) {
  const path = join(harnessPaths(root).codeRuns, `${id}.json`);
  return (await exists(path)) ? readJson(path).catch(() => null) : null;
}
