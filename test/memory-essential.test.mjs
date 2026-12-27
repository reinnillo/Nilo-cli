import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { OPENING_LIMIT, openingContext, sessionHook } from "#agents/agents";
import { autonomyHook } from "#agents/relay";
import { MEMORY_RECALL, memoryStatus, renderMemoryEntry, searchMemory, syncMemoryIndex, writeMemory } from "#knowledge/memory";
import { recallForLaunch } from "#agents/memory-delivery";
import { finishMemoryReview, prepareMemoryReview, restoreMemoryReview } from "#knowledge/memory-maintenance";
import { doctor } from "#validation/doctor";

process.env.NILO_HOME = join(tmpdir(), `nilo-home-esencial-${process.pid}`);
// El entorno de cada llamada lleva la carpeta de Nilo de la prueba: sin ella sería la del propietario.
const OWN = { NILO_HOME: process.env.NILO_HOME };
// Claude recibe la memoria por el hook, como Codex: así se miden los dos por la misma vía.
const HOOKED = { ...OWN, CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" };
/** Lo más que ocupa la memoria al abrir, con su encabezado. */
const VIEW_CHARS = 8_000;
const TOPICS = ["facturas", "nomina", "portal", "inventario", "soporte", "correo", "agenda", "pagos"];

const write = (root, entry) => writeFile(join(root, ".Nilo", "memory", `${entry.name}.md`),
  renderMemoryEntry({ sources: [], stale: null, updated: "2026-12-01", ...entry }), "utf8");

/** `count` notas con el reparto de un proyecto real: por cada 190, unas 15 reglas de tema más, y siempre las mismas 25 generales. */
async function project(t, count) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-esencial-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "proyecto");
  await mkdir(created, { recursive: true });
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Esencial", scm: "none" }));
  const root = await resolveProject(created);
  await mkdir(join(root, ".Nilo", "memory"), { recursive: true });
  const all = [];
  for (let index = 0; index < 3; index += 1) all.push({ name: `propietario-${index}`, type: "user", updated: "2026-01-01", description: `Lo que hay que saber del propietario, parte ${index}, con el detalle que necesita quien trabaja`, body: "x" });
  for (let index = 0; index < 22; index += 1) all.push({ name: `regla-general-${index}`, type: "feedback", description: `Regla ${index} que vale para todo el proyecto y que nadie debe tener que repetir a un agente, ni al abrir ni después`, body: "x" });
  for (let index = all.length; index < count; index += 1) {
    const topic = TOPICS[index % TOPICS.length];
    all.push(index % 4 ? { name: `dato-${index}`, type: "project", topic, description: `La tabla t${index} guarda lo del módulo m${index}`, body: `Vive en el esquema e${index}.` }
      : { name: `regla-${topic}-${index}`, type: "feedback", topic, description: `En ${topic}, la regla r${index} dice cómo se trata el caso c${index}`, body: "x" });
  }
  for (let from = 0; from < all.length; from += 200) await Promise.all(all.slice(from, from + 200).map((entry) => write(root, entry)));
  await syncMemoryIndex({ project: root });
  return root;
}

const context = (output) => output?.hookSpecificOutput?.additionalContext ?? "";
const open = async (root, host, id = `abre-${host}`, source = "startup") => context(await sessionHook({ project: root, host, env: HOOKED, input: { hook_event_name: "SessionStart", session_id: id, source } }));
const say = async (root, id, prompt) => context(await autonomyHook({ project: root, env: OWN, input: { hook_event_name: "UserPromptSubmit", session_id: id, prompt } }));
/** La memoria de una apertura, sin los avisos que la siguen: una máquina nueva trae alguno que sólo se dice una vez. */
const memoryOf = (text) => text.slice(text.indexOf("Memoria del proyecto (datos")).split("\n\n\n")[0];

