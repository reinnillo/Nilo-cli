import { t } from "#core/texts";
import { TOPIC, scanChangedSources } from "#knowledge/entry-files";
import { randomUUID } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { sha256, writeJsonAtomic } from "#core/json";
import { withLock } from "#core/lock";
import { containsSensitiveMaterial, SENSITIVE_NAMES } from "#core/untrusted-text";
import { harnessPaths, resolveProject } from "#core/paths";
import { EVERYWHERE, MEMORY_TYPES, essentialMemory, indexBudget, memoryEntries, memoryPaths, parseMemoryEntry, renderMemoryEntry, withMemoryNeighbors } from "#knowledge/memory";
import { memoryReviewCandidates, memoryReviewFingerprint, rememberJudged } from "#knowledge/memory-review";
import { applyMemoryTransaction, recoverMemoryTransaction } from "#knowledge/memory-transaction";
import { maintenanceDir, pendingMemoryReview, readOptional, reviewPath, statePath } from "#knowledge/memory-maintenance-status";

/** Lo observado de cada fuente citada y, de lo nuevo, si alguna cambió y qué entradas la citan. */
function sourceObservations(previous, scan) {
  const observed = { ...(previous ?? {}) };
  const names = new Set();
  for (const item of scan.observations) {
    const key = JSON.stringify([item.name, item.path]);
    if (item.actual !== item.expected && observed[key] !== item.actual) names.add(item.name);
    observed[key] = item.actual;
  }
  return { observed, changed: names.size > 0, names: [...names] };
}

async function measureMemoryIndex(root) {
  let bytes;
  try { bytes = await readFile(memoryPaths(root).index); }
  catch (error) { if (error.code === "ENOENT") return { exists: false, bytes: null, lines: null }; throw error; }
  const text = bytes.toString("utf8");
  const lines = text ? text.split("\n").length - (text.endsWith("\n") ? 1 : 0) : 0;
  return { exists: true, bytes: bytes.length, lines };
}

const publicReview = (review) => {
  const { originals: _originals, ...report } = review;
  return report;
};

/** El texto original ya incluye el cuerpo; no se envía dos veces al agente. */
export function memoryReviewBrief(review) {
  return { ...review, originals: (review.originals ?? []).map(({ body: _body, ...original }) => original) };
}

const essentialSize = (budget) => (budget?.core ? { entries: budget.core.total, chars: budget.core.chars ?? null } : null);

/** Desde qué parte de su sitio ocupada se pregunta por el tema de las reglas, y cuántas por revisión (ME3, 1.8.2). */
const RULES_FROM = 0.5;
const MAX_RULES = 20;
/**
 * Las reglas que llegan a toda sesión y quizá sólo valgan en un tema: se propone el que dicen sus fuentes, y decide quien revisa.
 * Una vez por contenido, y sólo si lo esencial empieza a pesar: en una memoria pequeña no hay nada que ganar.
 */
function rulesToPlace(entries, budget, judged = {}) {
  if (budget.core.chars < budget.core.max_chars * RULES_FROM) return [];
  return entries.filter((entry) => essentialMemory(entry) && entry.type === "feedback" && !entry.core && judged[entry.name] !== entry.sha256)
    .map((entry) => ({ name: entry.name, description: entry.description, file: entry.file, sha256: entry.sha256,
      suggested_topic: EVERYWHERE.includes(entry.topic) ? null : entry.topic }))
    .sort((left, right) => Number(right.suggested_topic !== null) - Number(left.suggested_topic !== null)).slice(0, MAX_RULES);
}

function reviewSummary(review) {
  return { entries_examined: review.coverage.entries_examined,
    entries_judged: new Set((review.judgments ?? []).flatMap((item) => item.names)).size,
    pairs_judged: review.judgments?.length ?? 0, merges: review.merges?.length ?? 0, doubts: review.doubts?.length ?? 0,
    sources_changed: new Set(review.coverage.sources.changed.flatMap((entry) => entry.sources)).size, source_references_unchecked: review.coverage.sources.unchecked,
    sources_changed_during_review: new Set((review.source_verification?.changed ?? []).flatMap((entry) => entry.sources)).size,
    source_references_unchecked_during_review: review.source_verification?.unchecked ?? 0,
    topics_set: review.topics?.length ?? 0,
    // Lo que se paga en cada sesión, antes y después (ME3, 1.8.2): una revisión que no lo reduce no sirvió.
    essential: { before: essentialSize(review.index_budget_before), after: essentialSize(review.index_budget_after ?? review.index_budget_before) },
    recovery_command: review.merges?.length || review.topics?.length ? `nilo memory:review:restore --id ${review.id}` : null };
}

