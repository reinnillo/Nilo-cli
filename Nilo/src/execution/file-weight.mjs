import { readFileSync, statSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { readJson } from "#core/json";
import { exists, harnessPaths } from "#core/paths";
import { scmFor } from "#core/scm";

/**
 * El peso de lo que toca una unit, por un solo sitio (R1, 22.8.0): cuántas
 * líneas tiene cada archivo, cuánto creció en una entrega y cuántas units lo
 * tocaron. Lo leen la talla de la unit (T1), la entrega, la inspección (C1), la
 * planificación (F2) y `structure:check` (E1). Antes no había medida: la talla
 * contaba archivos, y sumar 300 líneas a uno de 1.300 era rutina.
 *
 * Todo es lo observado (el árbol, las revisiones y los runs que ya existen); nada
 * lo declara un agente.
 */

/** Un archivo es binario si lleva un byte nulo en su cabecera: no tiene líneas que contar. */
const BINARY_PROBE = 8000;

/** Líneas de un contenido, o null si es binario. Una última línea sin salto también cuenta. */
export function countLines(bytes) {
  if (bytes === null || bytes === undefined) return null;
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(String(bytes));
  if (buffer.subarray(0, BINARY_PROBE).includes(0)) return null;
  if (!buffer.length) return 0;
  let lines = 0;
  for (const byte of buffer) if (byte === 10) lines += 1;
  return buffer[buffer.length - 1] === 10 ? lines : lines + 1;
}

/** Las líneas de `path` en el árbol de trabajo, o null si no existe, es un directorio o es binario. */
function workingLines(root, path) {
  const absolute = join(root, path);
  const stat = statSync(absolute, { throwIfNoEntry: false });
  if (!stat?.isFile()) return null;
  return countLines(readFileSync(absolute));
}

/**
 * `[{ path, lines }]` de `paths` en el árbol de trabajo: sin lo que el proyecto
 * ignora, sin lo que no existe y sin binarios, que no tienen líneas que pesen.
 */
export function fileWeight(root, paths, { scm = scmFor(root), filtered = false } = {}) {
  const weights = [];
  // Sin repositorio todavía (un proyecto git antes de `git init`) no hay nada ignorado que apartar; `filtered` dice que
  // quien llama ya los apartó (`versionedFiles`), sin preguntar a git por cada uno.
  const versioned = !filtered && scm.available();
  for (const path of [...new Set(paths)].sort()) {
    if (versioned && scm.isIgnored(path)) continue;
    const lines = workingLines(root, path);
    if (lines !== null) weights.push({ path, lines });
  }
  return weights;
}

/**
 * Los archivos del proyecto que no ignora: con git, lo versionado y lo nuevo sin
 * ignorar (dos llamadas, no una por archivo); sin git, el árbol del proyecto
 * menos lo que la instantánea no guarda.
 */
export async function versionedFiles(root, { scm = scmFor(root), tree = () => [] } = {}) {
  if (scm.name === "git") return scm.available() ? [...new Set([...await scm.trackedPaths(), ...await scm.untrackedPaths()])].sort() : tree();
  return tree().filter((path) => !scm.isIgnored(path));
}

/**
 * El peso de una entrega frente a `base`: el `--stat` que se guarda con ella y,
 * por ruta, sus líneas antes y después con su estado (`created`, `changed`,
 * `deleted`). Un archivo que existía en la base y cuyo contenido no se puede leer
 * (una base sin git que sólo guarda hashes) da `lines_before: null`: no se
 * inventa. Los binarios quedan con `null` en el lado que lo es.
 */
export async function deliveryWeight(root, base, paths, { scm = scmFor(root) } = {}) {
  const files = [...new Set(paths)].sort().map((path) => {
    const existed = Boolean(base) && scm.contentId(base, path) !== null;
    const before = existed ? countLines(scm.blobAt(base, path)) : null;
    const present = statSync(join(root, path), { throwIfNoEntry: false })?.isFile() ?? false;
    const after = present ? workingLines(root, path) : null;
    return { path, status: !existed ? "created" : present ? "changed" : "deleted", lines_before: before, lines_after: after };
  });
  return { stat: await scm.diffStat(base, paths), files };
}

/** Los runs de código guardados, el vigente de cada unit y los archivados: donde quedan los commits por unit. */
async function storedRuns(directory) {
  if (!(await exists(directory))) return [];
  const runs = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) { if (entry.name !== "logs") runs.push(...await storedRuns(path)); continue; }
    if (!entry.name.endsWith(".json")) continue;
    const run = await readJson(path).catch(() => null);
    if (run?.unit_id && Array.isArray(run.rounds)) runs.push(run);
  }
  return runs;
}

/** Cada entrega de un run que llegó a commit con su PASS: la unit, cuándo, el commit y lo que midió la entrega. */
function committedDeliveries(run) {
  const deliveries = [
    ...run.rounds.map((round) => ({ audit: round.audit, delivery: round.developer })),
    ...(run.debug_rounds ?? []).map((entry) => ({ audit: entry.audit, delivery: entry })),
  ];
  return deliveries.filter(({ audit }) => audit?.unit_commit?.sha)
    .map(({ audit, delivery }) => ({ unit: run.unit_id, at: audit.recorded_at ?? run.updated_at ?? null, sha: audit.unit_commit.sha,
      paths: audit.unit_commit.paths ?? [], weight: delivery?.weight ?? [] }));
}

/**
 * Por archivo, las units `DONE` que lo tocaron y su serie de líneas, desde los
 * commits por unit que ya existen (U2, 9.0.0): `[{ path, units, series, grew_heavy }]`.
 * `series` es `[{ unit, at, lines }]` en orden de fecha, con las líneas del
 * archivo en el commit de esa unit; `grew_heavy`, las entregas que lo hicieron
 * crecer por encima del umbral (T1). `since` (ISO) recorta la ventana.
 */
export async function unitHistoryWeight(root, { since = null, scm = scmFor(root) } = {}) {
  const seen = new Set();
  const byPath = new Map();
  for (const run of await storedRuns(harnessPaths(root).codeRuns)) {
    for (const delivery of committedDeliveries(run)) {
      const key = `${delivery.unit}@${delivery.sha}`;
      if (seen.has(key) || (since && delivery.at && delivery.at < since)) continue;
      seen.add(key);
      const heavy = new Set(delivery.weight.filter((entry) => entry.grew_heavy).map((entry) => entry.path));
      for (const path of delivery.paths) {
        const entry = byPath.get(path) ?? { path, units: [], series: [], grew_heavy: [] };
        if (!entry.units.includes(delivery.unit)) entry.units.push(delivery.unit);
        entry.series.push({ unit: delivery.unit, at: delivery.at, lines: countLines(scm.blobAt(delivery.sha, path)) });
        if (heavy.has(path)) entry.grew_heavy.push({ unit: delivery.unit, at: delivery.at });
        byPath.set(path, entry);
      }
    }
  }
  return [...byPath.values()]
    .map((entry) => ({ ...entry, units: entry.units.sort(), series: entry.series.sort((left, right) => String(left.at).localeCompare(String(right.at))) }))
    .sort((left, right) => left.path.localeCompare(right.path));
}