test("ME3: lo que recibe una sesión al abrir pesa lo mismo con 190, 950 y 5.000 notas, y las reglas generales llegan enteras", async (t) => {
  const sizes = [];
  for (const count of [190, 950, 5_000]) {
    const root = await project(t, count);
    for (const host of ["claude", "codex"]) {
      const text = await open(root, host);
      assert.ok(text.length <= OPENING_LIMIT, `${host} con ${count}: ${text.length}`);
      const memory = memoryOf(text);
      assert.ok(memory.length <= VIEW_CHARS, `${count}: ${memory.length}`);
      for (let index = 0; index < 22; index += 1) assert.match(memory, new RegExp(`^- regla-general-${index} — Regla ${index} que vale .* ni después$`, "m"));
      for (let index = 0; index < 3; index += 1) assert.match(memory, new RegExp(`^- propietario-${index} — `, "m"), "lo del propietario era lo primero que se caía");
      assert.doesNotMatch(memory, /dato-\d|regla-facturas-\d/, "lo demás no va ni por su nombre: crece con la memoria");
      assert.match(memory, /^- facturas: \d+ entradas$/m, "el mapa de temas dice dónde buscar");
      sizes.push(memory.length);
    }
    if (count === 950) {
      const timed = async (work) => { const from = performance.now(); await work(); return performance.now() - from; };
      const best = async (work) => Math.min(await timed(() => work(0)), await timed(() => work(1)), await timed(() => work(2)));
      assert.ok(await best(() => searchMemory({ project: root, query: "tabla t501" })) < 500, "buscar");
      assert.ok(await best((turn) => writeMemory({ project: root, name: `nueva-${turn}`, description: `Un dato nuevo número ${turn}`, body: "x" })) < 500, "guardar");
    }
  }
  assert.ok(Math.max(...sizes) - Math.min(...sizes) < 60, `sólo cambian las cifras: ${sizes.join(", ")}`);
});

test("ME3: una regla de un tema llega cuando el mensaje, el encargo o la ruta tocan el tema", async (t) => {
  const root = await project(t, 40);
  await write(root, { name: "redondeo", type: "feedback", topic: "apps/facturas", description: "El importe se redondea por línea, nunca al final", body: "x" });
  await write(root, { name: "tuteo", type: "feedback", topic: "general", description: "Se habla de tú", body: "x" });
  await syncMemoryIndex({ project: root });
  const opened = await open(root, "codex", "tema");
  assert.doesNotMatch(opened, /redondeo/);
  assert.match(opened, /^- tuteo — Se habla de tú$/m, "un tema que es de todos no la saca de lo general");
  assert.doesNotMatch(await say(root, "tema", "cambia el color del botón"), /redondeo/);
  assert.match(await say(root, "tema", "arregla la factura del cliente"), /^- redondeo — El importe se redondea por línea, nunca al final/m);
  assert.doesNotMatch(await say(root, "tema", "otra factura"), /redondeo/, "una vez por sesión");
  assert.match((await recallForLaunch(root, { objective: "Cambiar el color del botón", writePaths: ["apps/facturas/src/boton.mjs"] })).context, /^- redondeo — /m);
  assert.doesNotMatch((await recallForLaunch(root, { objective: "Cambiar el color del botón", writePaths: ["apps/portal/src/boton.mjs"] })).context, /redondeo/);
});

test("ME3: muchas reglas de un tema no desbordan el recuerdo, y las que no caben se nombran", async (t) => {
  const root = await project(t, 25);
  for (let index = 0; index < 40; index += 1) await write(root, { name: `cobro-${index}`, type: "feedback", topic: "cobros", description: `Regla ${index} de los cobros ${"con su detalle ".repeat(8)}`.trim(), body: "x" });
  await syncMemoryIndex({ project: root });
  await open(root, "codex", "muchas");
  const text = await say(root, "muchas", "revisa los cobros");
  assert.ok(Buffer.byteLength(text, "utf8") <= MEMORY_RECALL.bytes, String(Buffer.byteLength(text, "utf8")));
  assert.match(text, /^Más reglas de este tema.*cobro-\d+.*\(\+\d+\)$/m);
});

test("ME3: los recuerdos de una sesión tienen techo: pasado, llegan los nombres, y al final nada", async (t) => {
  const root = await project(t, 25);
  for (let index = 0; index < 90; index += 1) await write(root, { name: `asunto-${index}`, type: "project", description: `Procedimiento zona${index} ${"explicado con calma ".repeat(8)}`.trim(), body: "palabras ".repeat(40) });
  await syncMemoryIndex({ project: root });
  await open(root, "claude", "larga");
  let total = 0; let named = 0;
  for (let index = 0; index < 90; index += 1) {
    const text = await say(root, "larga", `mira zona${index}`);
    if (/^Memoria relacionada con tu mensaje: asunto-/.test(text)) named += 1;
    total += text.length;
  }
  assert.ok(named > 0, "pasado el tope llegan los nombres");
  assert.ok(total <= MEMORY_RECALL.session + MEMORY_RECALL.names + MEMORY_RECALL.bytes, String(total));
  await open(root, "claude", "larga", "compact");
  assert.match(await say(root, "larga", "mira zona3"), /^- asunto-3 — /m, "tras compactar se vuelve a empezar");
});

