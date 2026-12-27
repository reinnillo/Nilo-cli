import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { applyUpgradePlan, planUpgrade } from "#install/migrations";
import { claudeSlug } from "#knowledge/claude-notes";
import { memoryEntries, writeMemory } from "#knowledge/memory";
import { finishMemoryImport, importClaudeMemory, memoryImportList, restoreMemoryImport } from "#knowledge/memory-import";
import { applyNextEffects, nextDecision } from "#work/next";
import { planningSession } from "./support/planning.mjs";

/**
 * ME2 (1.8.2): lo que Claude guardó en su carpeta pasa a la memoria del proyecto. Toda nota acaba pasada, unida,
 * preguntada o descartada con su motivo; una contradicción no se resuelve sola; repetirlo no cambia nada; deshacerlo
 * deja las dos memorias como estaban.
 */
const SECRET = `ghp_${"a1B2".repeat(9)}`;
const nota = (name, description, body, type = "project") => `---\nname: ${name}\ndescription: ${description}\nmetadata:\n  type: ${type}\n---\n\n${body}\n`;

async function installed(t, { before = async () => {} } = {}) {
  const parent = await realpath(await mkdtemp(join(tmpdir(), "nilo-traer-memoria-")));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const home = { ...process.env };
  t.after(() => { for (const key of ["CLAUDE_CONFIG_DIR", "NILO_HOME"]) if (home[key] === undefined) delete process.env[key]; else process.env[key] = home[key]; });
  process.env.NILO_HOME = join(parent, "nilo");
  process.env.CLAUDE_CONFIG_DIR = join(parent, "claude");
  const created = join(parent, "proyecto");
  await mkdir(join(created, "rrhh"), { recursive: true });
  const claude = (path = created, config = "claude") => join(parent, config, "projects", claudeSlug(path), "memory");
  await before({ parent, created, claude });
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Traer", scm: "none" }));
  return { root: await resolveProject(created), parent, claude };
}

async function put(directory, files) {
  await mkdir(directory, { recursive: true });
  await Promise.all(Object.entries(files).map(([file, text]) => writeFile(join(directory, file), text, "utf8")));
}

const folder = async (directory) => Object.fromEntries(await Promise.all((await readdir(directory)).sort().map(async (file) => [file, await readFile(join(directory, file), "utf8")])));
const names = (notes = []) => notes.map((note) => note.name ?? note.path.split(/[\\/]/).at(-1)).sort();

/** La memoria del proyecto y la de Claude, con un caso de cada. */
async function everyCase(t) {
  const data = await installed(t);
  await writeMemory({ project: data.root, name: "puertos", description: "El panel escucha en el puerto 4100", body: "El panel escucha en el puerto 4100 y la API en el 4200." });
  await writeMemory({ project: data.root, name: "auditores", description: "Auditores: cuántos agentes auditan cada bloque del proyecto", body: "Cada bloque lo auditan dos agentes de Claude, sin Codex." });
  await writeMemory({ project: data.root, name: "respaldo", description: "Copias de seguridad de la base de datos cada noche", body: "La copia de la base de datos corre a las tres de la madrugada." });
  await put(data.claude(), {
    "factura.md": nota("factura-redondeo", "Las facturas redondean por línea", "Se redondea cada línea antes de sumar el IVA."),
    "puertos-panel.md": nota("puertos-panel", "El panel escucha en el puerto 4100", "El panel escucha en el puerto 4100 y la API en el 4200."),
    "copias.md": nota("copias", "Copias de seguridad de la base de datos cada noche y dónde quedan", "La copia de la base de datos corre a las tres de la madrugada y queda en /backups."),
    "auditores.md": nota("auditores", "Tope de auditores", "Cada bloque lo auditan 2 Codex y 2 Claude."),
    "acceso.md": nota("acceso", "Acceso a GitHub", `El token es ${SECRET}`),
    "vacia.md": nota("vacia", "Nada", ""),
    "MEMORY.md": "# Memoria\n\n- [Factura](factura.md) — redondeo\n- [Saturación del 22](saturacion.md) — se llenó el disco el 22 de diciembre\n",
  });
  await put(data.claude(join(data.root, "rrhh")), { "vacaciones.md": "El cálculo de vacaciones usa días hábiles.\n" });
  return data;
}

