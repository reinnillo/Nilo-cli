import { readFile } from "node:fs/promises";

const js = (name) => readFile(new URL(`../../assets/view/js/${name}`, import.meta.url), "utf8");

/** Una vista de la página como la pinta el navegador, sin él: sus funciones dan texto y no tocan el documento. */
export async function pageView(file, name) {
  const code = (await Promise.all(["format.js", "dom.js", "source.js", `views/${file}`].map(js))).join("\n");
  const view = new Function("location", `"use strict";\n${code}\nreturn ${name};`)({ protocol: "http:", hash: "" });
  return (model, extra = {}) => view.render({ view: model, activity: [], params: new URLSearchParams(), ...extra });
}
