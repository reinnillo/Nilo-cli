import { readFile } from "node:fs/promises";
import { pageTexts } from "#view/bundle";

const js = (name) => readFile(new URL(`../../assets/view/js/${name}`, import.meta.url), "utf8");

/** Lo que una vista toca al terminar una acción: dónde poner el foco y el aviso breve. */
const NO_DOCUMENT = { querySelector: () => null, createElement: () => ({ setAttribute() {}, remove() {} }), body: { append() {} } };

/** Una vista de la página como la pinta el navegador, sin él: sus funciones dan texto y no tocan el documento. */
export async function pageView(file, name) {
  const code = [await pageTexts(), ...await Promise.all([...new Set(["format.js", "dom.js", "source.js", "act.js", "views/now.js", "views/work.js", `views/${file}`])].map(js))].join("\n");
  const view = new Function("location", "document", `"use strict";\n${code}\nreturn { view: ${name}, acting, decisions };`)({ protocol: "http:", hash: "" }, NO_DOCUMENT);
  const render = (model, extra = {}) => view.view.render({ view: model, activity: [], params: new URLSearchParams(), repaint: () => {}, ...extra });
  return Object.assign(render, { view: view.view, acting: view.acting, decisions: view.decisions });
}