test("cada nota antigua acaba con su destino: entra, ya estaba, se juzga, se retiene o se descarta, y nada desaparece sin decirlo", async (t) => {
  const data = await everyCase(t);
  const original = await folder(data.claude());
  const result = await importClaudeMemory({ project: data.root });
  assert.equal(result.status, "waiting");
  assert.deepEqual(names(result.added), ["factura-redondeo", "vacaciones"], "también la de una carpeta del proyecto, aunque no llevara formato");
  assert.deepEqual(result.same.map((note) => [note.name, note.into]), [["puertos-panel", "puertos"]]);
  assert.deepEqual(names(result.withheld), ["acceso.md"]);
  assert.deepEqual(result.discarded.map((note) => note.reason), ["está vacía"]);
  assert.deepEqual(result.to_judge.map((note) => [note.name, note.similar.map((other) => other.name)]).sort(), [["auditores", ["auditores"]], ["copias", ["respaldo"]]]);
  assert.match(result.to_judge.find((note) => note.name === "copias").says, /\/backups/, "con los dos textos");
  assert.match(result.to_judge.find((note) => note.name === "copias").similar[0].body, /tres de la madrugada/);
  assert.match(result.index_lines_without_note[0].line, /se llenó el disco el 22/);
  assert.equal(result.index_lines_without_note.length, 1);
  assert.ok(!JSON.stringify(result).includes(SECRET));
  assert.ok(!(await readFile(join(data.root, ".Nilo", "runtime", "memory-imports", `${result.id}.json`), "utf8")).includes(SECRET), "ni en lo archivado");
  assert.deepEqual((await memoryEntries(data.root)).map((entry) => entry.name).sort(), ["auditores", "factura-redondeo", "puertos", "respaldo", "vacaciones"]);
  assert.deepEqual(await folder(data.claude()), original, "los originales no se tocan");
  // A medias, repetirlo devuelve lo mismo por juzgar.
  const again = await importClaudeMemory({ project: data.root });
  assert.deepEqual([again.id, again.to_judge.length], [result.id, 2]);
});

test("una contradicción sólo la decide el propietario, y al terminar repetirlo no cambia nada", async (t) => {
  const data = await everyCase(t);
  const { id, to_judge: judge } = await importClaudeMemory({ project: data.root });
  const [auditores, copias] = ["auditores", "copias"].map((name) => judge.find((note) => note.name === name).note);
  const finish = (...notes) => finishMemoryImport({ project: data.root, response: { import_id: id, notes } });
  const asked = await finish({ note: auditores, decision: "contradiction", question: "¿Auditan sólo Claude, o también Codex?" },
    { note: copias, decision: "merge", into: "respaldo", reason: "Añade dónde quedan", description: "Copias de la base de datos cada noche en /backups", body: "Corre a las tres y queda en /backups." });
  assert.equal(asked.status, "waiting");
  assert.deepEqual(asked.ask_owner, [{ note: auditores, question: "¿Auditan sólo Claude, o también Codex?" }]);
  assert.deepEqual(names(asked.merged), ["copias"]);
  const entry = async (name) => (await memoryEntries(data.root)).find((other) => other.name === name);
  assert.equal((await entry("respaldo")).description, "Copias de la base de datos cada noche en /backups");
  for (const decision of ["same", "discard", "add"]) {
    await assert.rejects(finish({ note: auditores, decision, into: "auditores", name: "auditores-2", reason: "La otra es más reciente" }), /MEMORY-IMPORT-ASK-OWNER/, decision);
  }
  const done = await finish({ note: auditores, decision: "discard", reason: "Ya no se usa Codex", owner_answer: "Sólo Claude" });
  assert.equal(done.status, "completed");
  assert.equal((await importClaudeMemory({ project: data.root })).status, "nothing");
  // Una nota nueva allí sí se trae.
  await put(data.claude(), { "nueva.md": nota("horario-soporte", "Soporte atiende de ocho a cinco", "Hora de Bogotá.") });
  assert.deepEqual(names((await importClaudeMemory({ project: data.root })).added), ["horario-soporte"]);
  assert.equal((await memoryImportList({ project: data.root })).imports.length, 2);
});

