import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { readJson } from "#core/json";
import { exists } from "#core/paths";
import { archiveRetired } from "#install/release-13-migration";

/**
 * Migración a 20.0.0: el planner se retira (P3) y la exploración pasa al
 * explorer (E1).
 *
 * La migración genérica de roles retirados ya lleva al orchestrator las units
 * del planner y quita su prompt y su perfil nativo generado. Aquí va lo propio
 * de esta versión:
 *
 * - Una unit del planner en una fase de exploración la trabaja el explorer, en
 *   Sonnet, y no la sesión (`release20Successor`).
 * - Lo vivo del planner (sus claims, de unit o de contexto de planificación, y
 *   sus delegaciones DISPATCHED) no tiene quién lo cierre: se archiva en
 *   `.Nilo/runtime/legacy-20/` y sale del runtime, y lo que estaba a medias lo
 *   retoma la sesión con `next`.
 *
 * Puro respecto al disco, como `release17Archive`: devuelve contenido y
 * retiradas para que `upgrade` los escriba con su backup y su rollback.
 */

export const LEGACY_ARCHIVE_20 = ".Nilo/runtime/legacy-20";

const LIVE_PLANNER = Object.freeze([
  { directory: ".Nilo/runtime/claims", live: (document) => document?.role === "planner" },
  { directory: ".Nilo/runtime/agents/delegations", live: (document) => document?.to_role === "planner" && document?.status === "DISPATCHED" },
]);

async function livePlannerFiles(root) {
  const files = [];
  for (const { directory, live } of LIVE_PLANNER) {
    if (!(await exists(join(root, directory)))) continue;
    for (const name of (await readdir(join(root, directory))).filter((entry) => entry.endsWith(".json")).sort()) {
      if (live(await readJson(join(root, directory, name)).catch(() => null))) files.push(`${directory}/${name}`);
    }
  }
  return files;
}

export async function release20Archive(root) {
  return archiveRetired(root, { archiveDirectory: LEGACY_ARCHIVE_20, files: await livePlannerFiles(root) });
}

/** El sucesor de una unit del planner según su fase: el explorer en una de exploración; si no, el de `RETIRED_ROLE_REPLACEMENT`. */
export function release20Successor(role, phaseKind) {
  return role === "planner" && phaseKind === "exploracion" ? "explorer" : null;
}
