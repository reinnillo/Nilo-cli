import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { escapeHtml } from "#view/markdown";
import { vendorFile } from "#view/vendor";

/**
 * El frontend de la vista (18.1.0): CSS y JS de navegador en `assets/view/`,
 * sin dependencias ni paso de compilación. Los JS no usan `import`: se
 * concatenan en este orden dentro de una sola función, y ese mismo resultado es
 * el que sirve `nilo view` y el que incrusta `--export`. Una sola vía.
 */

const ASSETS = fileURLToPath(new URL("../../assets/view/", import.meta.url));

export const UI_STYLES = Object.freeze(["tokens.css", "base.css", "components.css", "views.css"]);
export const UI_SCRIPTS = Object.freeze(["format.js", "dom.js", "patch.js", "motion.js", "micro.js", "depth.js", "source.js", "views/now.js", "views/work.js", "views/agents.js",
  "views/observatory.js", "views/activity.js", "views/decisions.js", "views/files.js", "palette.js", "timeline.js", "scene3d.js", "main.js"]);

/**
 * Las librerías de `assets/view/vendor/` que carga la página, en orden, antes
 * del frontend (R1, 22.3.0). Van como ficheros propios: `nilo view` las sirve
 * en `/vendor/` desde su propio origen y `--export` las incrusta.
 */
export const UI_VENDOR = Object.freeze(["gsap.min.js", "Flip.min.js", "ScrollTrigger.min.js"]);

/**
 * Los módulos ES de las escenas 3D (R1, 22.4.0), en `assets/view/scene/`. No van
 * en el bundle: `nilo view` los sirve en `/scene/` y la página los carga con
 * `import()` sólo al abrir una escena, junto con Three desde `/vendor/`. La
 * copia de `--export` no los lleva: va en 2D y lo dice.
 */
export const UI_SCENE = Object.freeze(["index.js", "stage.js", "layouts.js", "scenes.js"]);

/** El código de un módulo de escena, o `null` si no es uno de `UI_SCENE`. */
export async function sceneModule(name) {
  return UI_SCENE.includes(name) ? readFile(`${ASSETS}scene/${name}`, "utf8") : null;
}

async function concatenated(directory, names) {
  const parts = [];
  for (const name of names) parts.push(`/* ${name} */\n${await readFile(`${ASSETS}${directory}/${name}`, "utf8")}`);
  return parts.join("\n");
}

/** El CSS y el JS del frontend, cada uno en una pieza, y las librerías de terceros comprobadas contra su sha256. */
export async function uiBundle() {
  const [styles, scripts, vendor] = await Promise.all([concatenated("styles", UI_STYLES), concatenated("js", UI_SCRIPTS),
    Promise.all(UI_VENDOR.map(async (file) => ({ file, content: await vendorFile(file) })))]);
  return { styles, script: `(() => {\n"use strict";\n${scripts}\n})();\n`, vendor };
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
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${escapeHtml(title)}</title>
${head}
</head>
<body>
<div id="app" aria-busy="true"><p class="boot">Cargando el estado de Nilo…</p></div>
${body}
</body>
</html>
`;
}
