import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spanishIn } from "./support/texts.mjs";
import "./support/without-agents.mjs";

/**
 * EN1 (1.8.0): en un equipo en inglés, instalar, mirar la salud, pedir ayuda, el paso siguiente y la página no enseñan
 * español. Va en su propio fichero porque el idioma se decide al cargar Nilo.
 */
process.env.NILO_LANG = "en";
const { AGENT_MARKS } = await import("#core/language");
for (const mark of AGENT_MARKS) delete process.env[mark];
const { render, terminal } = await import("#core/terminal");
const { VERSION } = await import("#core/version");
const { humanOutput } = await import("#cli/human-output");
const { guidedSetup } = await import("#cli/setup");
const { resolveProject } = await import("#core/paths");
const { doctor } = await import("#validation/doctor");
const { nextAction } = await import("#work/next");
const { COMMAND_GROUPS, helpFor, shortHelp } = await import("#cli/help");
const { helpText } = await import("#cli/usage");
const { renderShell, uiBundle } = await import("#view/bundle");

const CLI = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));

async function project(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-english-"));
  t.after(() => rm(parent, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const root = join(parent, "shop"); await mkdir(root);
  return { parent, root: await resolveProject(root), env: { ...process.env, NILO_HOME: join(parent, "home") } };
}
const ui = terminal({ columns: 100 }, { env: { NO_COLOR: "1", WT_SESSION: "1" } });
const show = (command, value) => humanOutput(command, value, ui);

test("instalar en una carpeta vacía, la salud y el paso siguiente", async (t) => {
  const { root, parent, env } = await project(t);
  const seen = []; const asked = []; const answers = ["y", ""];
  const owner = { terminal: ui, say: (blocks) => seen.push(render(blocks, ui)), print: (text) => seen.push(text), ask: async (question) => { asked.push(question); return answers.shift() ?? ""; } };
  const providers = [{ id: "claude", label: "Claude Code (terminal)", kind: "cli" }, { id: "codex", label: "Codex (terminal)", kind: "cli" }];
  const result = await guidedSetup({ ui: owner, env, cwd: root, home: parent, location: () => ({ kind: "global" }), chat: async () => async () => null,
    inspect: async () => ({ providers, nodeRequirement: ">=20", node: { state: "available", version: "22.1.0" }, git: { state: "available", version: "2.50" },
      nilo: { state: "available", version: VERSION }, npm: { state: "available" }, claude: { state: "available", version: "3.0.1", session: "credentials-present" }, codex: { state: "missing", session: "unknown" } }) });
  assert.equal(result.status, "ready");
  const text = [...seen, ...asked].join("\n");
  assert.match(text, /Open your agent and ask it for what you need/);
  assert.deepEqual(spanishIn(text), []);

  const health = await doctor(root);
  assert.deepEqual(spanishIn(show("doctor", health)), [], "doctor");
  assert.deepEqual(spanishIn(show("next", await nextAction({ project: root }))), [], "next");
});

test("la ayuda corta, la completa y la de cada grupo y orden", () => {
  assert.deepEqual(spanishIn(shortHelp()), [], "la corta");
  assert.deepEqual(spanishIn(helpText()), [], "la completa");
  for (const topic of [...Object.keys(COMMAND_GROUPS), ...Object.values(COMMAND_GROUPS).flat()]) {
    const found = helpFor(topic);
    if (found) assert.deepEqual(spanishIn(typeof found === "string" ? found : render(found, ui)), [], topic);
  }
});

test("la página sale en inglés desde el primer momento", async () => {
  const shell = await renderShell({ title: "shop" });
  assert.match(shell, /<html lang="en"/);
  assert.deepEqual(spanishIn(shell.replace(/<(script|style)[\s\S]*?<\/\1>/g, "").replace(/<[^>]*>/g, "\n")), []);
  assert.match(JSON.stringify(await uiBundle()), /Working now|Work/);
});

test("un error conserva su código de salida y su nombre en los dos idiomas, y a un agente se le dice siempre lo mismo", () => {
  const nilo = (args, more = {}) => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env: { ...process.env, ...more } });
  const missing = join(tmpdir(), "nilo-no-existe");
  for (const args of [["no-existe"], ["brief"], ["work:add", "--no-existe"], ["doctor", "--project", missing], ["language", "fr"]]) {
    const [spanish, english] = ["es", "en"].map((language) => nilo(args, { NILO_LANG: language }));
    assert.equal(english.status, spanish.status, args.join(" ")); assert.notEqual(english.status, 0, args.join(" "));
    assert.equal(/^[A-Z]+(?:-[A-Z]+)+/.exec(english.stderr)?.[0], /^[A-Z]+(?:-[A-Z]+)+/.exec(spanish.stderr)?.[0], args.join(" "));
    assert.notEqual(english.stderr, spanish.stderr, `${args.join(" ")}: a una persona, en su idioma`);
    const [one, other] = ["es", "en"].map((language) => nilo(args, { NILO_LANG: language, NILO_AGENT: "1" }));
    assert.equal(one.stderr + one.stdout, other.stderr + other.stdout, `${args.join(" ")}: al agente, igual`);
  }
});

test("las órdenes del chat se enseñan en inglés y se entienden en los dos idiomas", async () => {
  const { Desk, ORDERS } = await import("#chat/commands");
  assert.deepEqual(Object.keys(ORDERS), ["/new", "/project", "/account", "/stop", "/continue", "/terminal", "/status", "/help"]);
  for (const name of ["/stop", "/parar"]) {
    const said = [];
    const desk = new Desk({ outbox: { capabilities: {}, adapter: {}, connection: {}, state: { threads: {}, active: null }, env: {}, save: async () => {}, say: (_thread, text) => said.push(text) } });
    await desk.order({ name, rest: "" }, { thread: null });
    assert.deepEqual(said, ["Nothing is running here."]);
  }
});
