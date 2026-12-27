import { sha256 } from "#core/json";
import { t } from "#core/texts";

/**
 * La huella sólo señala cambios para revisar; nunca demuestra equivalencia semántica.
 * Una entrada del catálogo trae el sha256 de su fichero, que ya cubre su cuerpo.
 */
export function memoryReviewFingerprint(entries) {
  return sha256([...entries].sort((a, b) => a.file.localeCompare(b.file)).map((entry) => [entry.file, entry.sha256 ?? sha256(entry)]));
}

/** La señal de cambio se limita a una pasada por hora; la revisión periódica, a una por día. */
export function memoryReviewDue(entries, previous, now = Date.now()) {
  if (!entries.length) return { due: false, reason: "empty" };
  const last = Date.parse(previous?.reviewed_at ?? "");
  if (!Number.isFinite(last)) return { due: true, reason: "initial" };
  const elapsed = Math.max(0, now - last);
  if (elapsed >= 86_400_000) return { due: true, reason: "periodic" };
  if (elapsed >= 3_600_000 && memoryReviewFingerprint(entries) !== previous.fingerprint) return { due: true, reason: "changed" };
  return { due: false, reason: "within_interval" };
}

const pairKey = (names) => [...names].sort().join("\0");

/**
 * Candidatos de una revisión por vecindad (MEM4, 1.4.0). Se examinan primero las
 * entradas cuyo fichero cambió desde `since` (reloj real) y después las demás, por nombre, desde
 * `cursor`: de cada una, sus vecinas (`neighbors(entry)`, del índice de
 * búsqueda). La vuelta empieza por lo esencial (`essential(entry)`; ME3, 1.8.2), que es
 * lo que se paga en todas las sesiones. Un par sale una vez, y no vuelve si ya se juzgó (`judged`) y
 * ninguna de las dos cambió, ni una fuente que citan (`sourcesChanged`, por
 * nombre: también se examinan primero). Se para en `maxEntries` examinadas o `maxPairs`
 * pares; el cursor avanza sólo por lo examinado, así la vuelta cubre toda la
 * memoria. Selección económica: sólo un revisor juzga el significado.
 */
export async function memoryReviewCandidates(entries, { neighbors, maxEntries = 200, maxPairs = 40, cursor = 0, since = null, judged = {}, sourcesChanged = [], essential = () => false } = {}) {
  if (typeof neighbors !== "function" || !Number.isSafeInteger(maxEntries) || maxEntries < 1 || !Number.isSafeInteger(maxPairs) || maxPairs < 1
    || !Number.isSafeInteger(cursor) || cursor < 0) {
    throw new RangeError(t("Los presupuestos de revisión deben ser enteros positivos"));
  }
  const sorted = [...entries].sort((a, b) => Number(essential(b)) - Number(essential(a)) || a.name.localeCompare(b.name));
  const byName = new Map(sorted.map((entry) => [entry.name, entry]));
  const start = sorted.length ? cursor % sorted.length : 0;
  const changedSince = Date.parse(since ?? "");
  const reread = new Set(sourcesChanged);
  const changed = sorted.filter((entry) => reread.has(entry.name) || (Number.isFinite(changedSince) && (entry.mtime_ms ?? 0) > changedSince));
  const queue = [...changed.map((entry) => ({ entry, fromCursor: false })),
    ...Array.from({ length: sorted.length }, (_, index) => ({ entry: sorted[(start + index) % sorted.length], fromCursor: true }))];
  const examined = new Set(); const seen = new Set(); const pairs = [];
  let advanced = 0; let stopped = null;
  for (const { entry, fromCursor } of queue) {
    if (examined.size >= maxEntries) { stopped = "entries"; break; }
    if (examined.has(entry.name)) { if (fromCursor) advanced += 1; continue; }
    const found = [];
    for (const neighbor of await neighbors(entry)) {
      const other = byName.get(neighbor.name);
      const key = pairKey([entry.name, neighbor.name]);
      if (!other || seen.has(key) || found.some((pair) => pair.key === key)) continue;
      const [left, right] = [entry, other].sort((a, b) => a.name.localeCompare(b.name));
      const previous = judged[key];
      found.push({ key, judged: Boolean(previous && previous[0] === left.sha256 && previous[1] === right.sha256 && !reread.has(left.name) && !reread.has(right.name)),
        names: [left.name, right.name], score: neighbor.similarity, shared_sources: neighbor.shared_sources ?? [] });
    }
    const fresh = found.filter((pair) => !pair.judged);
    // Una entrada se examina entera o no se examina: lo que no cabe espera a la pasada siguiente.
    if (pairs.length && pairs.length + fresh.length > maxPairs) { stopped = "pairs"; break; }
    examined.add(entry.name);
    if (fromCursor) advanced += 1;
    for (const pair of found) seen.add(pair.key);
    pairs.push(...fresh.map(({ key: _key, judged: _judged, ...pair }) => pair));
  }
  pairs.sort((a, b) => b.score - a.score || a.names.join("\0").localeCompare(b.names.join("\0")));
  return { entries_total: entries.length, entries_examined: examined.size, examined_names: [...examined],
    entries_changed: changed.length, advanced, max_entries: maxEntries, next_cursor: sorted.length ? (start + advanced) % sorted.length : 0,
    pairs, truncated: stopped !== null };
}

/** Recuerda los pares juzgados con la huella de sus dos ficheros, los más recientes, hasta `max`. */
export function rememberJudged(judged, pairs, max = 10_000) {
  const next = { ...(judged ?? {}) };
  for (const { names, sha256: hashes } of pairs) {
    const key = pairKey(names);
    delete next[key];
    next[key] = hashes;
  }
  const keys = Object.keys(next);
  for (const key of keys.slice(0, Math.max(0, keys.length - max))) delete next[key];
  return next;
}