test("deshacerlo deja la memoria como estaba, y no pisa lo que cambió después", async (t) => {
  const data = await everyCase(t);
  const memory = join(data.root, ".Nilo", "memory");
  const before = await folder(memory);
  const { id, to_judge: judge } = await importClaudeMemory({ project: data.root });
  await finishMemoryImport({ project: data.root, response: { import_id: id, notes: [{ note: judge.find((note) => note.name === "copias").note, decision: "merge", into: "respaldo", reason: "Amplía", description: "Copias en /backups", body: "En /backups." }] } });
  const factura = join(memory, "factura-redondeo.md");
  const text = await readFile(factura, "utf8");
  await writeFile(factura, `${text}\nY se revisa al cierre.\n`);
  await assert.rejects(restoreMemoryImport({ project: data.root, id }), /MEMORY-IMPORT-RESTORE-CONFLICT: factura-redondeo\.md/);
  await writeFile(factura, text);
  assert.equal((await restoreMemoryImport({ project: data.root, id })).status, "restored");
  assert.deepEqual(await folder(memory), before);
  assert.equal((await importClaudeMemory({ project: data.root })).status, "waiting", "deshecho, se puede volver a traer");
});

test("un juicio incompleto o sobre otra nota se rechaza entero y no escribe nada", async (t) => {
  const data = await everyCase(t);
  const { id, to_judge: judge } = await importClaudeMemory({ project: data.root });
  const note = judge.find((entry) => entry.name === "copias").note;
  const before = await folder(join(data.root, ".Nilo", "memory"));
  for (const [item, reason] of [[{ note: 99, decision: "add", reason: "x" }, /no es una nota por juzgar/], [{ note, decision: "borrar", reason: "x" }, /decision es una de/], [{ note, decision: "discard" }, /reason/],
    [{ note, decision: "same", into: "puertos", reason: "x" }, /into es una de/], [{ note, decision: "merge", into: "respaldo", reason: "x" }, /description y body/], [{ note, decision: "contradiction" }, /question/],
    [{ note, decision: "add", name: "respaldo", reason: "x" }, /ya hay una entrada respaldo/], [{ note, decision: "merge", into: "respaldo", reason: "x", description: "Copias", body: `token: ${SECRET}` }, /MEMORY-SENSITIVE/]]) {
    await assert.rejects(finishMemoryImport({ project: data.root, response: { import_id: id, notes: [item] } }), reason);
  }
  assert.deepEqual(await folder(join(data.root, ".Nilo", "memory")), before);
});

test("se buscan en la carpeta de cada cuenta, y una que puede ser de otro proyecto se nombra sin leerla", async (t) => {
  const data = await installed(t);
  await mkdir(join(process.env.NILO_HOME, "accounts"), { recursive: true });
  await writeFile(join(process.env.NILO_HOME, "accounts", "claude@omar.env"), `CLAUDE_CONFIG_DIR=${join(data.parent, "omar")}\n`);
  await put(data.claude(undefined, "omar"), { "tono.md": nota("tono", "Respuestas breves", "Siempre.", "feedback") });
  await mkdir(join(data.parent, "proyecto-rrhh"));
  await put(data.claude(join(data.root, "rrhh")), { "ajena.md": nota("ajena", "De quién es", "No se sabe.") });
  const result = await importClaudeMemory({ project: data.root });
  assert.deepEqual(names(result.added), ["tono"]);
  assert.equal(result.unclear.length, 1);
  assert.ok(!JSON.stringify(result).includes("De quién es"));
});

test("next lo propone una sola vez, tras instalar o tras actualizar, y sólo si hay notas", async (t) => {
  const notes = ({ claude }) => put(claude(), { "tono.md": nota("tono", "Respuestas breves", "Siempre.", "feedback") });
  const proposed = async (root) => {
    const sessionId = await planningSession(root);
    const decide = async () => { const { payload, effects } = await nextDecision({ project: root, sessionId }); await applyNextEffects(root, effects); return payload; };
    return [await decide(), await decide()].map((payload) => payload.memory_import?.command ?? null);
  };
  assert.deepEqual(await proposed((await installed(t)).root), [null, null]);
  assert.deepEqual(await proposed((await installed(t, { before: notes })).root), ["nilo memory:import", null]);
  const old = await installed(t);
  await notes(old);
  const manifest = join(old.root, ".Nilo", "manifest.json");
  const installedManifest = JSON.parse(await readFile(manifest, "utf8"));
  await writeFile(manifest, JSON.stringify({ ...installedManifest, product: { ...installedManifest.product, version: "1.8.0", release_line: "1" } }));
  await applyUpgradePlan(await planUpgrade({ project: old.root }));
  assert.deepEqual(await proposed(old.root), ["nilo memory:import", null]);
});
