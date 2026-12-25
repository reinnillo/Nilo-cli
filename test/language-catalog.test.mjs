import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { SPOKEN } from "#execution/move/pack";
import { helpBlocks } from "#cli/usage";
import { textsIn } from "./support/texts.mjs";

/** EN1 (1.8.0): todo lo que Nilo dice está también en inglés, con los mismos huecos, y el catálogo no guarda nada que ya no se diga. */
const ROOT = fileURLToPath(new URL("../", import.meta.url));
const files = (folder, extension) => readdirSync(join(ROOT, folder), { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile() && extension.test(entry.name)).map((entry) => relative(ROOT, join(entry.parentPath, entry.name)).replaceAll("\\", "/"));
const read = (file) => readFileSync(join(ROOT, file), "utf8").replaceAll("\r\n", "\n");

/** Cada catálogo con lo que habla: el del programa, el de la página, el de la ventana del instalador y el de la página de chat. */
const WINDOW = ["desktop/renderer.js", "desktop/texts.js"];
const PAGES = { desktop: "desktop/index.html", webchat: "assets/chat/index.html" };
const SPEAKERS = {
  "": [...files("src", /\.mjs$/), ...files("desktop", /\.m?js$/).filter((file) => !WINDOW.includes(file))],
  view: files("assets/view/js", /\.js$/),
  desktop: WINDOW,
  webchat: ["assets/chat/chat.js"],
};

function said(area) {
  const texts = new Map(SPEAKERS[area].flatMap((file) => textsIn(read(file)).map((text) => [text, file])));
  if (area === "") {
    for (const block of helpBlocks()) if (/[a-z]/i.test(block) && !block.startsWith("Nilo ")) texts.set(block, "src/cli/usage.mjs");
    for (const file of files("src/execution/move", /\.sh$/)) for (const [, , text] of read(file).matchAll(SPOKEN)) texts.set(text, file);
  }
  if (PAGES[area]) {
    const html = read(PAGES[area]).replace(/<(script|style)[\s\S]*?<\/\1>/g, "");
    for (const [, inside, label] of html.matchAll(/>([^<>]*[A-Za-zÁ-ú][^<>]*)<|\b(?:aria-label|title|placeholder)="([^"]*[A-Za-zÁ-ú][^"]*)"/g)) {
      const text = (inside ?? label).trim().replaceAll("&amp;", "&");
      // La página busca el texto ya leído por el navegador: con otra entidad no lo encontraría en el catálogo.
      assert.doesNotMatch(text, /&#?\w+;/, "escríbelo sin entidades");
      texts.set(text, PAGES[area]);
    }
  }
  return texts;
}

function translated(area) {
  const texts = new Map();
  for (const name of readdirSync(join(ROOT, "src/core/locales/en", area)).filter((entry) => entry.endsWith(".json"))) {
    for (const [spanish, english] of Object.entries(JSON.parse(read(join("src/core/locales/en", area, name))))) {
      assert.ok(!texts.has(spanish) || texts.get(spanish) === english, `${name}: ${JSON.stringify(spanish)} tiene dos traducciones`);
      texts.set(spanish, english);
    }
  }
  return texts;
}

const holes = (text) => [...text.matchAll(/\{(\d+)(?::([^{}|]*)\|([^{}|]*))?\}/g)].map(([, index, yes]) => `${index}${yes === undefined ? "" : " con dos opciones"}`);
/** Lo que hace distinto a un texto de su traducción sin que sea el idioma. */
function problems(spanish, english) {
  const found = [];
  const [expected, given] = [new Set(holes(spanish)), new Set(holes(english))];
  for (const hole of [...expected, ...given]) if (!expected.has(hole) || !given.has(hole)) found.push(`hueco ${hole}`);
  if (!english.trim() && spanish.trim()) found.push("vacía");
  if (/^\s*/.exec(spanish)[0] !== /^\s*/.exec(english)[0] || /\s*$/.exec(spanish)[0] !== /\s*$/.exec(english)[0]) found.push("espacios de los extremos");
  const code = /^[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+(?=[:\s])/.exec(spanish)?.[0];
  if (code && !english.startsWith(code)) found.push(`empieza por ${code}`);
  for (const flag of new Set(spanish.match(/(?<![\w-])--[a-z][\w-]*/g) ?? [])) if (!english.includes(flag)) found.push(`falta ${flag}`);
  if (/[¿¡«»]/.test(english) || /[áéíóúñ]/i.test(english.replace(/`[^`]*`/g, ""))) found.push("tiene español");
  return found;
}

for (const area of Object.keys(SPEAKERS)) {
  test(`cada texto ${{ "": "del programa", view: "de la página", desktop: "del instalador", webchat: "de la página de chat" }[area]} tiene su traducción, y no sobra ninguna`, () => {
    const [spoken, catalog] = [said(area), translated(area)];
    assert.ok(spoken.size > 30, `sólo se encontraron ${spoken.size} textos`);
    const missing = [...spoken].filter(([text]) => !catalog.has(text)).map(([text, file]) => `${file}: ${JSON.stringify(text)}`);
    assert.deepEqual(missing, [], "sin traducción en src/core/locales/en/");
    assert.deepEqual([...catalog.keys()].filter((text) => !spoken.has(text)), [], "nadie los dice ya");
    assert.deepEqual([...catalog].flatMap(([spanish, english]) => problems(spanish, english).map((problem) => `${problem}: ${JSON.stringify(spanish)} → ${JSON.stringify(english)}`)), []);
  });
}