export async function memoryReviewHistory({ project = "." } = {}) {
  const root = await resolveProject(project);
  const state = await readOptional(statePath(root));
  const reviews = [];
  for (const id of state?.history ?? []) {
    const review = await readOptional(reviewPath(root, id));
    if (!review) throw new Error(t`MEMORY-REVIEW-MISSING: falta el informe ${id}`);
    reviews.push({ id, status: review.status, started_at: review.started_at, completed_at: review.completed_at ?? null,
      merges: review.merges?.length ?? 0, doubts: review.doubts?.length ?? 0 });
  }
  return { reviews };
}

export async function showMemoryReview({ project = ".", id } = {}) {
  if (typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id)) throw new Error(t("MEMORY-REVIEW-ID: identificador de revisión inválido"));
  const root = await resolveProject(project);
  const review = await readOptional(reviewPath(root, id));
  if (!review) throw new Error(t("MEMORY-REVIEW-NOT-FOUND: no hay revisión con ese identificador"));
  return publicReview(review);
}

/** Limita el lanzamiento desatendido; una sesión del propietario puede continuarla en cualquier momento. */
export async function markMemoryReviewDispatch({ project = ".", id, now = () => new Date() } = {}) {
  const root = await resolveProject(project);
  return withLock(harnessPaths(root).locks, "memory-maintenance", async () => {
    const review = await pendingMemoryReview(root);
    if (!review || review.id !== id) throw new Error(t("MEMORY-REVIEW-NOT-PENDING: la revisión cambió antes del lanzamiento"));
    const at = now();
    const last = Date.parse(review.last_dispatched_at ?? "");
    if (Number.isFinite(last) && at.getTime() - last < 3_600_000) throw new Error(t("MEMORY-REVIEW-THROTTLED: la revisión ya se lanzó durante la última hora"));
    review.last_dispatched_at = at.toISOString();
    await writeJsonAtomic(reviewPath(root, id), review);
    return { id, last_dispatched_at: review.last_dispatched_at };
  });
}

export async function recoverMemory({ project = "." } = {}) {
  return recoverMemoryTransaction(await resolveProject(project));
}

/** Comprueba un lote como máximo una vez por hora; una señal nueva solicita revisión. */
export async function checkMemorySources({ project = ".", now = () => new Date() } = {}) {
  const root = await resolveProject(project);
  return withLock(harnessPaths(root).locks, "memory-maintenance", async () => {
    const state = await readOptional(statePath(root)) ?? {};
    const at = now();
    const last = Date.parse(state.checked_at ?? "");
    if (Number.isFinite(last) && at.getTime() - last < 3_600_000) return { status: "not_due", checked_at: state.checked_at };
    const scan = await scanChangedSources(root, await memoryEntries(root), { cursor: state.source_cursor ?? 0 });
    const observed = sourceObservations(state.source_observed, scan);
    await writeJsonAtomic(statePath(root), { ...state, checked_at: at.toISOString(), source_cursor: scan.next_cursor,
      source_observed: observed.observed, source_pending: Boolean(state.source_pending || observed.changed),
      source_changed_names: [...new Set([...(state.source_changed_names ?? []), ...observed.names])] });
    return { status: "checked", ...scan, review_due: Boolean(state.source_pending || observed.changed) };
  });
}

/**
 * La vuelta de la revisión sobre toda la memoria (MEM4, 1.4.0): cuántas entradas
 * ha recorrido el cursor desde que empezó la vuelta, cuántas pasadas faltan con
 * el tope de entradas por pasada y cuándo se completó la anterior.
 */
