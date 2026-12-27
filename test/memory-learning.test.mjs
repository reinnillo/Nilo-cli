import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { sessionHook } from "#agents/agents";
import { touchHook } from "#agents/memory-touch";
import { parseMemoryEntry, renderMemoryEntry, syncMemoryIndex } from "#knowledge/memory";
import { cardDigest } from "#knowledge/memory-cards";
import { examWorks, examine, rejection, reserved } from "#knowledge/memory-exam";
import { learnMemory, learningDue, learningStatus, setLearning, undoLearning } from "#knowledge/memory-learning";
import { buildIndex, prepareJournal } from "#knowledge/memory-signals";
import { recordEmptySearch, recordOpened, recordUse } from "#knowledge/memory-use";
import { projectView } from "#view/project-view";
import { pageView } from "./support/view-page.mjs";

/** ME6 (1.8.2): la memoria aprende de las notas que hubo que abrir, y sólo se queda lo que acierta más en sesiones reservadas. */
process.env.NILO_HOME = join(tmpdir(), `nilo-home-learning-${process.pid}`);

const NOW = Date.parse("2026-12-20T10:00:00Z");
const HOUR = 3_600_000;
const note = (name, page, over = {}) => { const entry = { name, page, class: "fact", description: `De qué trata ${name}`, type: "project", sources: [], stale: null, body: `Texto de ${name}.`, card: `Qué hacer con ${name}.`, ...over }; return { ...entry, card_check: cardDigest(entry) }; };
const NOTES = [note("cobro-en-centavos", "facturas", { signals: ["stripe listen"] }), note("panel-puerto", "panel", { signals: ["apps/panel/"] }), note("copia-diaria", "copias")];

/** Nombres de sesión de cada mitad del examen, para que las pruebas digan en cuál están. */
const named = (half, count, from = 0) => { const keys = []; for (let index = 0; keys.length < from + count; index += 1) if (reserved(`s-${index}`) === half) keys.push(`s-${index}`); return keys.slice(from); };
const practice = (count, from) => named(false, count, from);
const kept = (count, from) => named(true, count, from);

async function fixture(t, notes = NOTES) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-learning-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "proyecto");
  await mkdir(created, { recursive: true });
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Aprende", scm: "none" }));
  const root = await resolveProject(created);
  await mkdir(join(root, ".Nilo", "memory"), { recursive: true });
  for (const entry of notes) await writeFile(join(root, ".Nilo", "memory", `${entry.name}.md`), renderMemoryEntry(entry), "utf8");
  await syncMemoryIndex({ project: root });
  return root;
}
/** Una sesión guardada: lo que hizo y la nota que tuvo que abrir después. */
function session(root, key, acts, opened) {
  recordUse(root, key, acts.map((x) => ({ t: "a", x })));
  if (opened) recordOpened(root, key, [opened], { paged: [], shown: [] }, NOW - HOUR);
}
const missing = (root, keys, command, opened) => keys.forEach((key, index) => session(root, key, [`ls carpeta-${index}`, command, "git status"], opened));
const memoryFiles = async (root) => { const directory = join(root, ".Nilo", "memory"); return Object.fromEntries(await Promise.all((await readdir(directory)).filter((name) => name.endsWith(".md")).sort().map(async (name) => [name, await readFile(join(directory, name), "utf8")]))); };
const entryOf = async (root, name) => parseMemoryEntry(await readFile(join(root, ".Nilo", "memory", `${name}.md`), "utf8"), `${name}.md`);

