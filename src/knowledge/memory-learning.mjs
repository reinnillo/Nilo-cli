import { randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { readJson, sha256, writeJsonAtomic } from "#core/json";
import { withLock } from "#core/lock";
import { harnessPaths, resolveProject } from "#core/paths";
import { t } from "#core/texts";
import { memoryEntries, memoryPaths, parseMemoryEntry, renderMemoryEntry } from "#knowledge/memory";
import { changedEntry, examWorks, examine, proposeChanges, rejection, reserved } from "#knowledge/memory-exam";
import { pendingMemoryReview } from "#knowledge/memory-maintenance-status";
import { buildIndex, prepareJournal } from "#knowledge/memory-signals";
import { applyMemoryTransaction } from "#knowledge/memory-transaction";
import { lastMiss, openedByMonth, useJournals } from "#knowledge/memory-use";

/**
 * La memoria aprende de sus fallos (ME6, 1.8.2). Un fallo es una nota que el agente tuvo que abrir sin que Nilo se la hubiera
 * puesto delante. Una pasada propone cambios pequeños en cómo llega esa nota (otra señal, otra página o que su página vaya
 * siempre), los examina con las sesiones guardadas y sólo deja los que aciertan más, también en las reservadas, sin perder
 * ninguna. Nunca cambia lo que dice una nota, ni el código de Nilo, ni cómo se examina.
 *
 * No llama a ningún modelo. Corre aparte al abrir una sesión, sólo si hay fallos nuevos y como mucho una vez cada
 * `EVERY_MS`. Mejora la memoria, no su propia manera de mejorar.
 */
const EVERY_MS = 12 * 3_600_000;
/** Con menos sesiones en cada mitad no hay nada que demostrar. */
const MIN_SESSIONS = 2;
const MAX_PROPOSALS = 60;
const MAX_ADOPTED = 5;
const BUDGET_MS = 60_000;
const CHANGES_KEPT = 50;
const PASS_ID = /^learn-[a-f0-9-]{36}$/;

const directory = (root) => join(harnessPaths(root).runtime, "memory-learning");
const statePath = (root) => join(directory(root), "state.json");
const passPath = (root, id) => join(directory(root), `${id}.json`);
const optional = (path) => readJson(path).catch((error) => { if (error.code === "ENOENT") return null; throw error; });
const readState = async (root) => ({ enabled: true, changes: [], rejected: {}, ...(await optional(statePath(root)) ?? {}) });
const keyOf = ({ kind, note, value }) => `${note}\n${kind}\n${value}`;
const share = ({ hits, misses }) => ({ right: hits.size, of: hits.size + misses.size });

/** ¿Toca aprender? Con la mejora encendida, un fallo posterior a la última pasada y pasado su plazo. */
export async function learningDue(root, { now = Date.now() } = {}) {
  const missed = lastMiss(root);
  if (missed === null) return false;
  const state = await readState(root);
  return state.enabled && (state.at === undefined || (missed > state.at && now - state.at >= EVERY_MS));
}

/** Al abrir una sesión: si toca aprender, la pasada arranca aparte con `detach` y la sesión no la espera. */
export async function startLearning(root, { env, detach, now = Date.now() }) {
  if (!(await learningDue(root, { now }))) return false;
  await mkdir(directory(root), { recursive: true });
  await detach(["memory:learn:run", "--scheduled", "--project", root], join(directory(root), "run.log"), env);
  return true;
}

/** Las dos mitades del examen, para contar lo que pasó con cada una. */
function byHalf(result) {
  const only = (half) => { const own = (id) => reserved(id.split("#")[0]) === half; return share({ hits: new Set([...result.hits].filter(own)), misses: new Map([...result.misses].filter(([id]) => own(id))) }); };
  return { practice: only(false), reserved: only(true) };
}

/** `nilo memory:learn:run`: una pasada. `exam` es el que repite las sesiones; una prueba puede dar uno estropeado. */
export async function learnMemory({ project = ".", scheduled = false, now = Date.now(), exam = examine } = {}) {
  const root = await resolveProject(project);
  return withLock(harnessPaths(root).locks, "memory-learning", async () => {
    const state = await readState(root);
    if (!state.enabled) return { status: "off", hint: t("la mejora de la memoria está apagada: nilo memory:learn:on la enciende") };
    if (scheduled && !(await learningDue(root, { now }))) return { status: "not_due" };
    if (await pendingMemoryReview(root)) return { status: "busy", hint: t("hay una revisión de la memoria a medias: la mejora espera a que termine") };
    const finish = async (result, more = {}) => { await writeJsonAtomic(statePath(root), { ...state, at: now, last: { at: new Date(now).toISOString(), status: result.status, proposed: result.proposed ?? 0, adopted: result.adopted?.length ?? 0 }, ...more }); return result; };

    const journals = useJournals(root).map(prepareJournal);
    const practice = journals.filter(({ key }) => !reserved(key));
    if (practice.length < MIN_SESSIONS || journals.length - practice.length < MIN_SESSIONS) return finish({ status: "too_few", sessions: journals.length });
    const listed = await memoryEntries(root);
    const seen = new Map(); const cache = new Map();
    const measure = (entries) => { const index = buildIndex(entries, journals, { seen }); return { entries, index, result: exam(index, journals, { cache }) }; };
    let best = measure(listed);
    if (!Object.keys(best.index.pages).length) return finish({ status: "no_manual" });
    if (!examWorks(best.index, exam)) return finish({ status: "exam_broken", hint: t("el examen no distingue un acierto de un fallo conocido: no se cambió nada. Repítelo con nilo memory:learn:run y, si sigue, envía nilo harness:feedback") });

    const start = best;
    const deadline = performance.now() + BUDGET_MS;
    const rejected = { ...state.rejected };
    const adopted = []; const tried = new Set();
    let proposed = 0;
    // Tras cada mejora los fallos que quedan son otros, y se propone de nuevo desde ellos.
    for (let again = true; again && adopted.length < MAX_ADOPTED;) {
      again = false;
      const misses = new Map([...best.result.misses].filter(([, miss]) => !reserved(miss.journal.key)));
      const failures = (note) => [...misses.values()].filter((miss) => miss.name === note).length;
      for (const change of proposeChanges(best.entries, best.index, misses, practice)) {
        const key = keyOf(change);
        // Lo que ya se rechazó sólo vuelve si esa nota falló más veces; lo que se deshizo, nunca.
        if (tried.has(key) || rejected[key]?.undone || (rejected[key] && rejected[key].failures >= failures(change.note))) continue;
        if (proposed >= MAX_PROPOSALS || performance.now() > deadline) break;
        tried.add(key); proposed += 1;
        const next = measure(best.entries.map((entry) => { if (entry.name !== change.note) return entry; const changed = changedEntry(entry, change); return change.kind === "page" ? { ...changed, topic: change.value } : changed; }));
        const why = rejection(best.result, next.result);
        if (why) { rejected[key] = { why, failures: failures(change.note) }; continue; }
        delete rejected[key];
        adopted.push({ ...change, before: byHalf(best.result), after: byHalf(next.result) });
        best = next; again = true;
        break;
      }
    }
    const applied = await applyChanges(root, adopted, listed, now);
    const result = { status: applied ? "improved" : "nothing_better", proposed, sessions: journals.length, before: byHalf(start.result), after: byHalf(applied ? best.result : start.result),
      ...(applied ? { id: applied.id, adopted: applied.changes, undo: `nilo memory:learn:undo --id ${applied.id}` } : {}) };
    return finish(result, { rejected, changes: applied ? [...applied.changes.map((change) => ({ id: applied.id, at: applied.at, ...change })), ...state.changes].slice(0, CHANGES_KEPT) : state.changes });
  }, { timeoutMs: 1_000 });
}

/** Escribe los cambios que se quedan. Si una nota cambió mientras se examinaba, no se aplica ninguno: se examinó otra memoria. */
async function applyChanges(root, changes, listed, now) {
  if (!changes.length) return null;
  const inputs = []; const outputs = []; const notes = [];
  for (const name of new Set(changes.map((change) => change.note))) {
    const entry = listed.find((other) => other.name === name);
    const original = await readFile(join(memoryPaths(root).directory, entry.file), "utf8").catch((error) => { if (error.code === "ENOENT") return null; throw error; });
    if (original === null || sha256(original) !== entry.sha256) return null;
    const parsed = parseMemoryEntry(original, entry.file);
    const text = renderMemoryEntry(changes.filter((change) => change.note === name).reduce(changedEntry, { ...parsed, type: parsed.type ?? "project" }));
    inputs.push({ file: entry.file, sha256: sha256(original) }); outputs.push({ file: entry.file, text }); notes.push({ file: entry.file, name, original, sha256: sha256(text) });
  }
  const pass = { id: `learn-${randomUUID()}`, at: new Date(now).toISOString(), changes, notes, status: "applied" };
  await writeJsonAtomic(passPath(root, pass.id), pass);
  await applyMemoryTransaction(root, { id: randomUUID(), inputs, outputs });
  return pass;
}

/** Una nota sin los cambios de una pasada, si cambió después: se quita lo aprendido y se deja lo demás. */
function withoutChanges(entry, changes) {
  return changes.reduce((current, { kind, value, from }) => {
    if (kind === "signal") { const learned = (current.learned ?? []).filter((signal) => signal !== value); return { ...current, learned }; }
    if (kind === "always") { const { always: _always, ...rest } = current; return rest; }
    return current.page === value ? { ...current, page: from } : current;
  }, entry);
}

/** `nilo memory:learn:undo --id ID`: las notas vuelven a como estaban, y esos cambios no se vuelven a proponer. */
export async function undoLearning({ project = ".", id, now = Date.now() } = {}) {
  if (typeof id !== "string" || !PASS_ID.test(id)) throw new Error(t("MEMORY-LEARN-ID: --id es el de una mejora; nilo memory:learn las enseña"));
  const root = await resolveProject(project);
  return withLock(harnessPaths(root).locks, "memory-learning", async () => {
    const pass = await optional(passPath(root, id));
    if (!pass) throw new Error(t`MEMORY-LEARN-NOT-FOUND: no hay mejora ${id}`);
    if (pass.status === "undone") return { status: "undone", id, restored: pass.restored };
    const inputs = []; const outputs = [];
    for (const note of pass.notes) {
      const current = await readFile(join(memoryPaths(root).directory, note.file), "utf8").catch((error) => { if (error.code === "ENOENT") return null; throw error; });
      if (current === null) continue;
      const text = sha256(current) === note.sha256 ? note.original : renderMemoryEntry(withoutChanges(parseMemoryEntry(current, note.file), pass.changes.filter((change) => change.note === note.name)));
      if (text !== current) { inputs.push({ file: note.file, sha256: sha256(current) }); outputs.push({ file: note.file, text }); }
    }
    if (inputs.length) await applyMemoryTransaction(root, { id: randomUUID(), inputs, outputs });
    const restored = pass.notes.filter((note) => inputs.some((input) => input.file === note.file)).map((note) => note.name);
    await writeJsonAtomic(passPath(root, id), { ...pass, status: "undone", undone_at: new Date(now).toISOString(), restored });
    const state = await readState(root);
    await writeJsonAtomic(statePath(root), { ...state, changes: state.changes.map((change) => (change.id === id ? { ...change, undone: true } : change)),
      rejected: { ...state.rejected, ...Object.fromEntries(pass.changes.map((change) => [keyOf(change), { undone: true }])) } });
    return { status: "undone", id, restored };
  });
}

/** `nilo memory:learn:on|off`: enciende o apaga la mejora en este equipo. Lo aprendido se queda. */
export async function setLearning({ project = ".", enabled } = {}) {
  const root = await resolveProject(project);
  return withLock(harnessPaths(root).locks, "memory-learning", async () => {
    await writeJsonAtomic(statePath(root), { ...(await readState(root)), enabled });
    return { status: enabled ? "on" : "off" };
  });
}

/** `nilo memory:learn`: si acierta más que antes y qué cambió, sin escribir nada. */
export async function learningStatus(root, { now = Date.now() } = {}) {
  const state = await readState(root);
  const months = openedByMonth(root);
  const date = new Date(now);
  const month = (back) => new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - back, 1)).toISOString().slice(0, 7);
  const named = (key) => ({ month: key, opened: 0, given: 0, empty: 0, ...months[key] });
  return { enabled: state.enabled, this_month: named(month(0)), last_month: named(month(1)), ...(state.last ? { last: state.last } : {}),
    changes: state.changes.slice(0, 20).map(({ id, at, kind, note, value, before, after, undone }) => ({ id, at, kind, note, value, before, after, ...(undone ? { undone } : {}) })) };
}