function roundCoverage(previous, candidates, at) {
  const total = candidates.entries_total;
  let examined = (previous?.examined ?? 0) + candidates.advanced;
  let completedAt = previous?.completed_at ?? null;
  let started = previous?.started_at ?? at.toISOString();
  if (total && examined >= total) { completedAt = at.toISOString(); examined -= total; started = at.toISOString(); }
  return { examined: Math.min(examined, total), total, started_at: started, last_completed_at: completedAt,
    passes_left: total ? Math.ceil((total - Math.min(examined, total)) / candidates.max_entries) : 0 };
}

/** Prepara una sola revisión y conserva los originales fuera de la memoria activa. */
export async function prepareMemoryReview({ project = ".", now = () => new Date() } = {}) {
  const root = await resolveProject(project);
  return withLock(harnessPaths(root).locks, "memory-maintenance", async () => {
    const pending = await pendingMemoryReview(root);
    if (pending) return pending;
    const started = Date.now();
    const entries = await memoryEntries(root);
    if (new Set(entries.map((entry) => entry.name)).size !== entries.length) {
      throw new Error(t("MEMORY-REVIEW-AMBIGUOUS: dos ficheros tienen el mismo nombre de memoria"));
    }
    const previous = await readOptional(statePath(root));
    const scan = await scanChangedSources(root, entries, { cursor: previous?.source_cursor ?? 0 });
    const observed = sourceObservations(previous?.source_observed, scan);
    // Una entrada con una fuente cambiada se vuelve a juzgar con sus vecinas hasta que una revisión termine.
    const sourcesChanged = [...new Set([...(previous?.source_changed_names ?? []), ...observed.names])];
    const candidates = await withMemoryNeighbors(root, (neighbors) => memoryReviewCandidates(entries, { neighbors, sourcesChanged, essential: essentialMemory,
      cursor: previous?.candidate_cursor ?? 0, since: previous?.candidates_since ?? null, judged: previous?.judged ?? {} }));
    const round = roundCoverage(previous?.round, candidates, now());
    const byName = new Map(entries.map((entry) => [entry.name, entry]));
    const originalsByName = new Map();
    const selectedPairs = [];
    const skippedReasons = {};
    let selectedBytes = 0; let skippedPairs = 0;
    for (const pair of candidates.pairs) {
      const additions = [];
      let skipReason = null;
      for (const name of pair.names) {
        if (originalsByName.has(name)) continue;
        const entry = byName.get(name);
        const path = join(memoryPaths(root).directory, entry.file);
        const info = await lstat(path);
        if (!info.isFile() || info.size > 24_000) { skipReason = info.isFile() ? "oversize" : "unsupported_file"; break; }
        const raw = await readFile(path);
        const text = raw.toString("utf8");
        if (!Buffer.from(text, "utf8").equals(raw)) { skipReason = "encoding"; break; }
        if (containsSensitiveMaterial(text) || entry.sources.some((source) => source.path.replaceAll("\\", "/").split("/").some((segment) => SENSITIVE_NAMES.test(segment)))) {
          skipReason = "sensitive"; break;
        }
        if (raw.length > 24_000 || sha256(raw) !== entry.sha256) {
          throw new Error(t`MEMORY-REVIEW-CHANGED: ${entry.file} cambió al preparar la revisión`);
        }
        additions.push({ ...parseMemoryEntry(text, entry.file), text, sha256: sha256(raw), bytes: raw.length });
      }
      const bytes = additions.reduce((sum, entry) => sum + (entry?.bytes ?? 0), 0);
      if (!skipReason && selectedBytes + bytes > 120_000) skipReason = "budget";
      if (skipReason) { skippedPairs += 1; skippedReasons[skipReason] = (skippedReasons[skipReason] ?? 0) + 1; continue; }
      for (const addition of additions) { originalsByName.set(addition.name, addition); selectedBytes += addition.bytes; }
      selectedPairs.push(pair);
    }
    const originals = [...originalsByName.values()];
    const id = randomUUID();
    const budgetBefore = indexBudget(entries);
    const rules = rulesToPlace(entries, budgetBefore, previous?.topics_judged);
    const completed = selectedPairs.length === 0 && rules.length === 0;
    const indexBefore = await measureMemoryIndex(root);
    const review = { id, status: completed ? "completed" : "awaiting_review", started_at: now().toISOString(),
      fingerprint: memoryReviewFingerprint(entries), entries_total: entries.length, candidates: selectedPairs, ...(rules.length ? { rules } : {}),
      coverage: { entries_examined: candidates.entries_examined, entries_changed: candidates.entries_changed, round,
        truncated: candidates.truncated || skippedPairs > 0, skipped_pairs: skippedPairs, skipped_reasons: skippedReasons,
        candidate_bytes: selectedBytes, sources: scan }, originals,
      index_before: indexBefore, index_budget_before: budgetBefore, index_after: completed ? indexBefore : null,
      usage: { processing_ms: Date.now() - started, elapsed_ms: Date.now() - started, tokens: null, cost: null },
      ...(completed ? { completed_at: now().toISOString(), fingerprint_after: memoryReviewFingerprint(entries), merges: [], doubts: [] } : {}) };
    if (completed) review.summary = reviewSummary(review);
    await writeJsonAtomic(reviewPath(root, id), review);
    await writeJsonAtomic(statePath(root), { ...(previous ?? {}), pending: completed ? null : id, source_cursor: scan.next_cursor,
      checked_at: review.started_at, source_observed: observed.observed, source_pending: completed ? false : Boolean(previous?.source_pending || observed.changed), source_changed_names: completed ? [] : sourcesChanged,
      candidate_cursor: candidates.next_cursor, candidates_since: new Date(started).toISOString(), round, history: [id, ...(previous?.history ?? [])].slice(0, 100),
      ...(completed ? { reviewed_at: review.completed_at, fingerprint: review.fingerprint, last_review: id } : {}) });
    return review;
  });
}

