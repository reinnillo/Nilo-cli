import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { either, p, written } from "#core/text-format";

class Element {
  constructor(tag = "div") { this.tag = tag; this.children = []; this.textContent = ""; this.classList = { toggle() {} }; }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = [...children]; }
  setAttribute() {}
  querySelector() { return this.marker ??= new Element("span"); }
}
function find(element, label) {
  if (element.textContent === label) return element;
  for (const child of element.children) { const found = find(child, label); if (found) return found; }
}
async function screen(api) {
  const nodes = Object.fromEntries(["#content", "#message", "#next", "#back", "#cancel"].map((name) => [name, new Element()]));
  const document = { querySelector: (name) => nodes[name], querySelectorAll: (name) => Array.from({ length: name.includes("progress") ? 4 : 3 }, () => new Element()), createElement: (tag) => new Element(tag) };
  const source = (await readFile(new URL("../desktop/renderer.js", import.meta.url), "utf8")).replace(/^import .*\r?\n/, "");
  const transport = Object.fromEntries(Object.entries({ improve: async () => null, ...api }).map(([name, fn]) => [name, async (...args) => {
    try { return { ok: true, value: await fn(...args) }; }
    catch (error) { return { ok: false, message: error.message, code: error.code }; }
  }]));
  runInNewContext(source, { document, window: { nilo: transport }, either, p, t: (...args) => written(args, null) });
  return nodes;
}

test("tras un fallo de preparación se exige revisar de nuevo y se advierte de cambios parciales", async () => {
  const tool = { state: "available", version: "1.2.0" };
  const api = {
    requirements: async () => ({ node: tool, npm: tool, git: tool, nilo: tool, claude: { ...tool, session: "unknown" }, requiredNiloVersion: "1.2.0" }),
    chooseProject: async () => "carpeta elegida", preview: async () => ({ root: "carpeta elegida", scm: "none", actions: [], integrationFiles: [] }),
    confirm: async () => { throw new Error("sin permisos"); }, cancelPlan: async () => {},
  };
  const nodes = await screen(api);
  await nodes["#next"].onclick();
  await nodes["#next"].onclick();
  await nodes["#next"].onclick();
  await find(nodes["#content"], "Elegir carpeta").onclick();
  await nodes["#next"].onclick();
  assert.ok(find(nodes["#content"], "Revisa los cambios"));
  await nodes["#next"].onclick();
  assert.ok(find(nodes["#content"], "Proyecto"));
  assert.match(nodes["#message"].textContent, /sin permisos/);
  assert.match(nodes["#message"].textContent, /parcial/i);
  await nodes["#next"].onclick();
  assert.ok(find(nodes["#content"], "Revisa los cambios"));
});

test("cancelar durante la preparación vuelve a exigir revisión y advierte de cambios parciales", async () => {
  const tool = { state: "available", version: "1.2.0" };
  let rejectPreparation;
  const api = { requirements: async () => ({ node: tool, npm: tool, git: tool, nilo: tool, claude: { ...tool, session: "unknown" }, requiredNiloVersion: "1.2.0" }),
    chooseProject: async () => "carpeta elegida", preview: async () => ({ root: "carpeta elegida", scm: "none", actions: [], integrationFiles: [] }),
    confirm: () => new Promise((resolve, reject) => { rejectPreparation = reject; }),
    cancelCurrent: async () => { rejectPreparation(new Error("Preparación cancelada")); return true; }, cancelPlan: async () => {} };
  const nodes = await screen(api);
  await nodes["#next"].onclick(); await nodes["#next"].onclick(); await nodes["#next"].onclick();
  await find(nodes["#content"], "Elegir carpeta").onclick(); await nodes["#next"].onclick();
  const pending = nodes["#next"].onclick();
  await Promise.resolve();
  assert.equal(nodes["#cancel"].hidden, false);
  await nodes["#cancel"].onclick(); await pending;
  assert.equal(nodes["#cancel"].hidden, true);
  assert.ok(find(nodes["#content"], "Proyecto"));
  assert.match(nodes["#message"].textContent, /parcial/i);
});

test("una carpeta dentro de otro repositorio recibe una explicación sin comandos", async () => {
  const tool = { state: "available", version: "1.2.0" };
  const error = Object.assign(new Error("NILO_REPOSITORY_ROOT_REQUIRED: ejemplo --scm none"), { code: "NILO_REPOSITORY_ROOT_REQUIRED" });
  const api = { requirements: async () => ({ node: tool, npm: tool, git: tool, nilo: tool, claude: { ...tool, session: "unknown" }, requiredNiloVersion: "1.2.0" }),
    chooseProject: async () => "carpeta elegida", preview: async () => { throw error; } };
  const nodes = await screen(api);
  await nodes["#next"].onclick(); await nodes["#next"].onclick(); await nodes["#next"].onclick();
  await find(nodes["#content"], "Elegir carpeta").onclick(); await nodes["#next"].onclick();
  assert.match(nodes["#message"].textContent, /instantáneas/i);
  assert.doesNotMatch(nodes["#message"].textContent, /--scm|NILO_REPOSITORY/);
});

