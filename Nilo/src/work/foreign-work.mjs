import { existsSync, readFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { blobAt } from "#core/git";
import { readJson, sha256 } from "#core/json";
import { exists, harnessPaths } from "#core/paths";
import { pathMatchesPattern } from "#execution/code-unit";

/**
 * Lo que en el árbol de trabajo es de otro y no del candidato de una unit.
 *
 * Es una capa hoja: la medida del candidato (`#quality/candidate-plan`) y la
 * certificación (`#work/certification`) aplican la misma regla, y la segunda no
 * puede importar la primera sin un ciclo.
 */

const COMMIT_SHA = /^[0-9a-f]{40}$/;

/** Identidad del contenido de una ruta, comparable con la huella de una entrega `working-tree`. */
export function contentDigest(bytes) {
  return bytes === null ? "deleted" : sha256(bytes);
}

export function workingBytes(root, path) {
  const absolute = join(root, path);
  return existsSync(absolute) ? readFileSync(absolute) : null;
}

/** Lo que una entrega dejó en cada ruta: del blob en su commit, o de su huella si no se commiteó. */
function deliveryContents(root, diff, fingerprint) {
  if (fingerprint?.mode === "working-tree") return (fingerprint.files ?? []).map((file) => [file.path, file.content_sha256]);
  const head = fingerprint?.commit_sha ?? diff?.head;
  if (diff?.mode !== "commit-range" || !COMMIT_SHA.test(head ?? "")) return [];
  return (diff.changed_paths ?? []).map((path) => [path, contentDigest(blobAt(root, head, path))]);
}

/**
 * Lo que las demás units registraron como entregado (#71), por ruta: el
 * contenido que cada entrega dejó. Sólo cuenta dentro del write-set de quien la
 * registró, que es lo único que esa unit puede entregar: su rango también puede
 * arrastrar lo que otra commiteó en la misma rama.
 */
export async function foreignDeliveries(root, unitId) {
  const directory = harnessPaths(root).codeRuns;
  const contents = new Map();
  for (const folder of [directory, join(directory, "archive")]) {
    if (!(await exists(folder))) continue;
    for (const name of (await readdir(folder)).filter((entry) => entry.endsWith(".json"))) {
      const run = await readJson(join(folder, name));
      if (!run?.unit_id || run.unit_id === unitId) continue;
      const writePaths = run.unit?.scope?.write_paths ?? [];
      const deliveries = [...(run.rounds ?? []).map((round) => [round.developer?.diff, round.developer?.candidate]),
        ...(run.debug_rounds ?? []).map((round) => [round.diff, null])];
      for (const [diff, fingerprint] of deliveries) {
        for (const [path, digest] of deliveryContents(root, diff, fingerprint)) {
          if (!writePaths.some((pattern) => pathMatchesPattern(path, pattern))) continue;
          if (!contents.has(path)) contents.set(path, new Set());
          contents.get(path).add(digest);
        }
      }
    }
  }
  return contents;
}
