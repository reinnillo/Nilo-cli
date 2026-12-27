import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { sessionHook } from "#agents/agents";
import { providerGuarantees, syncAgentIntegration } from "#agents/hooks";
import { launchMemory } from "#agents/memory-delivery";
import { MANUAL } from "#knowledge/memory-signals";
import { touchHook } from "#agents/memory-touch";
import { memoryCards } from "#agents/memory-writer";
import { autonomyHook } from "#agents/relay";
import { renderMemoryEntry, syncMemoryIndex, writeMemory } from "#knowledge/memory";
import { cardDigest } from "#knowledge/memory-cards";
import { readUse, recordUse, signalsPath, useJournals, useKey } from "#knowledge/memory-use";

/** ME5 (1.8.2): la página que hace falta llega con la orden, el fichero, el mensaje o el encargo que la llama. */
process.env.NILO_HOME = join(tmpdir(), `nilo-home-manual-${process.pid}`);

const note = (name, page, kind, over = {}) => ({ name, page, class: kind, description: `De qué trata ${name}`, type: "project", sources: [], stale: null, body: `Texto de ${name}.`, card: `Qué hacer con ${name}.`, ...over });
const checked = (entry) => ({ ...entry, ...(entry.card && entry.card_check === undefined ? { card_check: cardDigest(entry) } : {}) });
const NOTES = [note("responde-breve", "trabajar", "rule"), note("pregunta-antes", "trabajar", "rule"), note("publica-con-script", "publicar", "procedure", { signals: ["scripts/publicar.mjs"] }),
  note("cobro-en-centavos", "facturas", "fact", { signals: ["apps/facturas/", "stripe listen"] }), note("iva-en-la-linea", "facturas", "decision"),
  note("panel-puerto", "panel", "fact", { signals: ["apps/panel/"] })];

