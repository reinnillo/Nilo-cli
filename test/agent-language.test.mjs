import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { agentLanguage } from "#core/language";
import { proyecto, UNIT } from "./support/code-cycle.mjs";
import { spanishIn } from "./support/texts.mjs";
import "./support/without-agents.mjs";

/**
 * EN2 (1.8.0): a los agentes se les habla en un solo idioma, inglés, aunque el propietario lea Nilo en español. Las
 * demás pruebas miran los textos en español, que es donde se escriben.
 */
const CLI = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));

test("plantillas, guías, avisos y esquemas están sólo en inglés", async () => {
  assert.equal(agentLanguage({}), "en");
  const templates = fileURLToPath(new URL("../templates", import.meta.url));
  for (const entry of (await readdir(templates, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile())) {
    const text = await readFile(join(entry.parentPath, entry.name), "utf8");
    // Los comentarios del código son de quien mantiene Nilo; un bloque de código lleva datos.
    const said = entry.name.endsWith(".mjs") ? text.replace(/^\s*(?:\/\/|\/?\*).*$|\/\*.*?\*\//gm, "") : text.replace(/```[\s\S]*?```/g, "");
    assert.deepEqual(spanishIn(said), [], entry.name);
  }
});

test("con el propietario en español, lo instalado y lo que un agente recibe va en inglés, y a él se le habla en el suyo", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-agent-language-"));
  t.after(() => rm(parent, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const root = await proyecto(parent, "shop");
  const env = { ...process.env, NILO_HOME: join(parent, "home"), NILO_LANG: "es", NO_COLOR: "1" };
  delete env.NILO_AGENT_LANG;
  const nilo = (args, extra = { NILO_AGENT: "1" }) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [CLI, ...args, "--project", root], { cwd: root, encoding: "utf8", env: { ...env, ...extra } });
    return { status, text: stdout + stderr };
  };
  // El nombre del proyecto y lo que se planificó los escribió una persona o una prueba.
  const own = (text) => spanishIn(text.replaceAll("Hasta DONE", "Shop").split("\n").filter((line) => !/"(?:goal|title|purpose|release|question|summary|scope|outcome|exit_criteria)":/.test(line)).join("\n"));
  // La prueba instaló en español, y lo que ya dice Nilo en otro idioma no se reescribe (ID1, 1.8.5): se quita para que lo escriba esta orden.
  for (const path of ["AGENTS.md", ".Nilo/ROLES.md", ".Nilo/ownership.json", ".Nilo/roles", ".Nilo/prompts", ".claude/agents"]) await rm(join(root, path), { recursive: true, force: true });
  const upgraded = nilo(["upgrade", "--apply"]);
  assert.equal(upgraded.status, 0, upgraded.text);
  for (const path of ["AGENTS.md", ".Nilo/ROLES.md", ".Nilo/UPGRADES.md", ".Nilo/ownership.json", ".Nilo/roles/catalog.json", ...(await readdir(join(root, ".Nilo", "prompts"))).map((name) => `.Nilo/prompts/${name}`)]) {
    assert.deepEqual(own(await readFile(join(root, path), "utf8")), [], path);
  }
  for (const args of [["next"], ["doctor"], ["guide", "planning"], ["help", "claim"], ["brief", "--role", "developer", "--id", UNIT], ["claim", "--id", "NO-EXISTE", "--owner", "x", "--role", "developer"], ["validate"]]) {
    assert.deepEqual(own(nilo(args).text), [], args.join(" "));
  }
  assert.match(nilo(["help", "claim"], {}).text, /nilo claim/);

  // Lo que se escribe para un agente es lo mismo lo escriba quien lo escriba: si no, uno desharía lo del otro sin fin.
  const profiles = join(root, ".claude", "agents");
  const written = async () => Object.fromEntries(await Promise.all((await readdir(profiles)).map(async (name) => [name, await readFile(join(profiles, name), "utf8")])));
  const before = await written();
  assert.ok(Object.keys(before).length);
  assert.deepEqual(own(Object.values(before).join("\n")), []);
  assert.match(nilo(["doctor"], {}).text, /PASS agent-integration/, "al propietario no se le dice que está desfasado");
  assert.equal(nilo(["agents:integration", "--apply"], {}).status, 0);
  assert.deepEqual(await written(), before);
});