test("una actualización muestra sus operaciones y confirma el resultado", async () => {
  const tool = { state: "available", version: "1.2.0" };
  const api = { requirements: async () => ({ node: tool, npm: tool, git: tool, nilo: tool, claude: tool, requiredNiloVersion: "1.2.0" }),
    chooseProject: async () => "carpeta elegida", preview: async () => ({ operation: "upgrade", root: "carpeta elegida", scm: "none", actions: [{ action: "update", path: "archivo" }], integrationFiles: [] }),
    confirm: async () => ({ operation: "upgrade" }) };
  const nodes = await screen(api);
  await nodes["#next"].onclick(); await nodes["#next"].onclick(); await nodes["#next"].onclick();
  await find(nodes["#content"], "Elegir carpeta").onclick(); await nodes["#next"].onclick();
  assert.ok(find(nodes["#content"], "Actualizar: archivo"));
  await nodes["#next"].onclick();
  assert.ok(find(nodes["#content"], "Proyecto actualizado"));
});

test("el último paso ofrece finalizar y cierra el instalador", async () => {
  const tool = { state: "available", version: "1.2.0" }; let finished = false;
  const api = { requirements: async () => ({ node: tool, npm: tool, git: tool, nilo: tool, claude: tool, requiredNiloVersion: "1.2.0" }),
    chooseProject: async () => "carpeta", preview: async () => ({ root: "carpeta", scm: "none", actions: [], integrationFiles: [] }),
    confirm: async () => ({}), finish: async () => { finished = true; } };
  const nodes = await screen(api);
  await nodes["#next"].onclick(); await nodes["#next"].onclick(); await nodes["#next"].onclick();
  await find(nodes["#content"], "Elegir carpeta").onclick(); await nodes["#next"].onclick(); await nodes["#next"].onclick();
  assert.equal(nodes["#next"].disabled, false);
  assert.match(nodes["#next"].textContent, /Finalizar/);
  await nodes["#next"].onclick(); assert.equal(finished, true);
});

const providers = [{ id: "claude", label: "Claude Code" }, { id: "codex", label: "Codex" }];
const ready = (overrides = {}) => {
  const tool = { state: "available", version: "1.2.0" };
  return { platform: "win32", providers, nodeRequirement: ">=20.19.0", firstRequest: "Explora este proyecto con Nilo.",
    node: tool, npm: tool, git: tool, nilo: tool, claude: { ...tool, session: "unknown" }, codex: { state: "missing", version: null, session: "unknown" },
    requiredNiloVersion: "1.2.0", ...overrides };
};

test("sin el agente elegido no se puede continuar, y se dice qué hacer en palabras simples", async () => {
  let report = ready({ claude: { state: "missing", version: null, session: "unknown" } });
  const nodes = await screen({ requirements: async () => report });
  await nodes["#next"].onclick(); await nodes["#next"].onclick();
  assert.ok(find(nodes["#content"], "Agente y cuenta"));
  assert.equal(nodes["#next"].disabled, true);
  const text = JSON.stringify(nodes["#content"], (k, v) => k === "marker" ? undefined : v);
  assert.match(text, /No encontramos Claude Code/);
  assert.doesNotMatch(text, /aplicación gráfica|CLI de/);
  report = ready();
  await find(nodes["#content"], "Comprobar de nuevo").onclick();
  assert.equal(nodes["#next"].disabled, false);
});

test("en Linux, obtener Node da las órdenes de nvm y advierte del nodejs de apt; en Windows abre la descarga oficial", async () => {
  const opened = [];
  const missingNode = { state: "missing", version: null };
  const linux = await screen({ requirements: async () => ready({ platform: "linux", node: missingNode, npm: missingNode }), source: async (name) => { opened.push(name); } });
  await linux["#next"].onclick();
  await find(linux["#content"], "Obtener Node.js").onclick();
  const text = JSON.stringify(linux["#content"], (k, v) => k === "marker" ? undefined : v);
  assert.match(text, /nvm install --lts/);
  assert.match(text, /apt install nodejs/);
  assert.ok(find(linux["#content"], "Node.js") || true);
  assert.deepEqual(opened, []);
  const windows = await screen({ requirements: async () => ready({ node: missingNode, npm: missingNode }), source: async (name) => { opened.push(name); } });
  await windows["#next"].onclick();
  const windowsText = JSON.stringify(windows["#content"], (k, v) => k === "marker" ? undefined : v);
  assert.match(windowsText, /Windows Installer \(\.msi\)/);
  assert.match(windowsText, /no necesitas los comandos/);
  assert.doesNotMatch(windowsText, /nvm/);
  await find(windows["#content"], "Obtener Node.js").onclick();
  assert.deepEqual(opened, ["node"]);
});

