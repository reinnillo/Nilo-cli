import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { catalog, locale, t } from "#core/texts";
import { escapeHtml } from "#view/markdown";
import { vendorFile } from "#view/vendor";

/**
 * El frontend de la vista (18.1.0): CSS y JS de navegador en `assets/view/`,
 * sin paso de compilación. Los JS no usan `import`: se
 * concatenan en este orden dentro de una sola función, y ese mismo resultado es
 * el que sirve `nilo view` y el que incrusta `--export`. Una sola vía.
 */

const ASSETS = fileURLToPath(new URL("../../assets/view/", import.meta.url));

export const UI_STYLES = Object.freeze(["tokens.css", "base.css", "components.css", "views.css"]);
export const UI_SCRIPTS = Object.freeze(["format.js", "dom.js", "patch.js", "motion.js", "micro.js", "depth.js", "source.js", "act.js", "views/now.js", "views/work.js", "views/agents.js",
  "views/observatory.js", "views/activity.js", "views/decisions.js", "views/files.js", "views/settings.js", "palette.js", "timeline.js", "main.js"]);

/**
 * Las librerías instaladas por npm que carga la página, en orden, antes
 * del frontend. Sus huellas y licencias están en `assets/view/vendor/`: `nilo view` las sirve
 * en `/vendor/` desde su propio origen y `--export` las incrusta.
 */
export const UI_VENDOR = Object.freeze(["gsap.min.js", "Flip.min.js", "ScrollTrigger.min.js"]);

async function concatenated(directory, names) {
  const parts = [];
  for (const name of names) parts.push(`/* ${name} */\n${await readFile(`${ASSETS}${directory}/${name}`, "utf8")}`);
  return parts.join("\n");
}

/** Cómo escribe una página sus textos: lo mismo que el programa (`core/text-format.mjs`) con las traducciones de esa página (`area`), si no va en español. */
export async function pageTexts(area) {
  const format = (await readFile(new URL("../core/text-format.mjs", import.meta.url), "utf8")).replace(/^export /gm, "");
  const language = locale().slice(0, 2);
  const entries = language === "es" ? null : embeddableJson([...catalog(language, area)]);
  return `/* texts */\n${format}
const translations = ${entries ? `new Map(${entries})` : "null"};
const t = (...args) => written(args, translations);
const pageLocale = globalThis.navigator?.language?.startsWith("${language}") ? undefined : "${locale()}";`;
}

/** El CSS y el JS del frontend, cada uno en una pieza, y las librerías de terceros comprobadas contra su sha256. */
export async function uiBundle() {
  const [styles, scripts, vendor] = await Promise.all([concatenated("styles", UI_STYLES), concatenated("js", UI_SCRIPTS),
    Promise.all(UI_VENDOR.map(async (file) => ({ file, content: await vendorFile(file) })))]);
  return { styles, script: `(() => {\n"use strict";\n${await pageTexts("view")}\n${scripts}\n})();\n`, vendor };
}

/** Un script incrustado: un `</script` del código no lo cierra antes de tiempo. */
const inlineScript = (code) => `<script>${code.replace(/<\/script/gi, "<\\/script")}</script>`;

const BACKSLASH = String.fromCharCode(92);
// `<` cerraría el <script>; U+2028 y U+2029 son saltos de línea para JavaScript.
const UNSAFE_IN_SCRIPT = new RegExp(`[<${String.fromCharCode(0x2028, 0x2029)}]`, "g");

/** JSON que se puede incrustar en `<script type="application/json">` sin cerrarlo: esos caracteres van como escapes. */
export function embeddableJson(value) {
  return JSON.stringify(value).replace(UNSAFE_IN_SCRIPT, (char) => `${BACKSLASH}u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/**
 * La página: con `inline`, el CSS, el JS y los datos van dentro (la copia que se
 * comparte); sin él, la página los pide al servidor.
 */
export function renderShell({ title, inline = null }) {
  const head = inline ? `<style>${inline.styles}</style>` : '<link rel="stylesheet" href="/app.css">';
  const body = inline
    ? `<script id="nilo-data" type="application/json">${embeddableJson(inline.data)}</script>${(inline.vendor ?? []).map((library) => inlineScript(library.content)).join("")}${inlineScript(inline.script)}`
    : `${UI_VENDOR.map((file) => `<script src="/vendor/${file}" defer></script>`).join("")}<script src="/app.js" defer></script>`;
  return `<!doctype html>
<html lang="${locale().slice(0, 2)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${escapeHtml(title)}</title>
${head}
</head>
<body>
<div id="app" aria-busy="true"><p class="boot">${t("Cargando el estado de Nilo…")}</p></div>
${body}
</body>
</html>
`;
}
