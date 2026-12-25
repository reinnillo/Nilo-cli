/**
 * ¿Este texto para el propietario es técnico? (P2, 12.0.0)
 *
 * Desde 4.1.4 se pedía en los prompts no hablarle al propietario en la jerga de
 * Nilo ni del código, y seguía pasando: nada comprobaba el texto. Aquí vive la
 * única respuesta, por clases de fragmento que el propietario no tiene por qué
 * conocer. Lo usa quien escribe algo que se le va a preguntar; las preguntas ya
 * escritas se siguen leyendo y respondiendo tal cual.
 *
 * Las siglas comunes («CI/CD», «API», «UTF-8») y las direcciones web no son
 * jerga: no se marcan.
 */

import { t } from "#core/texts";
const COMMANDS = "nilo|git|npm|npx|pnpm|yarn|node|docker|gh|claude|codex|kubectl|curl|bash|pwsh|python|pip";
const EXTENSIONS = "mjs|cjs|js|jsx|ts|tsx|json|jsonl|md|ya?ml|toml|py|sh|ps1|sql|lock|txt|csv|html|css|go|rs|java|rb|php|xml|ini|cfg|conf|log";

/**
 * Cada clase con su patrón, en orden de prioridad: un fragmento que encajan
 * dos clases se nombra por la primera (un id de unit no es además un código).
 */
const CLASSES = Object.freeze([
  { kind: t("comillas de código"), pattern: /`[^`\n]*`/g },
  { kind: "comando", pattern: new RegExp(`(?<![\\w-])(?:${COMMANDS})\\s+[a-z][\\w:-]*`, "g") },
  { kind: "comando", pattern: /(?<![\w/-])[a-z][a-z-]*:[a-z][a-z:-]*(?![\w/])/g },
  { kind: "flag", pattern: /(?<![\w-])--[a-z][\w-]*/g },
  { kind: "flag", pattern: /(?<=^|\s)-[a-zA-Z](?=\s|$)/g },
  { kind: t("pregunta o petición"), pattern: /\b(?:Q|REQ)-\d{3,}\b/g },
  { kind: t("id de unit"), pattern: /\b(?:[a-z0-9-]+\/)?[PBU]-\d{3,}\b|\bUNIT-[A-Z0-9-]+\b/g },
  { kind: t("código de error"), pattern: /\b[A-Z]{2,}(?:-[A-Z]{2,})+\b/g },
  { kind: t("identificador con guion bajo"), pattern: /\b[A-Za-z0-9]+(?:_[A-Za-z0-9]+)+\b/g },
  { kind: "fichero", pattern: new RegExp(`(?<![\\w/.-])(?:[\\w-]+\\.(?:${EXTENSIONS})|\\.[a-z][\\w-]*(?:\\.[a-z]+)?)(?![\\w.])`, "gi") },
  // Una ruta: anclada (./, ../, ~/, /x/y, C:\), con dos separadores o más, o con comodines.
  // «CI/CD», «y/o» o «cliente/proveedor» no lo son.
  { kind: "ruta", pattern: /(?<![\w.~/\\-])(?:(?:\.{1,2}|~)[\\/]|[A-Za-z]:\\|\/(?=[\w.-]+\/))[\w.*\\/-]*|(?<![\w.~/\\-])[\w.*-]+(?:[\\/][\w.*-]+){2,}|(?<![\w.~/\\-])(?:[\w.-]+(?:\/[\w.*-]*)*\*|\*(?=[\w./]))[\w.*/-]*/g },
]);

/** Las direcciones web no son jerga, y su `//` haría pasarlas por rutas. */
const URL = /\bhttps?:\/\/\S+/g;

/** Cada fragmento técnico del texto, con su clase, en el orden en que aparece. */
export function technicalFragments(text) {
  const source = String(text ?? "").replace(URL, (match) => " ".repeat(match.length));
  const taken = [];
  const found = [];
  for (const { kind, pattern } of CLASSES) {
    for (const match of source.matchAll(pattern)) {
      const start = match.index;
      const end = start + match[0].length;
      if (!match[0].trim() || taken.some(([from, to]) => start < to && end > from)) continue;
      taken.push([start, end]);
      found.push({ fragment: match[0].trim(), kind, at: start });
    }
  }
  return found.sort((left, right) => left.at - right.at).map(({ fragment, kind }) => ({ fragment, kind }));
}

/** Los fragmentos en una línea legible: «nilo claim» (comando), «src/a/b.ts» (ruta). */
export const describeFragments = (fragments) => fragments.map(({ fragment, kind }) => t`«${fragment}» (${kind})`).join(", ");
