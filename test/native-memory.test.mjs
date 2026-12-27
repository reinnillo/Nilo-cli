import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { sessionHook } from "#agents/agents";
import { EXTERNAL_AGENTS } from "#agents/external-catalog";
import { HANDLERS } from "#agents/hooks";
import { claudeMemory } from "#agents/native-memory";
import { claudeFolderOwner, claudeSlug } from "#knowledge/claude-notes";
import { memoryCuration, memoryEntries, recallMemory, searchMemory, showMemory, writeMemory } from "#knowledge/memory";
import { writeDecision } from "#work/reservations";

/**
 * ME1 (1.8.2): Claude y Nilo usan una sola memoria. Claude guarda con sus herramientas en la del proyecto; Nilo
 * comprueba cada nota con las reglas de `memory:add`, venga de donde venga, y la hace suya.
 */
const SECRET = `ghp_${"a1B2".repeat(9)}`;

async function fixture(t, name = "proyecto") {
  const parent = await realpath(await mkdtemp(join(tmpdir(), "nilo-memoria-claude-")));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, name);
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Memoria", scm: "none" }));
  const root = await resolveProject(created);
  const config = join(parent, "claude");
  await mkdir(config);
  // La configuración de la máquina que corre las pruebas no decide aquí.
  return { root, parent, config, env: { ...process.env, CLAUDE_CONFIG_DIR: config, CLAUDE_CODE_DISABLE_AUTO_MEMORY: "" } };
}

const memory = (root, file = "") => join(root, ".Nilo", "memory", file);
const nota = ({ name, description, type = "project", body = "El hecho." }) => `---\nname: ${name}\ndescription: ${description}\nmetadata:\n  type: ${type}\n---\n\n${body}\n`;

function hook(data, handler, input) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [join(data.root, ".Nilo", "hooks", HANDLERS[handler].file)], { cwd: data.root, env: data.env, windowsHide: true });
    let out = "";
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.on("close", () => resolve(out ? JSON.parse(out).hookSpecificOutput : null));
    child.stdin.end(JSON.stringify({ session_id: "S-1", cwd: data.root, ...input }));
  });
}

/** Lo que hace Claude Code con Write: pregunta al gate, escribe si no se le deniega y avisa. */
async function write(data, path, content) {
  const input = { tool_name: "Write", tool_input: { file_path: path, content } };
  const before = await hook(data, "write", { hook_event_name: "PreToolUse", ...input });
  if (before?.permissionDecision === "deny") return { denied: before.permissionDecisionReason };
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, "utf8");
  return { after: (await hook(data, "memory", { hook_event_name: "PostToolUse", ...input }))?.additionalContext ?? null };
}

test("una nota que Claude guarda con Write queda en la memoria de Nilo, buscable y en el índice, sin repetirla", async (t) => {
  const data = await fixture(t);
  const saved = await write(data, memory(data.root, "despliegue-viernes.md"), nota({ name: "despliegue-viernes", description: "Los viernes no se despliega", type: "feedback" }));
  assert.match(saved.after ?? saved.denied, /la nota despliegue-viernes quedó en la memoria/);
  assert.equal((await searchMemory({ project: data.root, query: "viernes despliega" })).results[0].name, "despliegue-viernes");
  const index = await readFile(memory(data.root, "MEMORY.md"), "utf8");
  assert.equal(index.split("\n- despliegue-viernes — ").length - 1, 1, "una sola línea");
  // Reescribirla conserva lo que la entrada sabía y él no repitió.
  await writeFile(join(data.root, "deploy.md"), "# Despliegue\n");
  await writeMemory({ project: data.root, name: "despliegue-viernes", description: "Los viernes no se despliega", type: "feedback", body: "El hecho.", paths: ["deploy.md"], core: true });
  await write(data, memory(data.root, "despliegue-viernes.md"), nota({ name: "despliegue-viernes", description: "Los viernes no se despliega nada", type: "feedback" }));
  const [entry] = await memoryEntries(data.root);
  assert.equal(entry.description, "Los viernes no se despliega nada");
  assert.equal(entry.sources.length, 1);
  assert.equal(entry.core, true);
  // El índice lo rehace Nilo: lo que se añade a mano no se conserva.
  const edited = await write(data, memory(data.root, "MEMORY.md"), `${index}\n- [Inventada](inventada.md) — no existe\n`);
  assert.match(edited.after, /lo rehace Nilo/);
  assert.doesNotMatch(await readFile(memory(data.root, "MEMORY.md"), "utf8"), /inventada/);
});

