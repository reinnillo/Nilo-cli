import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { installedProjects } from "#autonomy/installed-projects";
import { exists, resolveProject } from "#core/paths";
import { render, terminal } from "#core/terminal";
import { VERSION } from "#core/version";
import { humanOutput } from "#cli/human-output";
import { guidedSetup, guidedUpdate } from "#cli/setup";
import { projectsAround, upgradeProject } from "#runtime/self-update";
import "./support/without-agents.mjs";

/** TR6 (1.7.3): instalar y actualizar de una vez; dejarlo antes de confirmar no escribe nada, y un fallo no arrastra a los demás. */
const CLI = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
const [major, minor, patch] = VERSION.split(".").map(Number);
const NEWER = `${major}.${minor}.${patch + 1}`;
const OLDER = "1.0.22";

async function folder(t, name) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-setup-"));
  t.after(() => rm(parent, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const root = join(parent, name); await mkdir(root);
  return { parent, root: await resolveProject(root), env: { ...process.env, NILO_HOME: join(parent, "casa") } };
}

/** El propietario: contesta en orden y guarda lo que ve. Una respuesta de más, o `null`, es Ctrl+C. */
function owner(...answers) {
  const seen = []; const asked = [];
  const ui = terminal({ columns: 100 }, { env: { NO_COLOR: "1", WT_SESSION: "1" } });
  return { seen, asked, terminal: ui, text: () => seen.join("\n"), say: (blocks) => seen.push(render(blocks, ui)), print: (text) => seen.push(text),
    async ask(question) { asked.push(question); const answer = answers.shift(); if (typeof answer !== "string") throw Object.assign(new Error("CANCELLED: lo dejaste"), { code: "CANCELLED" }); return answer; } };
}

const PROVIDERS = [{ id: "claude", label: "Claude Code (terminal)", kind: "cli" }, { id: "codex", label: "Codex (terminal)", kind: "cli" }];
const machine = (more = {}) => async () => ({ providers: PROVIDERS, nodeRequirement: ">=20", node: { state: "available", version: "22.1.0" }, git: { state: "available", version: "2.50" },
  nilo: { state: "available", version: VERSION }, npm: { state: "available" }, claude: { state: "available", version: "3.0.1", session: "credentials-present" }, codex: { state: "missing", session: "unknown" }, ...more });
// El doctor de verdad corre en la primera prueba; en las demás tarda más que todo lo que comprueban.
const deps = (more = {}) => ({ doctor: async () => ({ ok: true, checks: [{ id: "node", status: "PASS", detail: "bien" }] }), inspect: machine(), location: () => ({ kind: "global" }), chat: async () => async () => null, ...more });

test("en una carpeta vacía y en un repositorio con sus instrucciones, acaba instalado, comprobado y con la orden para empezar", async (t) => {
  for (const kind of ["vacia", "repo"]) {
    const { root, env } = await folder(t, kind);
    if (kind === "repo") { spawnSync("git", ["init", "-q"], { cwd: root }); await writeFile(join(root, "CLAUDE.md"), "# Mis reglas de siempre\n"); }
    const ui = owner("s", "");
    const result = await guidedSetup({ ui, env, cwd: root, home: join(root, ".."), ...deps(kind === "repo" ? { doctor: undefined } : {}) });
    assert.equal(result.status, "ready"); assert.equal(result.ok, true, ui.text());
    assert.ok(await exists(join(root, ".Nilo", "config.json")));
    assert.match(ui.text(), /Preparar[\s\S]*para\s+trabajar\s+con\s+Nilo:\s+\d+\s+ficheros\s+nuevos/);
    assert.match(ui.text(), /pídele lo que necesites/);
    assert.match(ui.text(), /Si quieres que antes conozca tu proyecto, empieza por: «Explora este proyecto con Nilo/, "explorar es opcional");
    assert.match(ui.text().replace(/\s+/g, " "), /Nilo está una vez en este equipo\. Para otro proyecto, abre su carpeta y repite nilo setup/);
    if (kind === "repo") assert.match(ui.text(), /CLAUDE\.md se conserva/);
    // Repetirlo no pregunta por nada que ya esté.
    const again = owner();
    assert.equal((await guidedSetup({ ui: again, env, cwd: root, home: join(root, ".."), ...deps() })).status, "ready");
    assert.match(again.text(), /ya trabaja con Nilo/); assert.equal(again.asked.length, 0);
  }
});

test("decir que no, o dejarlo en cualquier pregunta, no escribe ni instala nada", async (t) => {
  const { root, env, parent } = await folder(t, "proyecto");
  const installed = [];
  const bare = deps({ inspect: machine({ nilo: { state: "missing" }, claude: { state: "missing" } }), location: () => ({ kind: "npx" }),
    installCli: async () => installed.push("nilo"), installAgent: async (id) => installed.push(id) });
  // Las preguntas: la carpeta (desde la personal), el agente y la confirmación.
  const all = [root, "1", "s"];
  for (let count = 0; count < all.length; count += 1) await assert.rejects(guidedSetup({ ui: owner(...all.slice(0, count)), env, cwd: parent, home: parent, ...bare }), { code: "CANCELLED" });
  const no = owner(join(parent, "no-esta"), root, "9", "1", "quizá", "n");
  assert.equal((await guidedSetup({ ui: no, env, cwd: parent, home: parent, ...bare })).status, "cancelled");
  assert.match(no.text(), /No encuentro la carpeta/); assert.match(no.text(), /Contesta s o n/); assert.match(no.text(), /No se ha cambiado nada/);
  assert.deepEqual([installed, await readdir(root), await exists(join(parent, "casa"))], [[], [], false]);
});

test("desde npx instala también la orden nilo y el agente que falte; si algo falla dice qué se hizo y al repetir sigue", async (t) => {
  const { root, env } = await folder(t, "proyecto");
  const installed = [];
  const bare = (more) => deps({ inspect: machine({ nilo: { state: "missing" }, claude: { state: "missing" } }), location: () => ({ kind: "npx" }),
    installCli: async () => installed.push("nilo"), installAgent: async (id) => installed.push(id), ...more });
  const failing = owner("2", "s");
  await assert.rejects(guidedSetup({ ui: failing, env, cwd: root, home: "/", ...bare({ installAgent: async () => { throw new Error("npm no pudo terminar"); } }) }),
    (error) => error.code === "SETUP-INCOMPLETE" && /Ya está hecho: Instalar el programa Nilo/.test(error.message) && /npm install -g @openai\/codex/.test(error.message));
  assert.deepEqual(await readdir(root), []);
  const ui = owner("2", "s");
  const result = await guidedSetup({ ui, env, cwd: root, home: "/", ...bare({ accounts: async () => async () => ["claude:trabajo"] }) });
  assert.deepEqual([installed, result.connected], [["nilo", "nilo", "codex"], ["claude:trabajo"]]);
  assert.match(ui.text(), /codex\b/); assert.match(ui.text(), /te pedirá entrar con tu cuenta/);
  // Con la app y la terminal, se empieza en la terminal, que es donde está.
  const both = owner("");
  await guidedSetup({ ui: both, env, cwd: root, home: "/", ...deps({ inspect: machine({ providers: [{ id: "claudeApp", label: "App de Claude", kind: "app" }, ...PROVIDERS], claudeApp: { state: "available", version: null, session: "unverifiable" } }) }) });
  assert.match(both.text(), /claude\b/);
  // Una orden nilo global más nueva no se cambia por la de npx, y dejar las cuentas a medias no deshace lo instalado.
  const newer = await guidedSetup({ ui: owner(), env, cwd: root, home: "/", ...bare({ inspect: machine({ nilo: { state: "available", version: NEWER } }), installCli: async () => assert.fail("no se baja de versión") }) });
  assert.equal(newer.status, "ready");
  await assert.rejects(guidedSetup({ ui: owner(), env, cwd: root, home: "/", ...deps({ inspect: machine({ node: { state: "unsupported", version: "18.0.0" } }) }) }), /SETUP-NODE: .*>=20/);
});

/** Dos proyectos atrasados, uno con agentes trabajando y otro de una versión posterior. */
function updates({ available = true, broken = null } = {}) {
  const calls = [];
  return { calls, accounts: async () => async () => [], chat: async () => async () => null, check: async () => ({ current: VERSION, latest: available ? NEWER : VERSION, update_available: available }),
    install: async () => { calls.push("install"); return { applied: true, installed: NEWER, notes: "## X\n- **El tabulador completa.** Sí.\n" }; },
    around: async (version) => { calls.push(`around ${version}`); return { behind: ["/a", "/b", "/ocupado"].map((root) => ({ root, version: OLDER, apply: `nilo upgrade --project ${root} --apply` })), ahead: [{ root: "/nuevo", version: "9.0.0" }] }; },
    workers: async () => async (root) => (root === "/ocupado" ? [{ role: "developer", target: "pagos/U-003", since: "2026-12-24T10:00:00.000Z" }, { role: null, target: null, since: null }] : []),
    upgrade: async (root) => { calls.push(root); return root === broken ? { status: "failed", detail: "no hay permiso", command: "nilo upgrade" } : { status: "updated" }; } };
}
const states = (result) => Object.fromEntries(result.projects.map((entry) => [entry.root, entry.status]));

test("instalar y actualizar proponen conectar las cuentas, después de lo suyo; con --yes, no", async (t) => {
  const { root, env } = await folder(t, "proyecto");
  const offered = [];
  const accounts = async () => async ({ ui }) => { offered.push(ui.text()); return ["claude:trabajo"]; };
  const result = await guidedSetup({ ui: owner("s"), env, cwd: root, home: "/", ...deps({ accounts }) });
  assert.deepEqual(result.connected, ["claude:trabajo"]); assert.match(offered[0], /Preparo el proyecto/);
  // Con la de verdad, dejarla para luego queda anotado y no se repite.
  assert.deepEqual((await guidedSetup({ ui: owner(""), env, cwd: root, home: "/", ...deps() })).connected, []);
  const quiet = owner(); await guidedSetup({ ui: quiet, env, cwd: root, home: "/", ...deps() }); assert.equal(quiet.asked.length, 0);
  // El módulo se carga antes de que npm cambie esta instalación.
  const run = updates(); const order = [];
  const ui = owner("", "1");
  const updated = await guidedUpdate({ ui, env, ...run, accounts: async () => { order.push(`carga ${run.calls.length}`); return async () => { order.push(`propone ${run.calls.length}`); return ["claude:otra"]; }; } });
  assert.deepEqual([order, updated.connected], [["carga 0", "propone 4"], ["claude:otra"]]);
  const no = updates();
  await guidedUpdate({ ui: owner("n"), env, ...no, accounts: async () => async () => assert.fail("no ha querido actualizar") });
  await guidedUpdate({ yes: true, env, ...updates(), accounts: async () => async () => assert.fail("--yes no pregunta") });
});

test("nilo update instala, pone al día y comprueba todos los proyectos; el fallo de uno no detiene al otro", async () => {
  const run = updates({ broken: "/a" });
  const ui = owner("", "1");
  const result = await guidedUpdate({ ui, env: {}, ...run });
  assert.deepEqual(run.calls, ["install", `around ${NEWER}`, "/a", "/b"]);
  assert.deepEqual(states(result), { "/a": "failed", "/b": "updated", "/ocupado": "skipped", "/nuevo": "skipped" });
  assert.equal(result.failed, true);
  for (const expected of [/El tabulador completa/, /\/ocupado: se salta, 2 agentes trabajan ahora en él \(developer en pagos\/U-003 desde el .+; un agente\)\. El programa ya es Nilo .+ y ejecutes nilo upgrade --project \/ocupado --apply/, /\/nuevo: se salta, lo preparó Nilo 9\.0\.0/, /Hay una versión nueva del programa/, /Tus proyectos/, /no hay permiso/, /con fallos +1/]) assert.match(ui.text().replace(/\s+/g, " "), expected);

  const each = updates();
  assert.deepEqual(states(await guidedUpdate({ ui: owner("s", "2", "n", "s"), env: {}, ...each })), { "/a": "declined", "/b": "updated", "/ocupado": "skipped", "/nuevo": "skipped" });
  const none = updates();
  assert.equal((await guidedUpdate({ ui: owner("n"), env: {}, ...none })).applied, false); assert.deepEqual(none.calls, []);
  // Con la versión al día, los proyectos atrasados se ofrecen igual; con --yes, y sin nadie delante, no pregunta.
  const current = updates({ available: false });
  const quiet = await guidedUpdate({ yes: true, env: {}, ...current });
  assert.deepEqual([current.calls, quiet.failed], [[`around ${VERSION}`, "/a", "/b"], false]);
  await assert.rejects(guidedUpdate({ yes: true, env: { NILO_UNATTENDED: "1" }, ...updates() }), { code: "UPDATE-UNATTENDED" });
});

test("CI1: instalar y actualizar ofrecen el chat al terminar, con su proyecto; con --yes, no", async (t) => {
  const { root, env } = await folder(t, "proyecto");
  const offered = [];
  const chat = async () => async ({ project }) => { offered.push(project); return "telegram"; };
  assert.equal((await guidedSetup({ ui: owner("s"), env, cwd: root, home: "/", ...deps({ accounts: async () => async () => [], chat }) })).chat, "telegram");
  const run = updates({ available: false });
  assert.equal((await guidedUpdate({ ui: owner("1"), env, project: root, ...run, chat })).chat, "telegram");
  assert.deepEqual(offered, [root, root]);
  await guidedUpdate({ yes: true, env, ...updates(), chat: async () => async () => assert.fail("--yes no pregunta") });
  // `init` no pregunta: a una persona le nombra la orden.
  const plan = { root, scm: "git" };
  const result = { created: [], preserved: [], dryRun: false };
  const said = (extra) => humanOutput("init", { plan, result, environment: null, ready: null, ...extra }, owner().terminal);
  assert.match(said({ chat: true }), /nilo chat:connect/);
  assert.doesNotMatch(said({ chat: false }), /chat:connect/);
});

test("un proyecto atrasado de verdad queda al día y comprobado por otro proceso, y uno roto dice por qué", async (t) => {
  const { root, env } = await folder(t, "atrasado");
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Atrasado", scm: "none" }));
  const path = join(root, ".Nilo", "manifest.json");
  const manifest = JSON.parse(await readFile(path, "utf8"));
  await writeFile(path, JSON.stringify({ ...manifest, product: { ...manifest.product, version: "1.7.0" } }, null, 2));
  assert.deepEqual((await projectsAround(VERSION, { project: root, env })).behind.map((entry) => entry.root), [root]);
  assert.deepEqual(await upgradeProject(root, { env }), { status: "updated" });
  assert.deepEqual(await projectsAround(VERSION, { project: root, env }), { behind: [], ahead: [] });
  // Al ponerlo al día queda apuntado: desde otra carpeta y sin hub también se ofrece (CP1, 1.8.0).
  await writeFile(path, JSON.stringify({ ...manifest, product: { ...manifest.product, version: "1.7.0" } }, null, 2));
  assert.deepEqual((await projectsAround(VERSION, { env })).behind.map((entry) => entry.root), [root]);
  assert.ok((await installedProjects()).includes(root), "instalar también lo apunta");
  await writeFile(path, "{ roto");
  const broken = await upgradeProject(root, { env });
  assert.equal(broken.status, "failed"); assert.ok(broken.detail.length > 5); assert.match(broken.command, /nilo upgrade --project/);
});

test("sin una persona delante no hay preguntas: setup lo dice y update --check es el de siempre", async (t) => {
  const { root, env } = await folder(t, "agente");
  const refused = spawnSync(process.execPath, [CLI, "setup"], { cwd: root, env, encoding: "utf8" });
  assert.equal(refused.status, 1); assert.match(refused.stderr, /SETUP-NEEDS-TERMINAL.*nilo init/);
  assert.deepEqual(await readdir(root), []);
});