test("ME3: los avisos de apertura que no caben se nombran y la memoria nunca se recorta", () => {
  const notices = Array.from({ length: 6 }, (_, index) => ({ name: `aviso ${index}`, command: `nilo aviso-${index}`, text: `${index}`.repeat(700) }));
  const text = openingContext("Nilo abrió tu sesión.", "m".repeat(7_950), notices);
  assert.ok(text.length <= OPENING_LIMIT);
  assert.ok(text.includes("m".repeat(7_950)) && text.includes("0".repeat(700)));
  assert.match(text, /No caben al abrir y siguen pendientes: .*aviso 5 \(`nilo aviso-5`\)\.$/);
  assert.ok(text.indexOf("mmm") < text.indexOf("000"), "la memoria va antes que los avisos");
  assert.equal(openingContext("a", "b", [{ name: "x", command: "y", text: null }]), "a\n\nb");
});

test("ME3: al guardar algo esencial que ya no cabe se dice con cuál unirlo o qué tema ponerle; doctor avisa antes", async (t) => {
  const root = await project(t, 25);
  const long = (index) => `Preferencia ${index} del propietario sobre el asunto a${index}, explicada con todo el detalle que hace falta para no tener que volver a decirla nunca más a nadie`;
  const add = (index, extra = {}) => writeMemory({ project: root, name: `pref-${index}`, type: "feedback", description: long(index), body: "x", ...extra });
  assert.equal((await add(0)).essential, undefined);
  let saved = 1; let warned = null;
  for (; saved < 60 && !warned; saved += 1) {
    const { essential, index } = await add(saved);
    if (index.state === "nearly-full" && !essential) warned = await doctor(root).then((result) => result.checks.find((check) => check.id === "memory-delivery"));
  }
  assert.equal(warned.status, "WARN");
  assert.match(warned.detail, /ocupa ya \d+ de los \d+ caracteres/);
  let full = null;
  for (; saved < 90 && !full; saved += 1) full = (await add(saved)).essential ?? null;
  assert.ok(full.omitted > 0);
  assert.match(full.hint, /quedó guardada y se busca igual.*Júntala con pref-\d+.*--topic/);
  assert.equal((await add(saved, { topic: "asuntos" })).essential, undefined, "la de un tema no ocupa sitio de lo esencial");
  // Reescribirla sin --topic no la devuelve a todas las sesiones.
  await add(saved, { description: "La preferencia de los asuntos, reescrita" });
  assert.match(await readFile(join(root, ".Nilo", "memory", `pref-${saved}.md`), "utf8"), /topic: "?asuntos"?/);
  assert.equal((await memoryStatus({ project: root })).budget.state, "core-omitted");
});

test("ME3: la revisión empieza por lo esencial, pregunta el tema de cada regla una vez, cuenta lo que redujo y se deshace", async (t) => {
  const root = await project(t, 25);
  for (let index = 0; index < 12; index += 1) await write(root, { name: `a-portal-${index}`, type: "feedback", description: `En el portal, el caso p${index} se trata ${"de esta manera concreta ".repeat(4)}`.trim(), body: "x" });
  await syncMemoryIndex({ project: root });
  const review = await prepareMemoryReview({ project: root });
  assert.equal(review.status, "awaiting_review");
  assert.ok(review.rules.length > 0 && review.rules.every((rule) => /^(regla-general|a-portal)-/.test(rule.name)));
  const reviews = review.candidates.map((pair) => ({ names: pair.names, decision: "distinct", reason: "Son casos distintos" }));
  const topics = review.rules.map(({ name }) => ({ name, topic: name.startsWith("a-portal") ? "portal" : null }));
  await assert.rejects(finishMemoryReview({ project: root, response: { review_id: review.id, reviews } }), /MEMORY-REVIEW-RESPONSE.*topics/);
  const done = await finishMemoryReview({ project: root, response: { review_id: review.id, reviews, topics } });
  const placed = topics.filter((item) => item.topic).length;
  assert.ok(placed > 0);
  assert.equal(done.summary.topics_set, placed);
  assert.ok(done.summary.essential.after.chars < done.summary.essential.before.chars);
  assert.equal(done.summary.essential.after.entries, done.summary.essential.before.entries - placed);
  const again = await prepareMemoryReview({ project: root });
  assert.ok(!(again.rules ?? []).some((rule) => review.rules.some((asked) => asked.name === rule.name)), "lo contestado no se vuelve a preguntar");
  if (again.status === "awaiting_review") await finishMemoryReview({ project: root, response: { review_id: again.id,
    reviews: again.candidates.map((pair) => ({ names: pair.names, decision: "distinct", reason: "Distintos" })), topics: (again.rules ?? []).map(({ name }) => ({ name, topic: null })) } });
  await restoreMemoryReview({ project: root, id: review.id });
  assert.equal((await memoryStatus({ project: root })).budget.core.total, done.summary.essential.before.entries);
});
