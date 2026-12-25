import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { loadScripts } from "./support/browser.mjs";

/**
 * La paleta de comandos (P1, 22.3.0): salta a una vista, unit, delegación, run
 * o fichero desde el modelo cargado, y se maneja entera con teclado.
 */

const { paletteEntries, paletteMatches, partsTable } = await loadScripts(["format.js", "dom.js", "source.js", "act.js", "views/work.js", "palette.js"], ["paletteEntries", "paletteMatches", "partsTable"]);

test("la tabla de partes muestra las respuestas literales y distingue los checks sin interpretar HTML", () => {
  const html = partsTable([{ title: "Parte <uno>", purpose: "Resolver", status: "READY", progress: { done: 0, total: 1 },
    decisions: [{ question: "¿Cuál?", answer: { choice: { other: "<libre>" }, note: "sin cambios" } }],
    apps: [{ app: "web", architecture: "hexagonal", check: { exit_code: 0 } }, { app: "admin", architecture: null, check: null },
      { app: "api", architecture: "onion", check: { exit_code: 1 } }] }]);
  assert.match(html, /Parte &lt;uno&gt;/);
  assert.match(html, /&lt;libre&gt; · sin cambios/);
  assert.match(html, /Comprobación aprobada/);
  assert.match(html, /Comprobación falló/);
  assert.match(html, /Sin contrato · Sin comprobación registrada/);
  assert.match(partsTable([{ title: "Parte", purpose: null, status: "READY", progress: { done: 0, total: 0 }, decisions: [], apps: [] }], true), /Datos actuales/);
});

const routes = [{ id: "ahora", label: "Ahora" }, { id: "trabajo", label: "Trabajo" }, { id: "ficheros", label: "Ficheros" }];
const unit = (ref, status, code_run = null) => ({ ref, id: ref.split("/").at(-1), title: `Hacer ${ref}`, status, code_run });
const view = {
  work: { initiatives: [{ id: "I-1", phases: [{ id: "P-1", blocks: [{ id: "B-1", units: [unit("I-1/U-001", "DONE"), unit("I-1/U-002", "IN_PROGRESS", { state: "AUDITING" })] }] }] }] },
  agents: {
    delegations: [{ id: "D-7", role: "auditor", unit: "I-1/U-002", status: "DISPATCHED", objective: "auditar el bloque" }, { id: "D-8", role: "explorer", status: "COMPLETED" }],
    external_runs: [{ run_id: "ext-1", provider: "gemini", unit: "I-1/U-002", status: "RUNNING", source: ".Nilo/runtime/external/ext-1/run.json" }],
  },
};
const files = [{ path: ".Nilo/config.json" }, { path: ".Nilo/work/queue/I-1/initiative.json" }];
const entries = [...paletteEntries({ routes, view, files })];

test("cada vista, unit, delegación, run y fichero del modelo es una entrada que lleva a su sitio", () => {
  const by = (kind) => entries.filter((entry) => entry.kind === kind).map((entry) => [entry.label, entry.href]);
  assert.deepEqual(by("view"), [["Ahora", "#/ahora"], ["Trabajo", "#/trabajo"], ["Ficheros", "#/ficheros"]]);
  assert.deepEqual(by("unit"), [["U-001", "#/trabajo?unit=I-1%2FU-001"], ["U-002", "#/trabajo?unit=I-1%2FU-002"]]);
  assert.deepEqual(by("delegation").map(([, href]) => href), ["#/trabajo?unit=I-1%2FU-002", "#/agentes"], "la que no es de una unit lleva a Agentes");
  assert.deepEqual(by("run").map(([, href]) => href), ["#/trabajo?unit=I-1%2FU-002", "#/ficheros?path=.Nilo%2Fruntime%2Fexternal%2Fext-1%2Frun.json"]);
  assert.deepEqual(by("file").map(([label]) => label), ["config.json", "initiative.json"]);
  assert.equal([...paletteEntries({ routes, view: null })].length, routes.length, "sin modelo, sólo las vistas");
});

test("buscar exige todas las palabras, en el nombre o en la pista, y pone primero lo que lo tiene en el nombre", () => {
  const found = (query) => [...paletteMatches(entries, query)].map((entry) => `${entry.kind}:${entry.label}`);
  assert.deepEqual(found("u-002 audit"), ["run:Ciclo de código de U-002", "delegation:auditor · I-1/U-002"], "la unit no dice «audit» en ninguna parte");
  const units = [...paletteEntries({ routes: [], view: { ...view, work: { initiatives: [{ id: "I-1", phases: [{ id: "P-1", blocks: [{ id: "B-1", units: [{ ...unit("UNIT-DONE", "READY"), id: "U-000" }] }] }] }] } } })];
  assert.deepEqual([...paletteMatches(units, "unit-done")].filter((entry) => entry.kind === "unit").map((entry) => entry.label), ["U-000"], "una unit se encuentra también por su referencia");
  assert.deepEqual(found("d-7"), ["delegation:auditor · I-1/U-002"], "el id de la delegación va en la pista");
  assert.equal(found("initiative")[0], "file:initiative.json");
  assert.deepEqual(found("ninguna-cosa"), []);
  assert.equal(found("").length, entries.length, "sin texto, todas (hasta el límite)");
});

test("la paleta es un combobox de teclado: Ctrl+K la abre, las flechas eligen, Intro va y Escape cierra devolviendo el foco", async () => {
  const [source, main] = await Promise.all(["palette.js", "main.js"].map((name) => readFile(new URL(`../assets/view/js/${name}`, import.meta.url), "utf8")));
  for (const fragment of ['role="combobox"', 'role="listbox"', 'role="option"', "aria-activedescendant", 'aria-modal", "true"', "ArrowDown", "ArrowUp", "Home", "End", '"Enter"', '"Escape"', "returnTo?.focus?.()"]) {
    assert.ok(source.includes(fragment), fragment);
  }
  assert.match(main, /event\.key\.toLowerCase\(\) === "k"/);
  assert.match(main, /if \(palette\.isOpen \|\| event\.altKey/, "mientras está abierta, los atajos de la vista no se disparan");
});