async function fixture(t, notes = NOTES) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-manual-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "proyecto");
  await mkdir(created, { recursive: true });
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Manual", scm: "none" }));
  const root = await resolveProject(created);
  await mkdir(join(root, ".Nilo", "memory"), { recursive: true });
  for (const entry of notes) await writeFile(join(root, ".Nilo", "memory", `${entry.name}.md`), renderMemoryEntry(checked(entry)), "utf8");
  await syncMemoryIndex({ project: root });
  return root;
}
const said = (output) => output?.hookSpecificOutput?.additionalContext ?? "";
const pages = (text) => [...text.matchAll(/^## (\S+) \(memoria/gm)].map(([, page]) => page);
const run = async (root, command, over = {}) => said(await touchHook({ root, env: {}, input: { hook_event_name: "PreToolUse", session_id: "S-1", tool_name: "Bash", tool_input: { command }, ...over } }));
const read = (root, file, over = {}) => run(root, "", { tool_name: "Read", tool_input: { file_path: join(root, file) }, ...over });
const prompt = async (root, text, session = "S-1") => said(await autonomyHook({ project: root, env: {}, input: { hook_event_name: "UserPromptSubmit", session_id: session, prompt: text } }));
const open = (root, source, host = "claude", session = "S-1") => sessionHook({ project: root, host, checkUpdates: async () => {}, input: { hook_event_name: "SessionStart", session_id: session, source } });

test("ME5: las páginas que van siempre llegan con el primer mensaje y las demás con lo que las llama, una vez hasta compactar", async (t) => {
  const root = await fixture(t);
  for (const host of ["claude", "codex"]) {
    const session = `S-${host}`;
    await open(root, "startup", host, session);
    const first = await prompt(root, "hola, ¿cómo vas?", session);
    assert.deepEqual(pages(first), ["trabajar", "publicar"], host);
    assert.match(first, /^- responde-breve — Qué hacer con responde-breve\.$/m);
    assert.equal(await prompt(root, "sigue", session), "");
    const go = (command) => run(root, command, { session_id: session });
    assert.equal(await go("ls"), "");
    const called = await go("node apps\\facturas\\cobrar.mjs");
    assert.deepEqual(pages(called), ["facturas"], "la página entera, con la barra de cada sistema");
    assert.match(called, /iva-en-la-linea/);
    assert.equal(await go("stripe listen --forward-to x"), "", "otra señal de la misma página no la repite");
    assert.deepEqual(pages(await read(root, "apps/panel/index.html", { session_id: session })), ["panel"], "también al leer un fichero");
    await open(root, "resume", host, session);
    assert.equal(await go("node apps/facturas/otra.mjs"), "", "reanudar conserva la conversación");
    await open(root, "compact", host, session);
    // Tras compactar no hace falta un mensaje: la primera orden trae las de siempre y la suya.
    assert.deepEqual(pages(await go("node apps/facturas/otra.mjs")), ["facturas", "trabajar", "publicar"]);
  }
});

test("ME5: un mensaje y un encargo que nombran la señal traen la página, y el recuerdo no repite sus notas", async (t) => {
  const root = await fixture(t);
  await open(root, "startup");
  const asked = await prompt(root, "arregla apps/facturas/cobrar.mjs, que cobra mal los centavos del cobro-en-centavos");
  assert.deepEqual(pages(asked), ["facturas", "trabajar", "publicar"]);
  assert.equal(asked.match(/^- cobro-en-centavos/gm).length, 1);
  const launch = await launchMemory(root, { compact: true, objective: "Corregir el redondeo", writePaths: ["apps/facturas/**"] });
  assert.deepEqual([pages(launch.context), launch.delivery.pages], [["facturas"], ["facturas"]]);
  assert.equal((await launchMemory(root, { compact: true, objective: "Otra cosa", writePaths: ["docs/**"] })).delivery.pages, undefined);
  const schema = JSON.parse(await readFile(new URL("../templates/nilo/delegation.schema.json", import.meta.url), "utf8")).properties.memory_delivery;
  assert.ok(schema.properties.pages);
  // Un agente es otra conversación: no recibe las de siempre, y sí las que llama.
  assert.equal(await run(root, "ls", { agent_id: "a1" }), "");
  assert.deepEqual(pages(await run(root, "ls apps/panel/", { agent_id: "a1" })), ["panel"]);
  await mkdir(join(root, ".Nilo", "runtime", "agents", "delegations"), { recursive: true });
  await writeFile(join(root, ".Nilo", "runtime", "agents", "delegations", "d.json"), JSON.stringify({ delegation_id: "d", status: "DISPATCHED", agent_id: "dev", runtime_agent_id: "a2", memory_delivery: launch.delivery }));
  assert.equal(await run(root, "ls apps/facturas/", { agent_id: "a2" }), "", "la que trajo su encargo no se repite");
});

test("ME5: sin fichas comprobadas no llega nada nuevo ni se apunta nada; una ficha que deja de valer sale por su título", async (t) => {
  const root = await fixture(t, NOTES.map(({ card: _card, ...entry }) => entry));
  await open(root, "startup");
  assert.equal(await run(root, "node scripts/publicar.mjs"), "");
  assert.deepEqual(pages(await prompt(root, "corre scripts/publicar.mjs")), []);
  assert.deepEqual(useJournals(root), []);

  const other = await fixture(t);
  await open(other, "startup");
  await writeMemory({ project: other, name: "panel-puerto", description: "De qué trata panel-puerto", type: "project", body: "Cambió." });
  await writeMemory({ project: other, name: "panel-tema", description: "El tema del panel", type: "project", topic: "panel", body: "Oscuro." });
  assert.doesNotMatch(await run(other, "ls apps/panel/"), /Qué hacer con panel-puerto/, "el índice se rehace al cambiar la memoria");
});

test("ME5: el manual tiene tope por respuesta y por sesión, y lo que no cabe espera o se nombra", async (t) => {
  const long = "haz esto y no aquello; ".repeat(14);
  const big = Array.from({ length: 6 }, (_, page) => Array.from({ length: 15 }, (_, index) => note(`n-${page}-${index}`, `tema-${page}`, "fact", { card: `${index} ${long}`.trim(), signals: index ? undefined : [`apps/app-${page}/`] }))).flat();
  const root = await fixture(t, big);
  await open(root, "startup");
  let total = 0;
  const two = await run(root, "cp apps/app-0/a apps/app-1/a");
  assert.deepEqual(pages(two), ["tema-0"]);
  assert.ok(two.length <= MANUAL.reply, String(two.length));
  const later = await run(root, "ls");
  assert.deepEqual(pages(later), ["tema-1"], "la que no cupo llega con la siguiente orden");
  total += two.length + later.length;
  let named = "";
  for (let page = 2; page < 6; page += 1) { const text = await run(root, `ls apps/app-${page}/`); if (pages(text).length) total += text.length; else named += text; }
  assert.ok(total <= MANUAL.session, String(total));
  assert.match(named, /tema-5 \(15\): `nilo memory:page NOMBRE`/);
  assert.equal(await run(root, "ls apps/app-5/x"), "", "se nombra una vez");
});

test("ME5: una señal que salta en más de una de cada diez sesiones no abre nada", async (t) => {
  const root = await fixture(t);
  for (let index = 0; index < 20; index += 1) recordUse(root, `V-${index}`, [{ t: "a", x: index < 3 ? "ls apps/panel/" : index === 3 ? "ls apps/facturas/" : "ls" }]);
  await open(root, "startup");
  await prompt(root, "hola");
  assert.equal(await run(root, "ls apps/panel/"), "");
  assert.deepEqual(pages(await run(root, "ls apps/facturas/")), ["facturas"]);
  assert.deepEqual((await memoryCards({ project: root })).common_signals, ["apps/panel/"]);
});

test("ME5: Nilo apunta la nota que el agente abre y si ya la tenía delante, sin guardar secretos", async (t) => {
  const root = await fixture(t);
  await open(root, "startup");
  await prompt(root, `hola, mi token: ghp_${"a1B2".repeat(9)}`);
  await run(root, "nilo memory:show publica-con-script panel-puerto no-existe");
  await read(root, ".Nilo/memory/iva-en-la-linea.md");
  await run(root, "", { tool_name: "Write", tool_input: { file_path: join(root, ".Nilo/memory/cobro-en-centavos.md") } });
  const events = readUse(root, useKey("S-1"));
  assert.deepEqual(events.filter((event) => event.t === "o").map(({ n, h }) => [n, h]), [[["publica-con-script", "panel-puerto"], ["publica-con-script"]], [["iva-en-la-linea"], []]]);
  assert.doesNotMatch(JSON.stringify(events), /ghp_/);
  const { use } = await memoryCards({ project: root });
  assert.deepEqual([use.sessions, use.notes_opened, use.already_given], [1, 3, 1]);
  assert.ok(use.median_page_chars > 0);
  await run(root, "nilo memory:page facturas");
  assert.equal(await run(root, "ls apps/facturas/"), "", "la página que abrió por su cuenta ya la tiene");
});

test("ME5: si falla o tarda, la orden sigue y se dice una vez; con la memoria ocupada salta con la siguiente", async (t) => {
  const root = await fixture(t);
  await open(root, "startup");
  await prompt(root, "hola");
  const lock = join(root, ".Nilo", "runtime", "locks", "memory.lock");
  await mkdir(lock, { recursive: true });
  await writeFile(join(lock, "owner.json"), JSON.stringify({ owner: "otro", pid: 1, acquired_at: new Date().toISOString() }));
  assert.equal(await run(root, "ls apps/facturas/"), "");
  await rm(lock, { recursive: true });
  assert.deepEqual(pages(await run(root, "ls apps/facturas/")), ["facturas"]);

  const slow = (command) => touchHook({ root, env: {}, budgetMs: 0, input: { session_id: "S-1", tool_name: "Bash", tool_input: { command } } });
  const failed = await slow("ls apps/panel/");
  assert.match(said(failed), /no pudo mirar.*Tu orden no se vio afectada/);
  assert.ok(failed.failure);
  assert.equal(said(await slow("ls apps/panel/")), "");
});

test("ME5: el hook instalado responde en los dos programas sin arrancar la CLI, y doctor lo cuenta", async (t) => {
  const root = await fixture(t);
  await syncAgentIntegration({ project: root, apply: true });
  await open(root, "startup");
  await prompt(root, "hola");
  const file = join(root, ".Nilo", "hooks", "claude-page-hook.mjs");
  const call = (input) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [file], { cwd: root, windowsHide: true });
    let out = ""; child.stdout.on("data", (chunk) => { out += chunk; });
    child.on("error", reject); child.on("close", (code) => resolve({ code, output: out ? JSON.parse(out) : null }));
    child.stdin.end(typeof input === "string" ? input : JSON.stringify(input));
  });
  const patch = await call({ hook_event_name: "PostToolUse", session_id: "S-1", cwd: root, tool_name: "apply_patch", tool_input: { command: "*** Begin Patch\n*** Update File: apps/facturas/a.mjs\n*** End Patch" } });
  assert.equal(patch.output.hookSpecificOutput.hookEventName, "PostToolUse");
  assert.deepEqual(pages(said(patch.output)), ["facturas"]);
  assert.deepEqual(await call({ hook_event_name: "PreToolUse", session_id: "S-1", cwd: root, tool_name: "Bash", tool_input: { command: "ls" } }), { code: 0, output: null });
  assert.deepEqual(await call("no es json"), { code: 0, output: null });
  assert.match(await readFile(join(root, ".Nilo", "runtime", "hooks", "errors.log"), "utf8"), /memory:page/);
  for (const provider of ["claude", "codex"]) assert.ok(providerGuarantees(provider).hook_installed.some((entry) => entry.guarantee === "manual"), provider);
  // Un índice estropeado o de otro día se rehace solo.
  await writeFile(signalsPath(root), "{");
  await rm(join(root, ".Nilo", "runtime", "memory-use", "S-1.json"));
  assert.ok(pages(await run(root, "ls apps/panel/")).includes("panel"));
  await utimes(join(root, ".Nilo", "memory", "MEMORY.md"), new Date(), new Date());
  assert.equal(await run(root, "ls"), "");
});
