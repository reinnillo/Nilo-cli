import { sha256 } from "#core/json";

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

/** Selección económica de candidatos; sólo un revisor puede juzgar su significado. */
const words = (text) => new Set(String(text ?? "").slice(0, 16_000).toLowerCase().normalize("NFD")
  .replace(/\p{M}/gu, "").match(/[\p{L}\p{N}]{3,}/gu) ?? []);

export function memoryReviewCandidates(entries, { maxEntries = 200, maxPairs = 40, cursor = 0, pairCursor = 0 } = {}) {
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1 || !Number.isSafeInteger(maxPairs) || maxPairs < 1
    || !Number.isSafeInteger(cursor) || cursor < 0 || !Number.isSafeInteger(pairCursor) || pairCursor < 0) {
    throw new RangeError("Los presupuestos de revisión deben ser enteros positivos");
  }
  const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name));
  const start = sorted.length ? cursor % sorted.length : 0;
  const selected = Array.from({ length: Math.min(maxEntries, sorted.length) }, (_, index) => sorted[(start + index) % sorted.length])
    .map((entry) => ({ entry, words: words(`${entry.description}\n${entry.body}`),
      sources: new Set((entry.sources ?? []).map((source) => source.path)) }));
  const pairs = [];
  for (let i = 0; i < selected.length; i += 1) {
    for (let j = i + 1; j < selected.length; j += 1) {
      const left = selected[i]; const right = selected[j];
      const sharedWords = [...left.words].filter((word) => right.words.has(word)).length;
      const denominator = Math.max(left.words.size, right.words.size, 1);
      const sharedSources = [...left.sources].filter((path) => right.sources.has(path));
      const score = sharedWords / denominator;
      if (score < 0.25 && sharedSources.length === 0) continue;
      pairs.push({ names: [left.entry.name, right.entry.name], score, shared_sources: sharedSources.sort() });
    }
  }
  pairs.sort((a, b) => b.score - a.score || a.names.join("\0").localeCompare(b.names.join("\0")));
  const pairStart = pairs.length ? pairCursor % pairs.length : 0;
  return { entries_total: entries.length, entries_examined: selected.length, examined_names: selected.map(({ entry }) => entry.name),
    next_cursor: sorted.length ? (start + selected.length) % sorted.length : 0,
    next_pair_cursor: pairs.length ? (pairStart + Math.min(maxPairs, pairs.length)) % pairs.length : 0,
    pairs: Array.from({ length: Math.min(maxPairs, pairs.length) }, (_, index) => pairs[(pairStart + index) % pairs.length]),
    truncated: selected.length < entries.length || pairs.length > maxPairs };
}