test("ME6: con fallos repetidos el acierto reservado sube, la nota no cambia lo que dice y su página llega con la orden", async (t) => {
  const root = await fixture(t);
  const before = await memoryFiles(root);
  missing(root, [...practice(3), ...kept(3)], "node herramientas/respaldo.mjs --todo", "copia-diaria");
  const result = await learnMemory({ project: root, now: NOW });
  assert.equal(result.status, "improved", JSON.stringify(result));
  assert.deepEqual([result.before.reserved, result.after.reserved], [{ right: 0, of: 3 }, { right: 3, of: 3 }]);
  const learned = await entryOf(root, "copia-diaria");
  assert.ok(learned.learned.length >= 1 && learned.learned.every((signal) => "node herramientas/respaldo.mjs --todo".includes(signal)), JSON.stringify(learned.learned));
  const original = parseMemoryEntry(before["copia-diaria.md"], "copia-diaria.md");
  for (const field of ["name", "description", "body", "card", "card_check", "type"]) assert.equal(learned[field], original[field], field);
  assert.equal(cardDigest(learned), learned.card_check, "su ficha sigue valiendo");
  const after = await memoryFiles(root);
  for (const name of Object.keys(before).filter((file) => !["copia-diaria.md", "MEMORY.md"].includes(file))) assert.equal(after[name], before[name], name);
  const hook = await touchHook({ root, env: {}, input: { hook_event_name: "PreToolUse", session_id: "nueva", tool_name: "Bash", tool_input: { command: "node herramientas/respaldo.mjs --todo" } } });
  assert.match(hook.hookSpecificOutput.additionalContext, /^## copias \(memoria/m);

  // Varias pasadas: el acierto reservado no baja nunca.
  let last = result.after.reserved.right;
  for (let round = 1; round <= 2; round += 1) {
    const command = `python informes/cierre-${"ab"[round - 1]}.py`;
    missing(root, [...practice(2, 3 * round), ...kept(2, 3 * round)], command, "panel-puerto");
    const next = await learnMemory({ project: root, now: NOW + round * 13 * HOUR });
    assert.ok(next.after.reserved.right >= last && next.after.reserved.right >= next.before.reserved.right, JSON.stringify(next));
    last = next.after.reserved.right;
  }
  assert.equal(last, 7);
});

test("ME6: lo que sólo acierta en las sesiones que se miraron no se queda, y no se repite sin fallos nuevos", async (t) => {
  const root = await fixture(t);
  missing(root, practice(3), "node herramientas/respaldo.mjs --todo", "copia-diaria");
  kept(3).forEach((key) => session(root, key, ["make otra-cosa"], "copia-diaria"));
  const before = await memoryFiles(root);
  const first = await learnMemory({ project: root, now: NOW });
  assert.equal(first.status, "nothing_better");
  assert.ok(first.proposed > 0);
  assert.deepEqual(await memoryFiles(root), before);
  assert.equal((await learnMemory({ project: root, now: NOW + HOUR })).proposed, 0, "lo rechazado queda apuntado");
  missing(root, practice(1, 3), "node herramientas/respaldo.mjs --todo", "copia-diaria");
  assert.ok((await learnMemory({ project: root, now: NOW + HOUR })).proposed > 0, "con más fallos se vuelve a mirar");
});

test("ME6: un cambio que gana un caso y pierde otro, que no lo demuestra o que entrega de más, no se queda", () => {
  const [a, b] = practice(2); const [c, d] = kept(2);
  const result = (keys, chars = 0) => ({ hits: new Set(keys.map((key) => `${key}#1#nota`)), chars });
  assert.equal(rejection(result([a]), result([a, b, c])), null);
  assert.equal(rejection(result([a, d]), result([a, b, c])), "loses");
  assert.equal(rejection(result([a]), result([b, c, d])), "loses", "aunque acierte más en total");
  assert.equal(rejection(result([a]), result([a, b])), "unproven");
  assert.equal(rejection(result([a]), result([a, c])), "unproven");
  assert.equal(rejection(result([a]), result([a])), "unproven");
  assert.equal(rejection(result([a]), result([a, b, c], 1_000_000)), "wasteful");
});

test("ME6: el examen dice lo que se habría entregado, y uno estropeado se nota y detiene la mejora", async (t) => {
  const index = buildIndex(NOTES.map((entry) => ({ ...entry, topic: entry.page, card_state: "valid" })), []);
  const journal = (key, events) => prepareJournal({ key, events });
  const seen = examine(index, [journal("s~a", [{ t: "a", x: "Stripe Listen" }, { t: "o", n: ["cobro-en-centavos"], h: [] }, { t: "c" }, { t: "o", n: ["cobro-en-centavos"], h: [] }]),
    journal("s~b", [{ t: "o", n: ["panel-puerto", "copia-diaria"], h: ["copia-diaria"], r: ["copia-diaria"] }, { t: "a", x: "ls apps/panel/" }])]);
  assert.equal(seen.hits.size, 1, "antes de compactar la tenía");
  assert.deepEqual([...seen.misses.values()].map(({ name }) => name), ["cobro-en-centavos", "panel-puerto"], "ni una señal posterior ni la que ya estaba en la vista cuentan");
  assert.equal(examWorks(index), true);
  const everything = (given, journals) => { const { hits, misses, chars } = examine(given, journals); return { hits: new Set([...hits, ...misses.keys()]), misses: new Map(), chars }; };
  const nothing = (given, journals) => { const { hits, misses, chars } = examine(given, journals); return { hits: new Set(), misses: new Map([...misses, ...[...hits].map((id) => [id, {}])]), chars }; };
  assert.equal(examWorks(index, everything), false);
  assert.equal(examWorks(index, nothing), false);
  const root = await fixture(t);
  missing(root, [...practice(3), ...kept(3)], "node herramientas/respaldo.mjs --todo", "copia-diaria");
  const before = await memoryFiles(root);
  const broken = await learnMemory({ project: root, now: NOW, exam: everything });
  assert.equal(broken.status, "exam_broken");
  assert.match(broken.hint, /examen/);
  assert.deepEqual(await memoryFiles(root), before);
});

test("ME6: deshacer devuelve la memoria exacta y no lo vuelve a proponer; lo que alguien escribió después se respeta", async (t) => {
  const root = await fixture(t);
  const before = await memoryFiles(root);
  missing(root, [...practice(3), ...kept(3)], "node herramientas/respaldo.mjs --todo", "copia-diaria");
  const first = await learnMemory({ project: root, now: NOW });
  assert.deepEqual((await undoLearning({ project: root, id: first.id })).restored, ["copia-diaria"]);
  assert.deepEqual(await memoryFiles(root), before);
  const undone = new Set(first.adopted.map((change) => change.value));
  const again = await learnMemory({ project: root, now: NOW + HOUR });
  assert.ok(!(again.adopted ?? []).some((change) => undone.has(change.value)));
  if (again.id) await undoLearning({ project: root, id: again.id });
  assert.ok((await learningStatus(root, { now: NOW })).changes.every((change) => change.undone));
  await assert.rejects(undoLearning({ project: root, id: "../x" }), /MEMORY-LEARN-ID/);

  const other = await fixture(t);
  missing(other, [...practice(3), ...kept(3)], "node herramientas/respaldo.mjs --todo", "copia-diaria");
  const pass = await learnMemory({ project: other, now: NOW });
  const path = join(other, ".Nilo", "memory", "copia-diaria.md");
  await writeFile(path, (await readFile(path, "utf8")).replace("Texto de copia-diaria.", "Texto nuevo."), "utf8");
  await undoLearning({ project: other, id: pass.id });
  const entry = await entryOf(other, "copia-diaria");
  assert.match(entry.body, /Texto nuevo\./);
  assert.equal(entry.learned, undefined);
});

test("ME6: sin fallos nuevos no corre, espera su plazo, se apaga, y al abrir una sesión arranca aparte", async (t) => {
  const root = await fixture(t);
  assert.equal(await learningDue(root, { now: Date.now() }), false, "nadie tuvo que buscar nada");
  const launched = [];
  const open = (id, env = {}) => sessionHook({ project: root, host: "claude", env, checkUpdates: async () => {}, detach: async (args) => { launched.push(args); }, input: { hook_event_name: "SessionStart", session_id: id, source: "startup" } });
  await open("primera");
  assert.deepEqual(launched, []);
  missing(root, [...practice(3), ...kept(3)], "node herramientas/respaldo.mjs --todo", "copia-diaria");
  await open("segunda");
  assert.deepEqual(launched, [["memory:learn:run", "--scheduled", "--project", root]]);
  const at = Date.now();
  assert.equal((await learnMemory({ project: root, scheduled: true, now: at })).status, "improved");
  assert.equal((await learnMemory({ project: root, scheduled: true, now: at + 100 * HOUR })).status, "not_due", "sin un fallo posterior no se mira nada");
  await new Promise((resolve) => { setTimeout(resolve, 20); });
  missing(root, practice(1, 4), "node herramientas/otra.mjs", "panel-puerto");
  assert.equal(await learningDue(root, { now: at + HOUR }), false, "hay un fallo, pero no pasó su plazo");
  assert.equal(await learningDue(root, { now: at + 13 * HOUR }), true);
  await setLearning({ project: root, enabled: false });
  assert.equal(await learningDue(root, { now: at + 13 * HOUR }), false);
  assert.equal((await learnMemory({ project: root, now: at })).status, "off");
  await setLearning({ project: root, enabled: true });
  assert.equal(await learningDue(root, { now: at + 13 * HOUR }), true);
});

test("ME6: una página que hace falta en casi todas las sesiones pasa a llegar siempre; un secreto nunca es una señal", async (t) => {
  const root = await fixture(t);
  const secret = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
  [...practice(4), ...kept(4)].forEach((key, index) => session(root, key, [`orden-${"abcdefgh"[index]}${index} --token ${secret}`], "copia-diaria"));
  const result = await learnMemory({ project: root, now: NOW });
  assert.equal(result.status, "improved", JSON.stringify(result));
  assert.deepEqual(result.adopted.map(({ kind, note: name, value }) => [kind, name, value]), [["always", "copia-diaria", "copias"]]);
  assert.equal((await entryOf(root, "copia-diaria")).always, true);
  assert.ok(!Object.values(await memoryFiles(root)).join("\n").includes(secret));
});

test("ME6: nilo memory:learn dice el acierto de este mes y del anterior, con las búsquedas vacías y cada cambio", async (t) => {
  const root = await fixture(t);
  recordOpened(root, "x", ["copia-diaria", "panel-puerto"], { paged: ["panel-puerto"], shown: [] }, Date.parse("2026-11-30T23:00:00Z"));
  missing(root, [...practice(3), ...kept(3)], "node herramientas/respaldo.mjs --todo", "copia-diaria");
  recordEmptySearch(root, NOW);
  await learnMemory({ project: root, now: NOW });
  const status = await learningStatus(root, { now: NOW });
  assert.deepEqual(status.last_month, { month: "2026-11", opened: 2, given: 1, empty: 0 });
  assert.deepEqual(status.this_month, { month: "2026-12", opened: 6, given: 0, empty: 1 });
  assert.deepEqual([status.changes[0].kind, status.changes[0].note], ["signal", "copia-diaria"]);
  // Y la página lo enseña, con el texto de cada señal escapado.
  const model = await projectView(root, { now: new Date(NOW) });
  model.memory.learning.changes[0].value = "<b>orden</b>";
  const page = await pageView("decisions.js", "DecisionsView");
  const html = page(model, { route: { params: new URLSearchParams() }, source: { live: false } });
  assert.match(html, /Este mes: <b>0 de 6<\/b>/);
  assert.match(html, /El mes anterior: <b>1 de 2<\/b>/);
  assert.match(html, /<b>copia-diaria<\/b>: también la llama «&lt;b&gt;orden/);
});