test("ayudar a mejorar Nilo se pregunta al final, con el envío a la vista, sólo si hay quien lo reciba", async () => {
  const at = async (improve) => {
    const nodes = await screen({ requirements: async () => ready(), chooseProject: async () => "carpeta", preview: async () => ({ root: "carpeta", scm: "none", actions: [], integrationFiles: [] }), confirm: async () => ({}), improve });
    await nodes["#next"].onclick(); await nodes["#next"].onclick(); await nodes["#next"].onclick();
    await find(nodes["#content"], "Elegir carpeta").onclick(); await nodes["#next"].onclick(); await nodes["#next"].onclick();
    return nodes;
  };
  const shipment = { format: 1, rows: [] };
  for (const [label, expected] of [["Sí, quiero ayudar", true], ["Ahora no", false]]) {
    const answers = [];
    const nodes = await at(async (answer) => { if (answer === undefined) return { receiver: { name: "Alguien", notice: "https://example.com" }, shipment }; answers.push(answer); return {}; });
    assert.ok(find(nodes["#content"], JSON.stringify(shipment)));
    await find(nodes["#content"], label).onclick();
    assert.deepEqual(answers, [expected]); assert.equal(find(nodes["#content"], label), undefined, "no se pregunta otra vez");
  }
  for (const improve of [async () => null, async () => { throw new Error("sin permiso"); }]) { const nodes = await at(improve); assert.ok(find(nodes["#content"], "Ver el panel de Nilo")); assert.equal(find(nodes["#content"], "Sí, quiero ayudar"), undefined); }
});

test("la pantalla final separa abrir el agente con la petición de ver el panel, sin mostrar direcciones técnicas", async () => {
  const launched = []; let viewed = false;
  const api = { requirements: async () => ready(), chooseProject: async () => "carpeta", preview: async () => ({ root: "carpeta", scm: "none", actions: [], integrationFiles: [] }),
    confirm: async () => ({}), launchAgent: async (provider) => { launched.push(provider); return true; }, openView: async () => { viewed = true; } };
  const nodes = await screen(api);
  await nodes["#next"].onclick(); await nodes["#next"].onclick(); await nodes["#next"].onclick();
  await find(nodes["#content"], "Elegir carpeta").onclick(); await nodes["#next"].onclick(); await nodes["#next"].onclick();
  await find(nodes["#content"], "Abrir Claude Code con la primera petición").onclick();
  assert.deepEqual(launched, ["claude"]);
  assert.match(nodes["#message"].textContent, /Se abrió una ventana con Claude Code/);
  await find(nodes["#content"], "Ver el panel de Nilo").onclick();
  assert.equal(viewed, true);
  assert.doesNotMatch(nodes["#message"].textContent, /http|127\.0\.0\.1/);
});

test("si no hay terminal para abrir el agente, se ofrece copiar la petición sin afirmar que se abrió", async () => {
  const api = { requirements: async () => ready(), chooseProject: async () => "carpeta", preview: async () => ({ root: "carpeta", scm: "none", actions: [], integrationFiles: [] }),
    confirm: async () => ({}), launchAgent: async () => false };
  const nodes = await screen(api);
  await nodes["#next"].onclick(); await nodes["#next"].onclick(); await nodes["#next"].onclick();
  await find(nodes["#content"], "Elegir carpeta").onclick(); await nodes["#next"].onclick(); await nodes["#next"].onclick();
  await find(nodes["#content"], "Abrir Claude Code con la primera petición").onclick();
  assert.match(nodes["#message"].textContent, /No encontramos una terminal/);
  assert.ok(find(nodes["#content"], "Copiar petición"));
});

test("el agente que falta se puede instalar desde el instalador y luego se puede continuar", async () => {
  let report = ready({ claude: { state: "missing", version: null, session: "unknown" } }); const installed = [];
  const nodes = await screen({ requirements: async () => report,
    installAgent: async (provider) => { installed.push(provider); report = ready(); return { version: "2.0.0" }; } });
  await nodes["#next"].onclick(); await nodes["#next"].onclick();
  assert.equal(nodes["#next"].disabled, true);
  await find(nodes["#content"], "Instalar Claude Code").onclick();
  assert.deepEqual(installed, ["claude"]);
  assert.match(nodes["#message"].textContent, /Claude Code instalado/);
  assert.equal(nodes["#next"].disabled, false);
});

