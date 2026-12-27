import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { parseMemoryEntry, readMemory, renderMemoryEntry, adoptProviderNote, closeStatusMemory, memoryContext, memoryCuration, memoryEntries, removeMemory, writeMemory } from "#knowledge/memory";
import { PAGE_CHARS, manualStatus, memoryPage } from "#knowledge/memory-pages";
import { cardDigest } from "#knowledge/memory-cards";
import { askModel, memoryCards, undoMemoryCards, writeMemoryCards, writerAndChecker } from "#agents/memory-writer";
import { fakeClis } from "./support/fake-cli.mjs";

process.env.NILO_HOME = join(tmpdir(), `nilo-home-fichas-${process.pid}`);
const memoryDir = (root) => join(root, ".Nilo", "memory");
const noteOf = (root, name) => readFile(join(memoryDir(root), `${name}.md`), "utf8");

async function fixture(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-fichas-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "proyecto");
  await mkdir(created, { recursive: true });
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Fichas", scm: "none" }));
  const root = await resolveProject(created);
  await mkdir(memoryDir(root), { recursive: true });
  return root;
}
const plainNote = (index, over = {}) => ({ name: `nota-${String(index).padStart(3, "0")}`, description: `Asunto ${index} del proyecto`, type: ["project", "reference", "feedback"][index % 3], sources: [], stale: null, body: `Detalle ${index}, con sus pasos.`, ...over });
const seed = (root, entries) => Promise.all(entries.map((entry) => writeFile(join(memoryDir(root), `${entry.name}.md`), renderMemoryEntry(entry), "utf8")));