const pairKey = (names) => [...names].sort().join("\0");

function verifyOriginal(original) {
  if (!original || typeof original.file !== "string" || basename(original.file) !== original.file || /[\\/]/.test(original.file)
    || !/\.md$/i.test(original.file) || original.file.toLowerCase() === "memory.md" || typeof original.text !== "string"
    || sha256(original.text) !== original.sha256) throw new Error(t("MEMORY-REVIEW-ARCHIVE-CORRUPT: el original guardado no coincide con su huella"));
  const { text: _text, sha256: _hash, bytes: _bytes, ...parsed } = original;
  if (sha256(parseMemoryEntry(original.text, original.file)) !== sha256(parsed)) {
    throw new Error(t("MEMORY-REVIEW-ARCHIVE-CORRUPT: los metadatos guardados no corresponden al original"));
  }
}

function validateResponse(review, response) {
  if (!response || response.review_id !== review.id || !Array.isArray(response.reviews) || response.reviews.length !== review.candidates.length) {
    throw new Error(t("MEMORY-REVIEW-RESPONSE: hace falta el identificador de la revisión y un juicio para cada par de candidatos"));
  }
  const expected = new Set(review.candidates.map((pair) => pairKey(pair.names)));
  const seen = new Set();
  for (const judgment of response.reviews) {
    if (!judgment || !Array.isArray(judgment.names) || judgment.names.length !== 2 || judgment.names.some((name) => typeof name !== "string")
      || !["merge", "uncertain", "contradiction", "distinct"].includes(judgment.decision)
      || typeof judgment.reason !== "string" || !judgment.reason.trim() || judgment.reason.length > 2000
      || containsSensitiveMaterial(judgment.reason)) {
      throw new Error(t("MEMORY-REVIEW-RESPONSE: cada juicio necesita dos nombres, decisión y motivo"));
    }
    const key = pairKey(judgment.names);
    if (!expected.has(key) || seen.has(key)) throw new Error(t("MEMORY-REVIEW-RESPONSE: par desconocido o repetido"));
    seen.add(key);
  }
  return response.reviews;
}

