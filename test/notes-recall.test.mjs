import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { createDelegation, declareSubagentCapability, sessionHook, startAgentSession } from "#agents/agents";
import { autonomyHook } from "#agents/relay";
import { MEMORY_RECALL, writeMemory } from "#knowledge/memory";
import { NOTES_REVIEW, addNote, closeNote, listNotes, markStaleNotes, notesReviewStatus, recallNotes, reviewNotes, showNotes } from "#knowledge/notes";
import { nextAction } from "#work/next";
import { addAuthorizedWorkItem } from "./support/planning.mjs";
import { auditarBloque, claimVivo, entregar, proyecto, soltar } from "./support/code-cycle.mjs";

process.env.NILO_HOME = join(tmpdir(), `nilo-home-notas-recuerdo-${process.pid}`);

async function installed(t) {
  const root = await mkdtemp(join(tmpdir(), "nilo-notas-recuerdo-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Notas" }));
  await mkdir(join(root, "facturas"), { recursive: true });
  await writeFile(join(root, "facturas", "proxy.mjs"), "export const timeout = 30_000;\n", "utf8");
  return root;
}

const PROXY = { title: "Revisar el timeout del proxy de facturas", kind: "mejora",
  body: "El proxy corta a los 30 s y las exportaciones grandes fallan.", paths: ["facturas/proxy.mjs"] };
const prompt = (root, sessionId, text) => autonomyHook({ project: root, env: {},
  input: { hook_event_name: "UserPromptSubmit", session_id: sessionId, prompt: text } });
const context = (output) => output?.hookSpecificOutput?.additionalContext ?? "";
const toCheck = async (root) => Object.values((await listNotes({ project: root })).notes).flat().filter((entry) => entry.to_check).map((entry) => entry.id);

test("NT3: un mensaje trae las notas abiertas relacionadas antes que la memoria, una vez por sesión, en Claude y en Codex", async (t) => {
  const root = await installed(t);
  for (let index = 0; index < 40; index += 1) {
    await addNote({ project: root, title: `Ajustar el informe i${index}`, body: `El informe i${index} redondea mal la columna c${index}.` });
  }
  await addNote({ project: root, ...PROXY });
  await addNote({ project: root, title: "Cachear el proxy de facturas", body: "Lo pidió el cliente; ya no aplica." });
  await closeNote({ project: root, id: "N-042", as: "descartada", reason: "El cliente lo retiró" });
  await writeMemory({ project: root, name: "despliegue-facturas", description: "Cómo se despliega la app facturas", body: "Con fly deploy desde main." });
  for (const host of ["claude", "codex"]) {
    const sessionId = `notas-${host}`;
    await sessionHook({ project: root, host, input: { hook_event_name: "SessionStart", session_id: sessionId, source: "startup" } });
    // Hasta NT2 una nota sólo salía si alguien la buscaba: el mensaje no la traía.
    const first = context(await prompt(root, sessionId, "vamos a tocar el proxy de facturas"));
    assert.match(first, /^Notas abiertas relacionadas/m, host);
    assert.match(first, /^- N-041 · Revisar el timeout del proxy de facturas \(de hoy\)$/m);
    assert.doesNotMatch(first, /N-042/, "una nota cerrada no se recuerda");
    assert.doesNotMatch(first, /Ajustar el informe/, "lo que no tiene relación no viene");
    assert.ok(first.indexOf("Notas abiertas relacionadas") < first.indexOf("Memoria relacionada"), "las notas, primero; la memoria, en lo que queda");
    assert.ok(Buffer.byteLength(first, "utf8") <= MEMORY_RECALL.bytes, "un solo presupuesto para las dos");
    assert.doesNotMatch(context(await prompt(root, sessionId, "sigue con el proxy de facturas")), /N-041/, "lo ya entregado no se repite");
    assert.equal(context(await prompt(root, sessionId, "hola, ¿qué tal va todo?")), "", "un mensaje sin relación no recibe nada");
  }
  // Una nota que cambia se vuelve a entregar.
  await addNote({ project: root, to: "N-041", body: "Medido: la exportación de 50.000 filas tarda 70 s." });
  assert.match(context(await prompt(root, "notas-claude", "el proxy de facturas")), /N-041/);
});

test("NT3: el encargo de un rol trae la nota que cita lo que va a escribir y la registra en su entrega", async (t) => {
  const root = await installed(t);
  await addNote({ project: root, ...PROXY });
  await addNote({ project: root, title: "Pintar la portada de verde", body: "Una idea para la portada." });
  await addAuthorizedWorkItem({ project: root, id: "FACT-001", goal: "Cambiar el cliente HTTP", risk: "medium",
    readSet: ["facturas/**"], writeSet: ["facturas/**"], acceptance: ["Funciona"], tests: ["node --version"] });
  const session = await startAgentSession({ project: root, provider: "codex", sessionId: "notas-rol" });
  await declareSubagentCapability({ project: root, sessionId: session.session_id, state: "reported_available", runtime: "collaboration", evidence: ["Superficie simulada"] });
  const delegation = await createDelegation({ project: root, sessionId: session.session_id, id: "FACT-001", role: "developer",
    agentId: "notas-developer", objective: "Cambia el cliente HTTP de facturas." });
  assert.match(delegation.launch_prompt, /Notas abiertas relacionadas[^\n]*\n- N-001 · Revisar el timeout del proxy de facturas/);
  assert.doesNotMatch(delegation.launch_prompt, /N-002/);
  assert.deepEqual(delegation.memory_delivery.recalled_notes, ["N-001"]);
});