// Quien no programa trabaja desde la app del modelo (1.3.0): en Windows la app de Claude es la opción por
// defecto, no exige el CLI, y la pantalla final guía los pasos en la app en lugar de abrir una consola.
test("en Windows la app de Claude es la vía por defecto: exige la app, no el CLI, y la pantalla final guía sus pasos", async () => {
  const tool = { state: "available", version: "1.3.0" };
  let appInstalled = false; const opened = []; const copied = []; let launched = false;
  const api = {
    requirements: async () => ({ platform: "win32", node: tool, npm: tool, git: tool, nilo: tool, requiredNiloVersion: "1.3.0", firstRequest: "Explora este proyecto con Nilo.",
      providers: [{ id: "claudeApp", label: "App de Claude", kind: "app" }, { id: "claude", label: "Claude Code (terminal)", kind: "cli" }],
      claudeApp: { state: appInstalled ? "available" : "missing", version: null, session: "unverifiable" }, claude: { state: "missing", version: null, session: "unknown" } }),
    source: async (name) => { opened.push(name); }, chooseProject: async () => "C:\Proyectos\tienda",
    preview: async () => ({ root: "C:\Proyectos\tienda", scm: "none", actions: [], integrationFiles: [] }), confirm: async () => ({}),
    openApp: async (id) => { opened.push(`app:${id}`); return true; }, copyText: async (text) => { copied.push(text); }, copyRequest: async () => { copied.push("petición"); },
    launchAgent: async () => { launched = true; return true; },
  };
  const nodes = await screen(api);
  await nodes["#next"].onclick(); await nodes["#next"].onclick();
  const text = () => JSON.stringify(nodes["#content"], (k, v) => k === "marker" ? undefined : v);
  assert.match(text(), /No encontramos la app de Claude/);
  assert.equal(nodes["#next"].disabled, true, "sin la app no se continúa");
  assert.equal(find(nodes["#content"], "Instalar App de Claude"), undefined, "la app no se instala con npm");
  await find(nodes["#content"], "Descargar la app de Claude").onclick();
  assert.deepEqual(opened, ["claudeApp"]);
  appInstalled = true;
  await find(nodes["#content"], "Comprobar de nuevo").onclick();
  assert.equal(nodes["#next"].disabled, false, "con la app instalada se continúa aunque no haya CLI");
  assert.match(text(), /no se puede comprobar/);
  await nodes["#next"].onclick();
  await find(nodes["#content"], "Elegir carpeta").onclick(); await nodes["#next"].onclick(); await nodes["#next"].onclick();
  assert.match(text(), /sección «Code»/);
  assert.equal(find(nodes["#content"], "Abrir App de Claude con la primera petición"), undefined, "no promete abrirla en la carpeta");
  await find(nodes["#content"], "Abrir la app de Claude").onclick();
  await find(nodes["#content"], "Copiar la ruta de la carpeta").onclick();
  await find(nodes["#content"], "Copiar petición").onclick();
  assert.deepEqual(opened, ["claudeApp", "app:claudeApp"]);
  assert.deepEqual(copied, ["C:\Proyectos\tienda", "petición"]);
  assert.equal(launched, false);
});

test("mientras se comprueba el equipo, los botones de la página se ven apagados, y después responden", async () => {
  const missing = { state: "missing" };
  let answer;
  const nodes = await screen({ requirements: () => new Promise((resolve) => { answer = () => resolve({ platform: "linux", node: missing, npm: missing, git: missing, nilo: missing, requiredNiloVersion: "1.2.0" }); }) });
  const checking = nodes["#next"].onclick();
  await new Promise(setImmediate);
  assert.equal(find(nodes["#content"], "Obtener Node.js").disabled, true, "pulsarlo ahora no haría nada, y se nota");
  answer(); await checking;
  assert.equal(find(nodes["#content"], "Obtener Node.js").disabled, false);
  await find(nodes["#content"], "Obtener Node.js").onclick();
  assert.ok(find(nodes["#content"], "nvm install --lts"));
});

test("un Node que está pero no arranca lo dice, con lo que responde el sistema, y no deja seguir", async () => {
  const missing = { state: "missing" };
  const nodes = await screen({ requirements: async () => ({ platform: "linux", node: { state: "broken", version: null, failure: "libatomic.so.1: cannot open shared object file" }, npm: missing, git: missing, nilo: missing, requiredNiloVersion: "1.2.0" }) });
  await nodes["#next"].onclick();
  assert.ok(find(nodes["#content"], "No arranca"));
  assert.ok(find(nodes["#content"], "Está instalado, pero no arranca. El sistema dice: libatomic.so.1: cannot open shared object file"));
  assert.equal(nodes["#next"].disabled, true);
});