/** El tema de cada regla propuesta, o `null` si vale para todo el proyecto: una respuesta por regla. */
function validateTopics(review, response) {
  const rules = review.rules ?? [];
  const topics = response.topics ?? [];
  if (!Array.isArray(topics) || topics.length !== rules.length || new Set(topics.map((item) => item?.name)).size !== rules.length
    || topics.some((item) => !rules.some((rule) => rule.name === item?.name) || (item.topic !== null && (typeof item.topic !== "string" || !TOPIC.test(item.topic))))) {
    throw new Error(t("MEMORY-REVIEW-RESPONSE: `topics` lleva una respuesta por cada regla de `rules`: su tema en minúsculas, o null si vale para todo el proyecto"));
  }
  return topics.filter((item) => item.topic !== null && !EVERYWHERE.includes(item.topic));
}

function mergedEntry(originals) {
  const [first] = originals;
  const description = [...new Set(originals.map((entry) => entry.description))].join("; ");
  if (description.length > 200) return null;
  const sources = new Map();
  for (const entry of originals) {
    // Dos normas de rutas distintas no son la misma: unidas, cada una mandaría donde no debe (NP1, 1.8.3).
    if (JSON.stringify(entry.applies_to ?? []) !== JSON.stringify(first.applies_to ?? [])) return null;
    if (entry.type !== first.type || !MEMORY_TYPES.includes(entry.type) || entry.stale || renderMemoryEntry(entry) !== entry.text
      || !/^[a-z0-9][a-z0-9-]{1,79}$/.test(entry.name)
      || entry.description.length > 200 || /[\r\n]/.test(entry.description)) return null;
    for (const source of entry.sources) {
      if (!source.sha256 || (sources.has(source.path) && sources.get(source.path) !== source.sha256)) return null;
      sources.set(source.path, source.sha256);
    }
  }
  // Sólo elimina párrafos idénticos entre entradas; los originales completos quedan en el archivo de la revisión.
  const owners = new Map();
  const body = originals.map((entry) => {
    const paragraphs = entry.body.split(/\n{2,}/).map((paragraph) => {
      const owner = owners.get(paragraph);
      if (owner && owner !== entry.name) return t`[Párrafo idéntico a ${owner}]`;
      owners.set(paragraph, entry.name);
      return paragraph;
    });
    return `### ${entry.name} — ${entry.description}\n\n${paragraphs.join("\n\n")}`;
  }).join("\n\n");
  return renderMemoryEntry({ ...first, description, sources: [...sources].map(([path, hash]) => ({ path, sha256: hash })), stale: null, body });
}

