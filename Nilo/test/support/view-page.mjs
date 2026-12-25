import { readFile } from "node:fs/promises";

const js = (name) => readFile(new URL(`../../assets/view/js/${name}`, import.meta.url), "utf8");

/** Una vista de la página como la pinta el navegador, sin él: sus funciones dan texto y no tocan el documento. */
export async function pageView(file, name) {
  const code = (await Promise.all([...new Set(["format.js", "dom.js", "source.js", "act.js", "views/now.js", "views/work.js", `views/${file}`])].map(js))).join("\n");
  const view = new Function("location", `"use strict";\n${code}\nreturn { view: ${name}, acting };`)({ protocol: "http:", hash: "" });
  const render = (model, extra = {}) => view.view.render({ view: model, activity: [], params: new URLSearchParams(), ...extra });
  return Object.assign(render, { view: view.view, acting: view.acting });
}