/** Un modelo de mentira: escribe, reparte y compara. `card(n)` y `judge(ficha, vez)` cambian lo que dice. */
function model({ card = (description) => `Haz lo de «${description}».`, judge = () => ({ faithful: true, enough: "yes" }), page = (index) => `pagina-${index % 5}` } = {}) {
  const asked = [];
  const ask = async ({ provider, model: name, prompt }) => {
    const kind = prompt.startsWith("Reparte") ? "pages" : prompt.startsWith("Escribe la ficha") ? "write" : "check";
    asked.push({ kind, provider, model: name, prompt });
    if (kind === "pages") return { status: "COMPLETED", text: JSON.stringify(Object.fromEntries([...prompt.matchAll(/^(\d+)\. (\S+) — /gm)].map(([, index, note]) => [index, page(Number(/\d+$/.exec(note)?.[0] ?? 0))]))) };
    const parts = prompt.split(/^### /m).slice(1).map((part) => { const [index, description] = part.split("\n"); return { index, description, text: part }; });
    const answer = Object.fromEntries(parts.map(({ index, description, text }) => [index, kind === "write"
      ? { card: card(description, text), signals: [`scripts/${description.split(" ")[1]}/`, "x"], class: "procedure" } : judge(/FICHA: (.*)/.exec(text)[1], description)]));
    return { status: "COMPLETED", text: `Aquí va:\n${JSON.stringify(answer)}`, cost_usd: 0.01 };
  };
  return { ask, asked, observe: async () => ({ installed: true, logged_in: true }) };
}

test("ME7: cada nota gana ficha, página y clase, y su texto queda idéntico; se puede deshacer", async (t) => {
  const root = await fixture(t);
  await seed(root, Array.from({ length: 23 }, (_, index) => plainNote(index)));
  const before = Object.fromEntries((await readMemory(root)).map((entry) => [entry.name, entry]));
  const original = await noteOf(root, "nota-004");
  const view = await memoryContext(root);
  assert.match((await memoryCards({ project: root })).hint, /23 notas .*memory:cards:write/);

  const fake = model();
  const done = await writeMemoryCards({ project: root, ...fake });
  assert.equal(done.status, "completed");
  assert.equal(done.written, 23);
  assert.deepEqual(done.manual.cards, { valid: 23, pending: 0, missing: 0 });
  for (const entry of await readMemory(root)) {
    assert.deepEqual([entry.description, entry.body, entry.type], [before[entry.name].description, before[entry.name].body, before[entry.name].type]);
    assert.ok(entry.card.length <= 350 && entry.page && entry.class === "procedure");
    assert.deepEqual(entry.signals, [`scripts/${Number(entry.name.slice(5))}/`], "una señal de una letra no sirve");
  }
  // Quien escribe la ficha no es quien la da por buena.
  const [writer, checker] = ["write", "check"].map((kind) => fake.asked.find((call) => call.kind === kind));
  assert.notDeepEqual([writer.provider, writer.model], [checker.provider, checker.model]);
  const page = await memoryPage({ project: root, name: "pagina-4" });
  assert.match(page.text, /- nota-004 — Haz lo de «Asunto 4 del proyecto»\./);
  // Una regla con página sigue siendo de todas las sesiones.
  const core = (text) => text.split("## Núcleo")[1].split("## Temas")[0];
  assert.equal(core(await memoryContext(root)), core(view));

  const calls = fake.asked.length;
  assert.equal((await writeMemoryCards({ project: root, ...fake })).status, "nothing_to_do");
  assert.equal(fake.asked.length, calls, "lo aprobado no se vuelve a pagar");

  await writeMemory({ project: root, name: "nota-007", description: "Asunto 7 del proyecto", type: "project", body: "Cambió." });
  const undone = await undoMemoryCards({ project: root, id: done.id });
  assert.deepEqual([undone.restored.length, undone.kept], [22, ["nota-007"]]);
  assert.equal(await noteOf(root, "nota-004"), original);
});

test("ME7: una ficha que contradice su nota no se entrega; se reescribe una vez con el motivo y, si no, llega el título", async (t) => {
  const root = await fixture(t);
  await seed(root, [plainNote(1), plainNote(2), plainNote(3)]);
  const fake = model({
    card: (description, text) => (description.includes(" 1 ") ? "Hazlo al revés." : description.includes(" 2 ") && !text.includes("se rechazó") ? "Falta una excepción." : `Ficha buena de ${description}.`),
    judge: (card) => (card.startsWith("Ficha buena") ? { faithful: true, enough: "open" } : card.startsWith("Falta") ? { faithful: true, enough: "no", why: "calla la excepción del viernes" } : { faithful: false, enough: "yes", why: "dice lo contrario" }) });
  const done = await writeMemoryCards({ project: root, ...fake });
  assert.equal(done.written, 2);
  assert.deepEqual(done.rejected, [{ name: "nota-001", why: "dice lo contrario" }]);
  assert.match(fake.asked.filter((call) => call.kind === "write")[1].prompt, /calla la excepción del viernes/);
  assert.doesNotMatch(await noteOf(root, "nota-001"), /al revés/);
  assert.match((await memoryPage({ project: root, name: "pagina-1" })).text, /nota-001 — Asunto 1 del proyecto \(sin ficha: ábrela\)/);
  const calls = fake.asked.length;
  assert.equal((await writeMemoryCards({ project: root, ...fake })).skipped, 1, "la rechazada no se paga otra vez con el mismo texto");
  assert.equal(fake.asked.length, calls);
  await writeMemoryCards({ project: root, ...fake, retry: true });
  assert.ok(fake.asked.length > calls);
});

test("ME7: la ficha que da quien guarda la nota espera a que otro modelo la compare, y al cambiar la nota se pide otra", async (t) => {
  const root = await fixture(t);
  const add = (over = {}) => writeMemory({ project: root, name: "publicar", description: "Cómo se publica", type: "reference", body: "Con el script de publicar.", ...over });
  assert.match((await add()).card.hint, /--card/);
  assert.equal((await add({ card: "Publica sólo con scripts/publicar.mjs.", signals: ["scripts/publicar.mjs"], class: "procedure" })).card.state, "pending");
  const page = async () => (await memoryPage({ project: root, name: "general" })).text;
  assert.match(await page(), /Cómo se publica \(sin ficha/);
  const fake = model();
  await writeMemoryCards({ project: root, ...fake });
  assert.deepEqual(fake.asked.filter((call) => call.kind !== "pages").map((call) => call.kind), ["check"], "sólo hace falta comparar la que ya hay");
  assert.match((await memoryPage({ project: root, name: "pagina-0" })).text, /publicar — Publica sólo con scripts\/publicar\.mjs\./);

  assert.equal((await add()).card.state, "valid", "guardarla igual no la envejece");
  assert.equal((await add({ body: "Con el script nuevo." })).card.state, "pending");
  // También si la cambia Claude con sus herramientas, que no repite la ficha.
  await writeMemoryCards({ project: root, ...fake });
  await writeFile(join(memoryDir(root), "publicar.md"), "---\nname: publicar\ndescription: Cómo se publica\nmetadata:\n  type: reference\n---\n\nA mano.\n");
  await adoptProviderNote(root, "publicar.md");
  const [entry] = await memoryEntries(root);
  assert.deepEqual([entry.card_state, entry.signals, entry.page, entry.class], ["pending", ["scripts/publicar.mjs"], "pagina-0", "procedure"]);

  for (const [bad, code] of [[{ card: "x".repeat(351) }, "CARD"], [{ card: "dos\nlíneas" }, "CARD"], [{ signals: ["a"] }, "SIGNAL"], [{ signals: ["uno 1", "dos 2", "tres 3", "cuatro", "cinco"] }, "SIGNAL"],
    [{ class: "otra" }, "CLASS"], [{ work: "PANEL/U-001" }, "WORK"], [{ card: `usa ghp_${"a1B2".repeat(9)}` }, "SENSITIVE"]]) {
    await assert.rejects(add({ name: "mala", description: "Otra", ...bad }), new RegExp(`MEMORY-${code}`));
  }
});

test("ME7: un estado lleva su fecha y sale del manual al cerrarse su trabajo", async (t) => {
  const root = await fixture(t);
  await writeMemory({ project: root, name: "va-el-panel", description: "Cómo va el panel", type: "project", body: "A medias.", class: "status", work: "PANEL/U-001", now: () => new Date("2026-12-20T10:00:00Z") });
  await writeMemory({ project: root, name: "puerto", description: "El puerto del panel", type: "project", body: "4100." });
  assert.match((await memoryPage({ project: root, name: "general" })).text, /Estado del 2026-12-20: puede haber cambiado/);
  assert.deepEqual(await closeStatusMemory(root, ["OTRO/U-001"]), []);
  assert.deepEqual(await closeStatusMemory(root, ["PANEL/U-001"]), ["va-el-panel"]);
  assert.doesNotMatch((await memoryPage({ project: root, name: "general" })).text, /va-el-panel/);
  assert.match(await noteOf(root, "va-el-panel"), /A medias\./, "la nota sigue en la memoria");
  // Reescribirla la reabre; como decisión, ya no habla de un trabajo.
  await writeMemory({ project: root, name: "va-el-panel", description: "Cómo quedó el panel", type: "project", body: "Hecho.", class: "decision" });
  const [entry] = (await memoryEntries(root)).filter((other) => other.name === "va-el-panel");
  assert.deepEqual([entry.closed, entry.work, entry.class], [undefined, undefined, "decision"]);
});

test("ME7: si el modelo se queda sin cupo, lo aprobado queda guardado y la siguiente pasada sigue donde iba", async (t) => {
  const root = await fixture(t);
  await seed(root, Array.from({ length: 40 }, (_, index) => plainNote(index)));
  const fake = model();
  let left = 6;
  const cut = async (call) => (left-- > 0 ? fake.ask(call) : { status: "EXHAUSTED", text: "", resets_at: "2026-12-28T00:00:00.000Z" });
  const first = await writeMemoryCards({ project: root, ...fake, ask: cut });
  assert.equal(first.status, "stopped");
  assert.equal(first.stopped.why, "EXHAUSTED");
  assert.ok(first.written > 0 && first.written < 40, String(first.written));
  const second = await writeMemoryCards({ project: root, ...fake });
  assert.equal(first.written + second.written, 40);
});

test("ME7: con 190 y con 950 notas ninguna página pasa de su tope, y la que no cabe lo dice", async (t) => {
  const card = (description) => `${description}: ${"haz esto y no aquello; ".repeat(15)}`.slice(0, 340);
  for (const count of [190, 950]) {
    const root = await fixture(t);
    const page = (index) => `pagina-${index % 20}`;
    const carded = (note, index) => { const entry = { ...note, card: card(note.description), page: page(index) }; return { ...entry, card_check: cardDigest(entry) }; };
    await seed(root, Array.from({ length: count }, (_, index) => (count === 190 ? plainNote(index) : carded(plainNote(index), index))));
    const { manual } = await writeMemoryCards({ project: root, ...model({ card, page }) });
    assert.deepEqual(manual.cards, { valid: count, pending: 0, missing: 0 });
    assert.equal(manual.pages.length, 20);
    for (const { page, chars, entries, not_shown: hidden } of manual.pages) {
      assert.ok(chars <= PAGE_CHARS, `${page}: ${chars}`);
      assert.equal(Boolean(hidden), entries > 19, `${page}: ${entries}`);
    }
    if (count === 950) assert.match((await memoryPage({ project: root, name: "pagina-1" })).text, /También en esta página: nota-/);
  }
});

test("ME7: una memoria de antes se lee igual, y la nota que lleva un secreto o se borra no tiene sitio en el manual", async (t) => {
  const root = await fixture(t);
  const old = renderMemoryEntry(plainNote(1));
  assert.doesNotMatch(old, /card|signals|class|page/);
  assert.equal(renderMemoryEntry(parseMemoryEntry(old, "nota-001.md")), old);
  await seed(root, [plainNote(1), plainNote(2, { body: `La llave es ghp_${"a1B2".repeat(9)}` })]);
  assert.equal(manualStatus(await memoryEntries(root)).entries, 1);
  const fake = model();
  await writeMemoryCards({ project: root, ...fake });
  assert.ok(fake.asked.every((call) => !call.prompt.includes("ghp_")), "un secreto no sale a ningún modelo");
  await removeMemory({ project: root, name: "nota-001" });
  await assert.rejects(memoryPage({ project: root, name: "pagina-1" }), /MEMORY-PAGE-NOT-FOUND/);
});

test("ME7: la pregunta sale de la carpeta del proyecto, sin sesión que guardar y sin permiso para escribir", async (t) => {
  const root = await fixture(t);
  const clis = await fakeClis(join(root, "..", "clis"), ["claude", "codex"]);
  const env = { ...process.env, ...clis.env };
  const { writer, checker } = await writerAndChecker(root, { env });
  assert.deepEqual([writer.provider, checker.provider], ["claude", "codex"]);
  for (const who of [writer, checker]) assert.equal((await askModel({ ...who, prompt: "¿Cabe?" })).status, "COMPLETED");
  const calls = (await readFile(join(env.FAKE_CLI_LOG, "calls.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.ok(calls.every((call) => !call.cwd.startsWith(root) && call.stdin === "¿Cabe?"));
  assert.ok(calls[0].args.includes("--no-session-persistence") && calls[0].args.includes("dontAsk"));
  assert.ok(calls[1].args.includes("read-only"));
  // Con uno solo compara otro modelo suyo.
  const alone = await writerAndChecker(root, { env, observe: async (_root, provider) => ({ installed: provider === "codex", logged_in: true }) });
  assert.equal(alone.checker.provider, "codex");
  assert.notEqual(alone.writer.model, alone.checker.model);
  await assert.rejects(writerAndChecker(root, { env, observe: async () => ({ installed: false }) }), /MEMORY-CARDS-NO-MODEL/);
});

test("ME7: con el manual en marcha se piden las fichas de lo nuevo, y nunca antes de que el propietario lo empiece", async (t) => {
  const root = await fixture(t);
  await seed(root, Array.from({ length: 6 }, (_, index) => plainNote(index)));
  assert.equal(await memoryCuration(root, { scanChanged: false }), null);
  await writeMemoryCards({ project: root, ...model({ card: (description) => (description.includes(" 5 ") ? "Mal." : "Bien."), judge: (card) => ({ faithful: card === "Bien.", enough: "yes" }) }) });
  assert.equal(await memoryCuration(root, { scanChanged: false }), null, "la rechazada no se pide sola");
  await seed(root, Array.from({ length: 5 }, (_, index) => plainNote(index + 10)));
  const due = await memoryCuration(root, { scanChanged: false });
  assert.equal(due.cards_due, 5);
  assert.match(due.step.why, /memory:cards:write/);
});
