import { existsSync, readFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { blobAt } from "#core/git";
import { readJson, sha256 } from "#core/json";
import { exists, harnessPaths } from "#core/paths";
import { pathMatchesPattern } from "#execution/code-unit";
import { openFlashes, readFlashes } from "#work/flash";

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
 * Lo que una entrega dejó en una ruta, como función `ruta → digest` (o `null`
 * si la entrega no lo registra): del blob en su commit o de su huella.
 */
export function deliveredDigest(root, delivery) {
  const contents = new Map(deliveryContents(root, delivery?.diff, delivery?.candidate ?? null));
  return (path) => contents.get(path) ?? null;
}

/** Estados de un run en los que su unit escribe, o va a escribir, en el árbol. */
const WRITING_RUN_STATES = new Set(["PENDING", "DEVELOPING", "DEBUGGING"]);

const covers = (patterns, path) => (patterns ?? []).some((pattern) => pathMatchesPattern(path, pattern));

async function jsonFiles(folder) {
  if (!(await exists(folder))) return [];
  const names = (await readdir(folder)).filter((entry) => entry.endsWith(".json"));
  return (await Promise.all(names.map((name) => readJson(join(folder, name))))).filter(Boolean);
}

/** El estado de un run en el instante `moment`, de sus transiciones; `null` si aún no existía. */
function runStateAt(run, moment) {
  let state = null;
  for (const transition of run.transitions ?? []) if (Date.parse(transition.at) <= moment) state = transition.to;
  return state;
}

/**
 * Los claims vivos en `moment`. Uno que sigue en `claims/` vive desde que se
 * tomó: un heartbeat sólo renueva un claim vigente, así que no tuvo huecos. Uno
 * de `recovery/` vivió hasta que se soltó o venció; el número con que empieza
 * su fichero es el instante en que se movió, la cota que vale si no guarda
 * `released_at`.
 */
async function claimsAt(paths, moment) {
  const live = (await jsonFiles(paths.claims)).filter((claim) => Date.parse(claim.acquired_at) <= moment && Date.parse(claim.expires_at) > moment);
  if (!(await exists(paths.recovery))) return live;
  const past = [];
  for (const name of (await readdir(paths.recovery)).filter((entry) => /^\d+-.*\.json$/.test(entry))) {
    const claim = await readJson(join(paths.recovery, name)).catch(() => null);
    if (!claim?.acquired_at) continue;
    const end = Math.min(Number(name.split("-")[0]), Date.parse(claim.released_at ?? "") || Infinity, Date.parse(claim.expires_at) || Infinity);
    if (Date.parse(claim.acquired_at) <= moment && moment < end) past.push(claim);
  }
  return [...live, ...past];
}

/** ¿Estaba abierto el flash en `moment`? Escribe desde su brief hasta que se commitea (`DONE`). */
function flashOpenAt(flash, moment) {
  if (!flash.brief?.at || Date.parse(flash.brief.at) > moment) return false;
  return flash.status !== "DONE" || Date.parse(flash.commit?.at ?? flash.updated_at) > moment;
}

/**
 * Lo que otros tienen en el árbol frente a la unit `unitId`.
 *
 * - `deliveries`: lo que las demás units registraron como entregado (#71), por
 *   ruta y contenido, con la unit que lo entregó. Sólo cuenta dentro del
 *   write-set de quien lo registró, que es lo único que puede entregar: su rango
 *   también arrastra lo que otra commiteó en la misma rama.
 * - `writers`: quién escribe en curso, sin haberlo entregado (#84). Los claims y
 *   el write-gate admiten varios escritores a la vez, cada uno dueño de su
 *   write-set, y `next` reparte así un bloque. Lo son los runs de otras units que
 *   están escribiendo, los claims vivos de otras units con write-set (los claims
 *   vivos son disjuntos y el write-gate autoriza escribir con cualquiera) y los
 *   flashes abiertos, que no reclaman.
 *
 * `at` pregunta por los escritores de otro instante: el de una entrega que se
 * registró sin decidir su atribución (antes de 8.0.1), que se decide con lo que
 * se sabía al registrarla, no con quién escribe ahora. Los runs, también los
 * archivados, cuentan por su estado en ese instante; los claims y los flashes,
 * por su vida.
 */
export async function foreignWork(root, unitId, { at = null } = {}) {
  const paths = harnessPaths(root);
  const moment = at === null ? null : Date.parse(at);
  const deliveries = new Map();
  const writers = [];
  for (const folder of [paths.codeRuns, join(paths.codeRuns, "archive")]) {
    for (const run of await jsonFiles(folder)) {
      if (!run.unit_id || run.unit_id === unitId) continue;
      const writePaths = run.unit?.scope?.write_paths ?? [];
      const state = moment === null ? (folder === paths.codeRuns ? run.state : null) : runStateAt(run, moment);
      if (WRITING_RUN_STATES.has(state) && writePaths.length) {
        writers.push({ id: run.unit_id, source: "code-run", patterns: writePaths });
      }
      const delivered = [...(run.rounds ?? []).map((round) => [round.developer?.diff, round.developer?.candidate]),
        ...(run.debug_rounds ?? []).map((round) => [round.diff, null])];
      for (const [diff, fingerprint] of delivered) {
        for (const [path, digest] of deliveryContents(root, diff, fingerprint)) {
          if (!covers(writePaths, path)) continue;
          if (!deliveries.has(path)) deliveries.set(path, new Map());
          if (!deliveries.get(path).has(digest)) deliveries.get(path).set(digest, run.unit_id);
        }
      }
    }
  }
  const now = Date.now();
  const claims = moment === null ? (await jsonFiles(paths.claims)).filter((claim) => Date.parse(claim.expires_at) > now) : await claimsAt(paths, moment);
  for (const claim of claims) {
    if (!claim.work_item_id || claim.work_item_id === unitId || !claim.write_set?.length) continue;
    writers.push({ id: claim.work_item_id, source: "claim", patterns: claim.write_set });
  }
  // Un flash abierto no reclama: escribe las rutas de su brief y las deja sin commitear hasta `DONE`.
  const flashes = moment === null ? await openFlashes(root) : (await readFlashes(root)).filter((flash) => flashOpenAt(flash, moment));
  for (const flash of flashes) {
    if (flash.brief?.paths?.length) writers.push({ id: flash.id, source: "flash", patterns: flash.brief.paths });
  }
  return { deliveries, writers };
}

/**
 * De quién es una ruta que la unit tiene en su candidato, si no es suya. Es la
 * regla única de la medida del candidato, de su certificación y de `changes`.
 *
 * - Si su contenido es el que otra unit registró como entregado, es de esa unit
 *   (#71); si la unit lo cambió después, el contenido difiere y es suyo.
 * - Si cae en el write-set propio, es del candidato: quién más la declare no
 *   quita lo que la unit sí cambió.
 * - Si no, y un escritor en curso la cubre, es de ese escritor (#84).
 * - Lo que nadie escribe en curso es del candidato, y fuera del write-set es una
 *   violación.
 *
 * `digest` es una función: el contenido sólo se lee si otra unit entregó esa ruta.
 */
export function foreignOwner(foreign, path, { writePaths = [], digest = () => null } = {}) {
  const delivered = foreign?.deliveries?.get(path);
  const deliverer = delivered?.size ? delivered.get(digest()) : null;
  if (deliverer) return { path, owner: deliverer, reason: "delivered" };
  if (covers(writePaths, path)) return null;
  const writer = (foreign?.writers ?? []).find((entry) => covers(entry.patterns, path));
  return writer ? { path, owner: writer.id, reason: "in-flight", source: writer.source } : null;
}

/**
 * Lo que una entrega (la de una ronda del developer o una vuelta del debugger)
 * cambió de lo suyo: su diff menos lo que al registrarse atribuyó a otro. La
 * atribución se decide en ese momento y se guarda (`scope_foreign`), porque
 * quién escribe en curso cambia: cuando la hermana termine, su trabajo no puede
 * volver a caer en este candidato.
 */
export function ownChangedPaths(delivery) {
  const foreign = new Set((delivery?.scope_foreign ?? []).map((entry) => entry.path));
  return (delivery?.diff?.changed_paths ?? []).filter((path) => !foreign.has(path));
}