test("NT3: el cierre de un bloque deja por comprobar la nota cuyas fuentes cambió; next propone revisarla y sólo un agente la cierra o la renueva", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-notas-revision-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, "revision");
  await addNote({ project: root, title: "Documentar el helper base", body: "Falta explicar qué devuelve.", paths: ["src/base.mjs"] });
  // Hasta NT2 un bloque que cambiaba lo que cita una nota no lo dejaba en ningún sitio.
  await writeFile(join(root, "src", "base.mjs"), "export const base = 2;\n", "utf8");
  await entregar(root);
  if (!(await claimVivo(root))?.block) await soltar(root);
  const audit = await auditarBloque(root);
  assert.equal(audit.verdict, "PASS");
  assert.deepEqual(audit.notes_stale, ["N-001"]);
  assert.deepEqual(await toCheck(root), ["N-001"]);
  assert.equal((await showNotes({ project: root, ids: ["N-001"] })).notes[0].status, "abierta", "que cambie un fichero no cierra la nota");

  const now = Date.now();
  const due = await notesReviewStatus(root, { now });
  assert.equal(due?.reason, "stale");
  assert.equal(due.step.command, "nilo note:review");

  const review = await reviewNotes({ project: root, now: () => new Date(now) });
  assert.deepEqual(review.notes.map((note) => note.id), ["N-001"]);
  assert.deepEqual(review.notes[0].sources.map(({ path, changed }) => [path, changed]), [["src/base.mjs", true]]);
  assert.match(review.hint, /note:close N-NNN --resolved/);
  assert.equal(await notesReviewStatus(root, { now: now + 60_000 }), null, "como mucho una diaria");
  assert.equal((await notesReviewStatus(root, { now: now + NOTES_REVIEW.everyMs }))?.reason, "stale", "y vuelve al día siguiente si sigue pendiente");

  // Lo que el agente comprueba renueva las fuentes y le quita la marca.
  await addNote({ project: root, to: "N-001", body: "Comprobado: el helper sigue sin documentar." });
  assert.deepEqual(await toCheck(root), []);
  assert.deepEqual((await reviewNotes({ project: root, now: () => new Date(now) })).notes, []);
  assert.deepEqual(await markStaleNotes(root, ["src/base.mjs"]), [], "renovada, ya no está desfasada");

  // Lo cambiado fuera de un bloque lo encuentra la pasada diaria por las fuentes.
  await mkdir(join(root, "config"), { recursive: true });
  await writeFile(join(root, "config", "region.mjs"), "export const region = 'bog';\n", "utf8");
  await addNote({ project: root, title: "Revisar la región de producción", body: "Comprobar si sigue en Bogotá.", paths: ["config/region.mjs"] });
  await writeFile(join(root, "config", "region.mjs"), "export const region = 'scl';\n", "utf8");
  assert.equal((await notesReviewStatus(root, { now: now + NOTES_REVIEW.everyMs }))?.reason, "source_check");
  const pass = await reviewNotes({ project: root, now: () => new Date(now + NOTES_REVIEW.everyMs) });
  assert.deepEqual(pass.marked, ["N-002"]);
  assert.deepEqual(pass.notes.map((note) => note.id), ["N-002"]);
  await closeNote({ project: root, id: "N-002", as: "resuelta", evidence: "La región ya es Santiago en config/region.mjs", paths: ["config/region.mjs"] });
  assert.deepEqual(await toCheck(root), []);
});

test("NT3: sin otro trabajo, next propone note:review con su comando, y no escribe nada al decidirlo", async (t) => {
  const root = await installed(t);
  await addNote({ project: root, ...PROXY });
  await writeFile(join(root, "facturas", "proxy.mjs"), "export const timeout = 120_000;\n", "utf8");
  assert.deepEqual(await markStaleNotes(root, ["facturas/proxy.mjs"]), ["N-001"]);
  const note = await readFile(join(root, ".Nilo", "notes", "N-001-revisar-el-timeout-del-proxy-de-facturas.md"), "utf8");
  // Hasta NT2, next no sabía nada de las notas: sin trabajo, no había nada que proponer.
  const payload = await nextAction({ project: root });
  assert.equal(payload.next.command, "nilo note:review");
  assert.equal(payload.next.maintenance, "notes");
  assert.match(payload.next.why, /una nota abierta cita un fichero que cambió: comprueba si quedó resuelta/);
  assert.deepEqual(payload.notes_maintenance, { due: true, reason: "stale", pending: 1 });
  assert.equal(await readFile(join(root, ".Nilo", "notes", "N-001-revisar-el-timeout-del-proxy-de-facturas.md"), "utf8"), note);
  await assert.rejects(readFile(join(root, ".Nilo", "runtime", "notes", "review.json"), "utf8"), { code: "ENOENT" });
});

test("NT3: el catálogo y el índice de las notas se rehacen juntos: con sólo el catálogo, cualquier comando de notas deja el recuerdo disponible", async (t) => {
  const root = await installed(t);
  await addNote({ project: root, ...PROXY });
  // Otra máquina, o un runtime borrado: las notas versionadas están, el índice no.
  await rm(join(root, ".Nilo", "runtime", "notes", "search"), { recursive: true, force: true });
  const missing = await recallNotes(root, { text: "el proxy de facturas" });
  assert.equal(missing.status, "unavailable");
  assert.match(missing.reason, /nilo note:list lo construye/);
  // Hasta aquí note:list sólo rehacía el catálogo y el recuerdo seguía sin índice.
  await listNotes({ project: root });
  assert.deepEqual((await recallNotes(root, { text: "el proxy de facturas" })).entries.map((entry) => entry.id), ["N-001"]);
});
