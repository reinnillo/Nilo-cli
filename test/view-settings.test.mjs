import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { exists, resolveProject } from "#core/paths";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { accountEnvironmentPath, writeMachine } from "#autonomy/machine";
import { setResume } from "#autonomy/resume-store";
import { ACTIONS } from "#view/actions";
import { projectView } from "#view/project-view";
import { ownerSettings } from "#view/settings";
import { fakeClis } from "./support/fake-cli.mjs";
import { addAuthorizedWorkItem } from "./support/planning.mjs";
import { pageView } from "./support/view-page.mjs";

/**
 * Decidir desde la página (IW4, 1.8.0): cada botón deja el equipo y el proyecto
 * igual que su orden en la terminal, y dice antes a qué afecta.
 */

const bin = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
const system = { run: () => ({ status: 0, stdout: "", stderr: "" }) };

async function scene(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-ajustes-"));
  t.after(() => rm(parent, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const fake = await fakeClis(parent, ["claude", "codex"]);
  const env = { ...fake.env, NILO_HOME: join(parent, "nilo-home"), HOME: join(parent, "home"), USERPROFILE: join(parent, "home") };
  for (const key of ["NILO_ACCOUNT_CLAUDE", "NILO_ACCOUNT_CODEX", "NILO_UNATTENDED", "NILO_EXTERNAL_RUN", "NILO_CHAT", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CONFIG_DIR", "CODEX_HOME"]) delete env[key];
  await mkdir(env.HOME, { recursive: true });
  const project = async (name) => {
    await mkdir(join(parent, name));
    const root = await resolveProject(join(parent, name));
    await applyInstallPlan(await buildInstallPlan({ project: root, name, scm: "none" }));
    return root;
  };
  const [root, other] = [await project("tienda"), await project("almacen")];
  for (const [id, title] of [["carrito", "Carrito"], ["pagos", "Pagos"]]) {
    await addAuthorizedWorkItem({ project: root, initiativeId: id, stream: { id: `parte-${id}`, title }, goal: `Documentar ${id}`, kind: "general", assignedRole: "orchestrator", phaseTitle: "Análisis", phaseKind: "planeacion", blockTitle: "Bloque", risk: "low", readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["ok"], tests: ["node --version"] });
  }
  for (const name of ["casa", "trabajo"]) {
    const path = accountEnvironmentPath(`claude:${name}`, env);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, `CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-${name}-${"x".repeat(80)}\n`);
  }
  await writeMachine({ type: "pc", principal: { claude: "casa" }, projects: [{ root, account: "claude:casa" }, { root: other, account: "claude:casa" }] }, env);
  const nilo = (...args) => {
    const run = spawnSync(process.execPath, [bin, ...args], { encoding: "utf8", env, cwd: root, timeout: 120_000 });
    assert.equal(run.status, 0, `${args.join(" ")}: ${run.stderr}${run.stdout}`);
    return JSON.parse(run.stdout);
  };
  return { parent, env, root, other, nilo, act: (name, data = {}) => ACTIONS[name]({ root, env, system, chat: { session: null }, browser: { id: "b" } }, data) };
}

/** Lo que queda guardado en el proyecto y en el equipo, sin la hora ni lo que sólo es registro. */
async function saved(parent, directories) {
  const found = {};
  const walk = async (path) => {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const here = join(path, entry.name);
      if (entry.isDirectory()) { if (!/^(?:locks|runtime|journal|objects|snapshots|providers|limits)$/.test(entry.name)) await walk(here); continue; }
      if (/diary|journal|\.log$/.test(entry.name)) continue;
      found[here.slice(parent.length)] = (await readFile(here, "utf8")).replace(/"\d{4}-\d\d-\d\dT[\d:.]+Z"/g, '"HORA"').replace(/"(?:sha256|hash|digest|revision|diary)":\s*"?[\w:]+"?/g, '"huella"');
    }
  };
  for (const directory of directories) if (await exists(directory)) await walk(directory);
  return found;
}

test("cada botón deja lo mismo que su orden en la terminal", async (t) => {
  const { parent, env, root, act, nilo } = await scene(t);
  const places = [join(root, ".Nilo"), env.NILO_HOME];
  const stream = (await projectView(root)).work.initiatives.find((entry) => entry.id === "carrito").stream;
  assert.ok(stream, "la página sabe a qué frente pertenece cada parte");
  /** Lo hace la página, se deshace copiando lo de antes, y lo hace la orden: el mismo resultado. */
  const same = async (name, data, args, viaCommand = () => nilo(...args)) => {
    const backup = join(parent, "antes");
    for (const [index, place] of places.entries()) await cp(place, join(backup, String(index)), { recursive: true });
    const before = await saved(parent, places);
    await act(name, data);
    const page = await saved(parent, places);
    assert.notDeepEqual(page, before, `${name} cambia algo`);
    for (const [index, place] of places.entries()) { await rm(place, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); await cp(join(backup, String(index)), place, { recursive: true }); }
    await rm(backup, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    await viaCommand();
    assert.deepEqual(page, await saved(parent, places), `${name} deja lo mismo que nilo ${args.join(" ")}`);
  };
  await same("stream:pause", { stream }, ["stream:pause", "--stream", stream]);
  await same("stream:resume", { stream }, ["stream:resume", "--stream", stream]);
  await same("autonomy:on", { initiatives: ["pagos", "carrito"] }, ["autonomy:on", "--initiatives", "pagos,carrito"]);
  await same("autonomy:off", {}, ["autonomy:off"]);
  await same("autonomy:inspect", { on: true }, ["autonomy:inspect:on"]);
  await same("autonomy:inspect", { on: false }, ["autonomy:inspect:off"]);
  // El temporizador del sistema no se toca en una prueba: aquí, la función que corre su orden.
  await same("resume", { on: true }, ["resume:on"], () => setResume({ project: root, enabled: true, env, ...system }));
  await same("resume", { on: false }, ["resume:off"], () => setResume({ project: root, enabled: false, env, ...system }));
  await same("chat:project", { open: true }, ["chat:project", "--allow"]);
  await same("chat:project", { open: false }, ["chat:project", "--deny"]);
  await same("chat:notify", { only: ["questions"], brief: true }, ["chat:notify", "--only", "questions", "--brief"]);
  await same("account:use", { account: "claude:trabajo", everywhere: false }, ["account:use", "trabajo", "--project", root]);
  await same("account:use", { account: "claude:trabajo", everywhere: true }, ["account:use", "trabajo"]);
  await same("account:share", { accounts: ["claude:casa", "claude:trabajo"] }, ["account:share", "claude:casa", "claude:trabajo"]);
  await same("account:share", { accounts: [] }, ["account:share", "--off"]);
});

test("lo que afecta a otros proyectos se mira antes sin cambiar nada, y lo que falta o no se puede se dice en palabras simples", async (t) => {
  const { parent, env, root, other, act } = await scene(t);
  const places = [join(root, ".Nilo"), env.NILO_HOME];
  const before = await saved(parent, places);
  assert.deepEqual((await act("account:use", { account: "claude:trabajo", everywhere: true, preview: true })).changed.map((entry) => entry.root).sort(), [root, other].sort());
  assert.match((await act("account:share", { accounts: ["claude:casa", "claude:trabajo"], preview: true })).warnings.join(" "), /Si una de tus cuentas de Claude se agota/);
  assert.equal((await act("autonomy:on", { initiatives: ["carrito"], preview: true })).status, "dry-run");
  for (const [name, data, message] of [["stream:pause", {}, /Falta qué pausar/], ["stream:pause", { stream: "nada" }, /no hay frente nada/], ["autonomy:on", { initiatives: "carrito" }, /Falta elegir/], ["autonomy:on", { initiatives: ["ausente"] }, /no es una initiative viva/],
    ["resume", {}, /Falta decir/], ["chat:project", { open: "sí" }, /Falta decir/], ["chat:notify", { only: ["todo"], brief: false }, /no es un aviso/], ["account:use", { account: "claude:nadie", everywhere: false }, /no hay ninguna cuenta/], ["account:use", { account: "claude:casa" }, /Falta decir/]]) {
    await assert.rejects(async () => act(name, data), message, name);
  }
  assert.deepEqual(await saved(parent, places), before);
});

test("los ajustes salen por nombre, sin rutas de otros proyectos ni nada con que entrar, y no van en lo que se comparte", async (t) => {
  const { env, root, other, act } = await scene(t);
  await act("chat:project", { open: true });
  const settings = await ownerSettings(root, { env });
  const text = JSON.stringify(settings);
  assert.ok(!text.includes(JSON.stringify(other).slice(1, -1)) && !text.includes("sk-ant") && !text.includes(JSON.stringify(env.NILO_HOME).slice(1, -1)));
  assert.deepEqual([settings.unattended.registered, settings.unattended.active, settings.chat.open, settings.chat.others, settings.share], [true, false, true, [], []]);
  const home = settings.accounts.find((entry) => entry.account === "claude:casa");
  assert.deepEqual([home.connected, home.principal, home.here, home.projects], [true, true, true, ["almacen"]]);
  assert.ok(!/accounts|unattended/.test(Object.keys(await projectView(root)).join()));
});

const rest = () => new Promise((resolve) => { setTimeout(resolve, 0); });

test("la página dice a qué afecta antes de cambiar nada, y sin permiso o en la copia no enseña ningún ajuste", async (t) => {
  const { env, root, act } = await scene(t);
  const view = await projectView(root);
  const page = await pageView("settings.js", "SettingsView");
  const settings = async () => { page.acting.settings.value = await ownerSettings(root, { env }); page.acting.settings.at = Date.now(); };
  assert.match(page(view), /Esto es una copia/);
  Object.assign(page.acting, { live: true, authorized: false });
  assert.match(page(view), /data-form="pair"/); assert.doesNotMatch(page(view), /data-do="ask"/);
  page.acting.authorized = true;
  await settings();
  assert.match(page(view, { past: true }), /Estás viendo el pasado/);
  let shown = page(view);
  for (const text of [/Elige en qué/, /Conectar Telegram/, /Claude · trabajo/, /También en almacen/, /Usar en todo/]) assert.match(shown, text);
  assert.doesNotMatch(shown, /undefined|null|\[object/);
  // Lo que manda la página, contestado por la acción de verdad.
  const sent = [];
  const fetched = globalThis.fetch;
  t.after(() => { globalThis.fetch = fetched; });
  globalThis.fetch = async (url, { body }) => {
    const name = url.replace("/api/act/", ""); const data = JSON.parse(body);
    if (name !== "settings") sent.push([name, data]);
    return { ok: true, json: async () => ({ ok: true, result: await act(name, data) }) };
  };
  const ctx = { view, repaint: () => { shown = page(view); } };
  const press = (kind, key, value = "") => page.view.act(kind, key, value, ctx);
  await press("ask", "autonomy:on");
  assert.match(shown, /Marca al menos una/); assert.equal(sent.length, 0);
  await press("mark", "autonomy:on", "pagos"); await press("mark", "autonomy:on", "carrito");
  await press("ask", "autonomy:on");
  assert.match(shown, /trabajará sin ti en <b>[^<]*<\/b>, después en <b>[^<]*<\/b>/); assert.match(shown, /Puede gastar todo el cupo/);
  assert.deepEqual(sent, [["autonomy:on", { initiatives: ["pagos", "carrito"], preview: true }]]);
  await press("back", "autonomy:on");
  assert.equal((await ownerSettings(root, { env })).unattended.active, false, "leerlo no lo enciende");
  await press("ask", "account:all/claude:trabajo");
  assert.match(shown, /Afecta a este y a tus otros proyectos/); assert.match(shown, /<b>almacen<\/b>/);
  await press("send", "account:all/claude:trabajo");
  await settings(); await rest();
  assert.equal((await ownerSettings(root, { env })).accounts.find((entry) => entry.account === "claude:trabajo").principal, true);
  // Una parte del trabajo se pausa desde donde se ve.
  const work = await pageView("work.js", "WorkView");
  const ctxWork = { view, activity: [], route: { params: new URLSearchParams() } };
  assert.doesNotMatch(work(view, { route: ctxWork.route }), /Pausar/);
  Object.assign(work.acting, { live: true, authorized: true });
  assert.equal(work(view, { route: ctxWork.route }).match(/>Pausar</g).length, 2);
});