test("lo que memory:add rechaza se le rechaza a Claude, con lo que le falta, y no llega a escribirse", async (t) => {
  const data = await fixture(t);
  await writeMemory({ project: data.root, name: "puertos", description: "El panel usa el puerto 4100", body: "Sí." });
  const cases = [
    ["llave.md", nota({ name: "llave", description: "La llave de GitHub", body: `Es ${SECRET}` }), /MEMORY-SENSITIVE/],
    ["otra.md", nota({ name: "otra", description: "El panel usa el puerto 4100" }), /MEMORY-DUPLICATE.*puertos/],
    ["puertos-2.md", nota({ name: "puertos", description: "Otra cosa" }), /puertos\.md: actualiza esa/],
    ["suelta.md", "Un texto sin nada delante.\n", /name, description/],
  ];
  const results = await Promise.all(cases.map(([file, text]) => write(data, memory(data.root, file), text)));
  for (const [index, [file, , reason]] of cases.entries()) {
    assert.match(results[index].denied ?? "", reason, file);
    assert.equal(existsSync(memory(data.root, file)), false, file);
    assert.ok(!results[index].denied.includes(SECRET));
  }
  // Edit se juzga por cómo queda el fichero, y Codex, sin contenido que mirar, sigue con su comando.
  const edit = await writeDecision(data.root, ".Nilo/memory/puertos.md", { tool: { name: "Edit", input: { old_string: "Sí.", new_string: SECRET } } });
  assert.equal(edit.decision, "deny");
  assert.match((await writeDecision(data.root, ".Nilo/memory/puertos.md")).reason, /nilo memory:add/);
});

test("una nota con un secreto que llega por Bash no se entrega de ninguna forma hasta que se le quita", async (t) => {
  const data = await fixture(t);
  await writeMemory({ project: data.root, name: "servidor", type: "feedback", description: "El servidor de pruebas está en Fly", body: "Sí." });
  await writeFile(memory(data.root, "acceso-fly.md"), nota({ name: "acceso-fly", description: "Acceso al servidor de Fly", type: "feedback", body: `Token ${SECRET}` }));
  const opened = await sessionHook({ project: data.root, host: "codex", env: data.env, checkUpdates: () => {}, input: { session_id: "S-BASH" } });
  assert.match(opened.hookSpecificOutput.additionalContext, /servidor/);
  assert.doesNotMatch(opened.hookSpecificOutput.additionalContext, /acceso-fly/);
  assert.doesNotMatch(await readFile(memory(data.root, "MEMORY.md"), "utf8"), /acceso-fly/);
  assert.deepEqual((await searchMemory({ project: data.root, query: "servidor Fly" })).results.map((entry) => entry.name), ["servidor"]);
  assert.doesNotMatch(JSON.stringify(await recallMemory(data.root, { query: "acceso al servidor de Fly" })), /acceso-fly/);
  await assert.rejects(showMemory({ project: data.root, names: ["acceso-fly"] }), /MEMORY-SENSITIVE/);
  const curation = await memoryCuration(data.root, { scanChanged: false });
  assert.deepEqual(curation.withheld, ["acceso-fly.md"]);
  assert.match(JSON.stringify(curation), /quitar el secreto/);
  assert.ok(!JSON.stringify(curation).includes(SECRET));
  await writeFile(memory(data.root, "acceso-fly.md"), nota({ name: "acceso-fly", description: "Acceso al servidor de Fly", type: "feedback", body: "El token está en el gestor." }));
  assert.equal((await searchMemory({ project: data.root, query: "acceso Fly" })).results[0].name, "acceso-fly");
});

