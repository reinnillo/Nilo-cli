/**
 * Los textos que un fichero escribe con `t` o guarda con `stored` (EN1, 1.8.0), como claves del catálogo. Lee el fuente
 * carácter a carácter, lo justo para no confundir un comentario, una cadena o una expresión regular con código.
 */
const WORD = /[\w$]/;
/** Tras esto, una barra empieza una expresión regular y no una división. */
const BEFORE_REGEX = /(?:^|[=(,:;[!&|?{}+\-*%<>~^]|\b(?:return|typeof|case|in|of|do|else|await|yield|delete|void|throw))\s*$/;
const ESCAPES = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", 0: "\0" };

export function textsIn(source) {
  const found = [];
  let at = 0;
  const escape = () => {
    const char = source[at + 1];
    at += 2;
    if (char === "\r") { if (source[at] === "\n") at += 1; return ""; }
    if (char === "\n") return "";
    if (char === "x") { at += 2; return String.fromCharCode(Number.parseInt(source.slice(at - 2, at), 16)); }
    if (char === "u") {
      const [all, brace, plain] = /^(?:\{([0-9a-fA-F]+)\}|([0-9a-fA-F]{4}))/.exec(source.slice(at));
      at += all.length;
      return String.fromCodePoint(Number.parseInt(brace ?? plain, 16));
    }
    return ESCAPES[char] ?? char;
  };
  const string = () => {
    const quote = source[at];
    let text = "";
    at += 1;
    while (source[at] !== quote) { if (source[at] === "\\") text += escape(); else { text += source[at]; at += 1; } }
    at += 1;
    return text;
  };
  const space = () => { while (/\s/.test(source[at])) at += 1; };
  /** Una plantilla: sus trozos y, de cada hueco, las dos palabras de `either` si las da. */
  const template = () => {
    const pieces = [""];
    const holes = [];
    at += 1;
    while (source[at] !== "`") {
      if (source[at] === "\\") pieces[pieces.length - 1] += escape();
      else if (source.startsWith("${", at)) {
        at += 2;
        const start = at;
        const inside = code("}");
        holes.push(inside.either?.start === start && inside.either.end === at ? inside.either.words : null);
        at += 1;
        pieces.push("");
      } else { pieces[pieces.length - 1] += source[at] === "\r" ? "" : source[at]; at += 1; }
    }
    at += 1;
    return { pieces, holes };
  };
  const written = (parts) => {
    let index = 0;
    return parts.map((part) => (typeof part === "string" ? part : part.pieces.reduce((text, piece, order) => {
      const words = part.holes[order - 1];
      return `${text}{${index++}${words ? `:${words.join("|")}` : ""}}${piece}`;
    }))).join("");
  };
  /** Los textos de una llamada, desde el carácter antes del primero hasta su paréntesis; null si alguno no está escrito ahí. */
  const literals = () => {
    const parts = [];
    let known = true;
    at += 1;
    for (;;) {
      space();
      if (source[at] === '"' || source[at] === "'") parts.push(string());
      else if (source[at] === "`" || source.startsWith("p`", at)) {
        const marked = source[at] === "p";
        at = source.indexOf("`", at);
        const part = template();
        // Sin `p`, sus valores ya van dentro del texto cuando `t` lo recibe, y su clave no está en el catálogo.
        if (part.holes.length && !marked) throw new Error(`falta la p de ${JSON.stringify(part.pieces.join("{}"))}`);
        parts.push(part);
      }
      space();
      if (!",)".includes(source[at])) { known = false; code(",)"); }
      at += 1;
      if (source[at - 1] === ")") return known ? parts : null;
    }
  };
  /** Avanza por código hasta uno de los cierres de `end`, y dice el último `either` que vio. */
  function code(end) {
    let depth = 0;
    let either = null;
    while (at < source.length) {
      const char = source[at];
      if (depth === 0 && end.includes(char)) return { either };
      if (source.startsWith("//", at)) { while (at < source.length && source[at] !== "\n") at += 1; continue; }
      if (source.startsWith("/*", at)) { at = source.indexOf("*/", at) + 2; continue; }
      if (char === '"' || char === "'") { string(); continue; }
      if (char === "`") { template(); continue; }
      if (char === "/" && BEFORE_REGEX.test(source.slice(Math.max(0, at - 24), at))) {
        let list = false;
        for (at += 1; source[at] !== "/" || list; at += 1) { if (source[at] === "\\") at += 1; else if (source[at] === "[") list = true; else if (source[at] === "]") list = false; }
        at += 1;
        continue;
      }
      if (WORD.test(char)) {
        const start = at;
        while (WORD.test(source[at] ?? "")) at += 1;
        const word = source.slice(start, at);
        const own = source[start - 1] !== "." && !/\bfunction\s$/.test(source.slice(Math.max(0, start - 10), start));
        if (own && word === "t" && source[at] === "`") found.push(written([template()]));
        else if (own && (word === "t" || word === "stored") && source[at] === "(") { const parts = literals(true); if (parts?.length) found.push(written(parts)); }
        else if (own && word === "either" && source[at] === "(") {
          at += 1;
          code(",");
          const words = literals();
          either = { start, end: at, words };
        }
        continue;
      }
      if ("([{".includes(char)) depth += 1;
      else if (")]}".includes(char)) depth -= 1;
      at += 1;
    }
    return { either };
  }
  code("\0");
  return found;
}

const SPANISH = /[áéíóúñ¿¡«»]|(?<![\w/.:<-])(?:que|para|los|las|una|del|con|por|sin|esta|este|pero|cuando|desde|hasta|como|donde|cada|debe|nada|sesión|proyecto|cuenta|ninguna?|abre|usa)(?![\w/:>-])/i;
/** Las líneas con español, sin lo que es nombre propio, orden o ruta. */
export const spanishIn = (text) => text.split("\n").filter((line) => SPANISH.test(line.replace(/`[^`]*`|@\w+|\S*[\\/]\S*/g, "")));