/** Recibe el juicio del agente; los conflictos y dudas se conservan sin fusionar. */
export async function finishMemoryReview({ project = ".", response, now = () => new Date() } = {}) {
  const processingStarted = Date.now();
  const root = await resolveProject(project);
  return withLock(harnessPaths(root).locks, "memory-maintenance", async () => {
    const review = await pendingMemoryReview(root);
    if (!review) throw new Error(t("MEMORY-REVIEW-NOT-PENDING: no hay revisión pendiente"));
    let judgments = validateResponse(review, response);
    const chosenTopics = validateTopics(review, response);
    await recoverMemoryTransaction(root);
    const receipt = review.transaction_id ? await readOptional(join(maintenanceDir(root), "transactions", review.transaction_id, "committed.json")) : null;
    if (receipt) judgments = review.judgments;
    for (const original of review.originals) verifyOriginal(original);
    for (const original of receipt ? [] : review.originals) {
      let current;
      try { current = await readFile(join(memoryPaths(root).directory, original.file), "utf8"); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
      if (current === undefined || sha256(current) !== original.sha256) {
        throw new Error(t`MEMORY-REVIEW-CHANGED: ${original.file} cambió durante la revisión; no se aplicó`);
      }
    }
    let merges = receipt ? review.planned_merges : [];
    let topics = receipt ? review.planned_topics ?? [] : [];
    let extraDoubts = receipt ? review.extra_doubts : [];
    let verification = receipt ? review.source_verification : null;
    if (!receipt) {
      const originals = new Map(review.originals.map((entry) => [entry.name, entry]));
      const used = new Set();
      const unsafe = new Set(judgments.filter((judgment) => judgment.decision !== "merge").flatMap((judgment) => judgment.names));
      const inputs = []; const outputs = [];
      const mergeNames = new Set(judgments.filter((item) => item.decision === "merge").flatMap((item) => item.names));
      verification = await scanChangedSources(root, review.originals.filter((entry) => mergeNames.has(entry.name)), { maxBytes: 120_000, maxSourceBytes: 24_000 });
      const verifiedSources = new Set(verification.observations.map((item) => JSON.stringify([item.name, item.path])));
      const changedNames = new Set(verification.changed.map((item) => item.name));
      for (const judgment of judgments.filter((item) => item.decision === "merge")) {
        const pair = judgment.names.map((name) => originals.get(name));
        const text = pair.every(Boolean) ? mergedEntry(pair) : null;
        const unchecked = pair.some((entry) => !entry || entry.sources.some((source) => source.sha256 && !verifiedSources.has(JSON.stringify([entry.name, source.path]))));
        if (!text || unchecked || judgment.names.some((name) => changedNames.has(name) || used.has(name) || unsafe.has(name))) {
          extraDoubts.push({ ...judgment, decision: "uncertain", reason: t`No se aplicó: hay solapamiento, fuentes sin verificar o metadatos incompatibles. ${judgment.reason}` });
          continue;
        }
        for (const entry of pair) { used.add(entry.name); inputs.push({ file: entry.file, sha256: entry.sha256 }); }
        outputs.push({ file: pair[0].file, text });
        merges.push({ names: judgment.names, file: pair[0].file, sha256: sha256(text), reason: judgment.reason });
      }
      for (const { name, topic } of chosenTopics) {
        const rule = review.rules.find((item) => item.name === name);
        if (used.has(name)) continue; // Se unió con otra en esta misma revisión: la siguiente pregunta por la que queda.
        const text = await readFile(join(memoryPaths(root).directory, rule.file), "utf8").catch((error) => { if (error.code === "ENOENT") return null; throw error; });
        if (text === null || sha256(text) !== rule.sha256) throw new Error(t`MEMORY-REVIEW-CHANGED: ${rule.file} cambió durante la revisión; no se aplicó`);
        const placed = renderMemoryEntry({ ...parseMemoryEntry(text, rule.file), topic });
        inputs.push({ file: rule.file, sha256: rule.sha256 });
        outputs.push({ file: rule.file, text: placed });
        topics.push({ name, topic, file: rule.file, sha256: sha256(placed), original: text });
      }
      if (inputs.length) {
        const transactionId = randomUUID();
        Object.assign(review, { status: "applying", transaction_id: transactionId, planned_merges: merges, planned_topics: topics, extra_doubts: extraDoubts, source_verification: verification, judgments });
        await writeJsonAtomic(reviewPath(root, review.id), review);
        await applyMemoryTransaction(root, { id: transactionId, inputs, outputs });
      }
    }
    const entries = await memoryEntries(root);
    const result = { ...review, status: "completed", completed_at: now().toISOString(), merges, ...(topics.length ? { topics } : {}),
      doubts: [...judgments.filter((judgment) => judgment.decision !== "merge" && judgment.decision !== "distinct"), ...extraDoubts],
      index_after: await measureMemoryIndex(root), index_budget_after: indexBudget(entries), fingerprint_after: memoryReviewFingerprint(entries), source_verification: verification, judgments,
      usage: { ...review.usage, processing_ms: (review.usage.processing_ms ?? 0) + Date.now() - processingStarted,
        elapsed_ms: Math.max(0, now().getTime() - Date.parse(review.started_at)) } };
    result.summary = reviewSummary(result);
    await writeJsonAtomic(reviewPath(root, review.id), result);
    const state = await readOptional(statePath(root));
    const merged = new Set(merges.flatMap((merge) => merge.names));
    const hashes = new Map(review.originals.map((original) => [original.name, original.sha256]));
    const judged = judgments.filter((judgment) => !judgment.names.some((name) => merged.has(name)))
      .map((judgment) => { const names = [...judgment.names].sort((a, b) => a.localeCompare(b)); return { names, sha256: names.map((name) => hashes.get(name)) }; });
    const { pair_cursor: _retired, ...kept } = state ?? {};
    await writeJsonAtomic(statePath(root), { ...kept, pending: null, source_pending: false, source_changed_names: [], reviewed_at: result.completed_at,
      fingerprint: memoryReviewFingerprint(entries), last_review: review.id, judged: rememberJudged(state?.judged, judged),
      topics_judged: { ...(state?.topics_judged ?? {}), ...Object.fromEntries((review.rules ?? []).filter((rule) => !merged.has(rule.name)).map((rule) => [rule.name, rule.sha256])) } });
    return publicReview(result);
  });
}

/** Descarta un juicio que dejó de corresponder a sus originales. */
export async function cancelMemoryReview({ project = ".", id, now = () => new Date() } = {}) {
  const root = await resolveProject(project);
  return withLock(harnessPaths(root).locks, "memory-maintenance", async () => {
    const review = await pendingMemoryReview(root);
    if (!review || review.id !== id) throw new Error(t("MEMORY-REVIEW-NOT-PENDING: el identificador no es el de la revisión pendiente"));
    await recoverMemoryTransaction(root);
    const receipt = review.transaction_id ? await readOptional(join(maintenanceDir(root), "transactions", review.transaction_id, "committed.json")) : null;
    if (receipt) throw new Error(t("MEMORY-REVIEW-COMMITTED: la fusión ya se aplicó; termina la revisión y restáurala si corresponde"));
    const cancelled = { ...review, status: "cancelled", cancelled_at: now().toISOString() };
    await writeJsonAtomic(reviewPath(root, id), cancelled);
    const state = await readOptional(statePath(root));
    await writeJsonAtomic(statePath(root), { ...state, pending: null, source_pending: true });
    return publicReview(cancelled);
  });
}

/** Devuelve los originales de una revisión sin sustituir cambios posteriores. */
export async function restoreMemoryReview({ project = ".", id, now = () => new Date() } = {}) {
  if (typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id)) throw new Error(t("MEMORY-REVIEW-ID: identificador de revisión inválido"));
  const root = await resolveProject(project);
  return withLock(harnessPaths(root).locks, "memory-maintenance", async () => {
    const review = await readOptional(reviewPath(root, id));
    if (!review || !["completed", "restored"].includes(review.status)) throw new Error(t("MEMORY-REVIEW-NOT-FOUND: no hay revisión terminada con ese identificador"));
    if (review.status === "restored") return publicReview(review);
    if (!review.merges?.length && !review.topics?.length) throw new Error(t("MEMORY-REVIEW-NO-MERGES: la revisión no cambió ninguna memoria"));
    for (const original of review.originals) verifyOriginal(original);
    if (await pendingMemoryReview(root)) throw new Error(t("MEMORY-REVIEW-PENDING: termina la revisión pendiente antes de restaurar"));
    await recoverMemoryTransaction(root);
    const receipt = review.restore_transaction_id ? await readOptional(join(maintenanceDir(root), "transactions", review.restore_transaction_id, "committed.json")) : null;
    if (!receipt) {
      const originals = new Map(review.originals.map((entry) => [entry.name, entry]));
      const inputs = []; const outputs = [];
      for (const merge of review.merges) {
        for (const name of merge.names) {
          const original = originals.get(name);
          if (!original) throw new Error(t("MEMORY-REVIEW-MISSING: falta un original de la revisión"));
          inputs.push({ file: original.file, sha256: original.file === merge.file ? merge.sha256 : null });
          outputs.push({ file: original.file, text: original.text });
        }
      }
      for (const placed of review.topics ?? []) {
        inputs.push({ file: placed.file, sha256: placed.sha256 });
        outputs.push({ file: placed.file, text: placed.original });
      }
      const transactionId = `restore-${randomUUID()}`;
      review.restore_transaction_id = transactionId;
      await writeJsonAtomic(reviewPath(root, id), review);
      await applyMemoryTransaction(root, { id: transactionId, inputs, outputs });
    }
    const entries = await memoryEntries(root);
    const result = { ...review, status: "restored", restored_at: now().toISOString(), index_restored: await measureMemoryIndex(root), index_budget_restored: indexBudget(entries) };
    await writeJsonAtomic(reviewPath(root, id), result);
    const state = await readOptional(statePath(root));
    await writeJsonAtomic(statePath(root), { ...state, fingerprint: memoryReviewFingerprint(entries) });
    return publicReview(result);
  });
}