test("una escritura en la carpeta antigua de Claude se guarda en la del proyecto y se le dice; la de otro proyecto sigue fuera", async (t) => {
  const data = await fixture(t);
  await mkdir(join(data.root, "web"));
  const folder = (path) => join(data.config, "projects", claudeSlug(path), "memory");
  for (const [path, name] of [[data.root, "desde-la-raiz"], [join(data.root, "web"), "desde-web"]]) {
    const result = await write(data, join(folder(path), `${name}.md`), nota({ name, description: `Nota ${name}` }));
    assert.match(result.denied, new RegExp(`ya está guardada en \\.Nilo/memory/${name}\\.md`));
    assert.doesNotMatch(result.denied, /WRITE-OUTSIDE-PROJECT/);
    assert.ok(existsSync(memory(data.root, `${name}.md`)));
  }
  const again = await write(data, join(folder(data.root), "desde-web.md"), nota({ name: "desde-web", description: "Nota distinta" }));
  assert.match(again.denied, /ya hay una entrada desde-web/, "no pisa lo que ya había");
  const foreign = await write(data, join(folder(join(data.parent, "ajeno")), "x.md"), nota({ name: "x", description: "De otro" }));
  assert.match(foreign.denied, /WRITE-OUTSIDE-PROJECT/);
  assert.deepEqual(await readdir(data.config), [], "allí no se escribió nada");
});

test("una carpeta de Claude cuyo nombre vale para dos rutas no se toma por propia salvo que sus sesiones lo digan", async (t) => {
  const data = await fixture(t, "web");
  await mkdir(join(data.root, "api"));
  const slug = claudeSlug(join(data.root, "api"));
  const projects = join(data.config, "projects");
  assert.equal((await claudeFolderOwner(data.root, slug, projects)).own, true);
  await mkdir(join(data.parent, "web-api"));
  assert.equal((await claudeFolderOwner(data.root, slug, projects)).own, null);
  await mkdir(join(projects, slug), { recursive: true });
  for (const [cwd, own] of [[join(data.parent, "web-api"), false], [join(data.root, "api"), true]]) {
    await writeFile(join(projects, slug, "sesion.jsonl"), `${JSON.stringify({ type: "user", cwd })}\n`);
    assert.equal((await claudeFolderOwner(data.root, slug, projects)).own, own, cwd);
  }
  assert.equal((await claudeFolderOwner(data.root, claudeSlug(data.parent), projects)).own, false);
});

test("el índice le llega a Claude una vez: por su memoria, o por el hook si el propietario la apagó", async (t) => {
  const data = await fixture(t);
  await writeMemory({ project: data.root, name: "tono", type: "feedback", description: "Respuestas breves", body: "Sí." });
  const open = async (session, env, host = "claude") => (await sessionHook({ project: data.root, host, env, checkUpdates: () => {}, input: { session_id: session } })).hookSpecificOutput.additionalContext;
  assert.doesNotMatch(await open("S-A", data.env), /Respuestas breves/);
  assert.match(await open("S-B", data.env, "codex"), /Respuestas breves/);
  assert.match(await open("S-C", { ...data.env, CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" }), /Respuestas breves/);
  await writeFile(join(data.config, "settings.json"), JSON.stringify({ autoMemoryEnabled: false }));
  assert.match(await open("S-D", data.env), /Respuestas breves/);
  assert.deepEqual(await claudeMemory(data.root, data.env), { active: false, directed: true, off: true });
  // Un rol en su propia sesión ya trae la memoria en el encargo.
  assert.deepEqual(EXTERNAL_AGENTS.claude.roleRuns.settings, { autoMemoryEnabled: false });
});
