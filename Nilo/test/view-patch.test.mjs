import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { h, loadScripts } from "./support/browser.mjs";

/**
 * El repintado por sección (R2, 22.3.0): una actualización reemplaza sólo los
 * nodos cuya huella cambió; el resto se conserva (con su foco, su scroll y lo
 * escrito), y un contenedor con `data-keyed` compara sus hijos en vez de
 * reemplazarse entero.
 */

const scripts = await loadScripts(["patch.js"], ["reconcile"]);
// Lo que devuelve otro contexto de vm es un array de ese contexto: se copia para compararlo.
const reconcile = (current, next) => [...scripts.reconcile(current, next)];

/** La vista de prueba: cada sección con su `data-section`, como las de verdad. */
function page({ agents = "2 agentes", events = ["a", "b"], filters = 3 } = {}) {
  return h("div", {}, h("section", { "data-section": "work" }, h("h2", {}, "Trabajo"), h("p", {}, "4 units")),
    h("section", { "data-section": "agents" }, h("p", {}, agents)),
    h("div", { class: "filters", "data-keyed": "" }, h("a", {}, `${filters} filtros`), h("input", { class: "search" })),
    h("ol", { "data-keyed": "" }, ...events.map((event) => h("li", { "data-key": event }, event))));
}

function mounted(options) {
  const main = h("main", {});
  reconcile(main, page(options));
  return main;
}

test("una actualización de agents no toca los nodos de work", () => {
  const main = mounted();
  const [work, agents, filters, list] = main.children;
  const fresh = reconcile(main, page({ agents: "3 agentes" }));
  assert.equal(main.children[0], work, "work se conserva");
  assert.equal(main.children[0].children[1].parentNode, work);
  assert.notEqual(main.children[1], agents, "agents se reemplaza");
  assert.equal(main.children[1].outerHTML, '<section data-section="agents"><p>3 agentes</p></section>');
  assert.deepEqual([main.children[2], main.children[3]], [filters, list]);
  assert.deepEqual(fresh.map((node) => node.getAttribute("data-section")), ["agents"]);
});

test("sin cambios, nada se reemplaza", () => {
  const main = mounted();
  const before = [...main.children];
  assert.deepEqual(reconcile(main, page()), []);
  assert.deepEqual(main.children, before);
});

test("un contenedor con data-keyed conserva el hijo que no cambió: la búsqueda sigue siendo la misma", () => {
  const main = mounted();
  const filters = main.children[2];
  const search = filters.children[1];
  const fresh = reconcile(main, page({ filters: 5 }));
  assert.equal(main.children[2], filters);
  assert.equal(filters.children[1], search, "el input donde se escribe no se recrea");
  assert.equal(filters.children[0].outerHTML, "<a>5 filtros</a>");
  assert.equal(fresh.length, 1);
});

test("en una lista con clave, lo que llega se inserta, lo que se va sale y lo que queda conserva su nodo y su orden", () => {
  const main = mounted({ events: ["a", "b", "c"] });
  const list = main.children[3];
  const [a, , c] = list.children;
  const fresh = reconcile(main, page({ events: ["n", "c", "a"] }));
  assert.equal(main.children[3], list);
  assert.deepEqual(list.children.map((node) => node.getAttribute("data-key")), ["n", "c", "a"]);
  assert.equal(list.children[1], c);
  assert.equal(list.children[2], a);
  assert.deepEqual(fresh.map((node) => node.getAttribute("data-key")), ["n"]);
});

test("cambiar los atributos de un contenedor con data-keyed los copia sin recrearlo", () => {
  const main = mounted();
  const list = main.children[3];
  const next = page();
  next.children[3].setAttribute("class", "events");
  reconcile(main, next);
  assert.equal(main.children[3], list);
  assert.equal(list.getAttribute("class"), "events");
});

test("main.js repinta por sección: ya no reemplaza la vista entera ni recompone el scroll a mano", async () => {
  const main = await readFile(new URL("../assets/view/js/main.js", import.meta.url), "utf8");
  assert.match(main, /patchChildren\(main, view\.render\(context\(\)\)\)/);
  assert.doesNotMatch(main, /setHtml\(main,|readingPoint|data-anchor/);
  const views = await Promise.all(["activity", "work", "files", "observatory"].map((name) => readFile(new URL(`../assets/view/js/views/${name}.js`, import.meta.url), "utf8")));
  for (const view of views) assert.doesNotMatch(view, /addEventListener|mount\(/, "los manejadores van delegados en main.js");
});

test("en vivo destella sólo lo que entró dentro de una sección que cambió (M2, 22.3.0)", async () => {
  const { reconcile: raw, changedNodes } = await loadScripts(["patch.js"], ["reconcile", "changedNodes"]);
  const main = h("main", {});
  raw(main, page());
  const fresh = raw(main, page({ agents: "5 agentes", events: ["z", "a", "b"], filters: 9 }));
  const flashed = [...changedNodes(fresh, ["agents", "activity"])];
  assert.deepEqual(flashed.map((node) => node.outerHTML), ['<section data-section="agents"><p>5 agentes</p></section>'],
    "ni los filtros ni la lista, que no son de esas secciones");
  assert.deepEqual([...changedNodes(fresh, [])], [], "sin secciones cambiadas no destella nada");
});

test("la vista anima por la capa de movimiento: el indicador de pestaña viaja con Flip y ya no hay destello CSS (M2, 22.3.0)", async () => {
  const main = await readFile(new URL("../assets/view/js/main.js", import.meta.url), "utf8");
  assert.match(main, /motion\.flip\(indicator/);
  assert.match(main, /motion\.flash\(changedNodes\(fresh, changed\)\)/);
  const styles = await Promise.all(["base.css", "components.css"].map((name) => readFile(new URL(`../assets/view/styles/${name}`, import.meta.url), "utf8")));
  for (const css of styles) assert.doesNotMatch(css, /\.flash\b|@keyframes flash/);
  const activity = await readFile(new URL("../assets/view/js/views/activity.js", import.meta.url), "utf8");
  assert.doesNotMatch(activity, /seenEvents|flash/, "lo que llega lo marca el repintado, no la vista");
});
