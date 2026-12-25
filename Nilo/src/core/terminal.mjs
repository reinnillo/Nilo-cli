import { createInterface } from "node:readline";
import { Writable } from "node:stream";

/**
 * La terminal de quien lee a Nilo (TR3, 1.7.3): si hay una persona delante, y
 * con qué color, ancho y símbolos se le escribe. Es el único dueño de todo eso;
 * hasta 1.7.2 el color y el recorte sólo existían dentro de la barra de estado.
 *
 * Aquí no se sabe nada de los comandos: quien enseña algo lo describe en bloques
 * (`render`), y el ancho, el recorte y el color salen de aquí.
 */

// Colores ANSI con significado: nunca son lo único que distingue un estado, que lleva además su símbolo o su palabra.
export const ANSI = Object.freeze({ reset: "\x1b[0m", bold: "\x1b[1m", dim: "\x1b[2m", brand: "\x1b[1;36m",
  green: "\x1b[32m", yellow: "\x1b[33m", red: "\x1b[31m", cyan: "\x1b[36m" });

export const visible = (text) => text.replace(/\x1b\[[0-9;]*m/g, "").length;

/** `NO_COLOR` con valor o una terminal sin capacidades lo apagan. */
export const colorAllowed = (env = process.env) => !env.NO_COLOR && env.TERM !== "dumb";

/** Pinta `text` con un color de `ANSI` o con su código; sin color, el texto tal cual. */
export const painter = (color) => (name, text) => {
  const code = ANSI[name] ?? (String(name).startsWith("\x1b") ? name : null);
  return color && code ? `${code}${text}${ANSI.reset}` : text;
};

/** Cuántos caracteres de `text` caben en `width` cortando en frontera de palabra, dejando sitio para la marca del corte. */
export function clipLength(text, width, mark = "…") {
  const cut = text.slice(0, width - mark.length);
  // Si el corte ya cae entre dos palabras, la última entra entera.
  const boundary = text[width - mark.length] === " " ? cut.length : cut.lastIndexOf(" ");
  return (boundary > 0 ? cut.slice(0, boundary) : cut).trimEnd().length;
}

/** Recorta en frontera de palabra y marca el corte con `…` (o `mark`). */
export function clip(text, width, mark = "…") {
  if (text.length <= width) return text;
  if (width <= mark.length) return mark.slice(0, Math.max(width, 0));
  return `${text.slice(0, clipLength(text, width, mark))}${mark}`;
}

/** Un texto que no puede manejar la terminal: sin códigos de escape ni otros caracteres de control. */
export const printable = (value) => String(value ?? "").replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/[\t\r\n]+/g, " ").replace(/[\u0000-\u001f\u007f-\u009f]/g, "");

/** El texto en líneas de `width`, partido entre palabras; una palabra que no cabe entera se parte. */
export function wrap(text, width) {
  const lines = [];
  let line = "";
  for (let word of printable(text).split(" ").filter(Boolean)) {
    if (line && line.length + 1 + word.length > width) { lines.push(line); line = ""; }
    while (word.length > width) { lines.push(word.slice(0, width)); word = word.slice(width); }
    line = line ? `${line} ${word}` : word;
  }
  if (line || !lines.length) lines.push(line);
  return lines;
}

/**
 * Las marcas de que quien lee es un agente aunque haya una terminal: Codex puede
 * ejecutar órdenes en una pseudoterminal. Las de Nilo, la de Claude Code y las
 * que Codex pone a sus comandos (contrastadas en el binario de 0.178.0).
 */
const AGENT_MARKS = Object.freeze(["NILO_AGENT", "NILO_PROVIDER", "NILO_EXTERNAL_RUN", "NILO_UNATTENDED", "NILO_CHAT", "CLAUDECODE", "CODEX_THREAD_ID", "CODEX_CI", "CODEX_SANDBOX"]);

/** ¿Lee una persona? Sólo con una terminal en la salida y sin ninguna marca de agente. */
export const humanReads = (stream, env = process.env) => Boolean(stream?.isTTY) && !AGENT_MARKS.some((mark) => env[mark]);

const UNICODE = Object.freeze({ ok: "✓", warn: "!", fail: "✗", info: "·", next: "→", bullet: "•", clip: "…", rule: "─", select: "›", updown: "↑↓", full: "█", empty: "░" });
const ASCII = Object.freeze({ ok: "+", warn: "!", fail: "x", info: "-", next: ">", bullet: "*", clip: "...", rule: "-", select: ">", updown: "Flechas", full: "#", empty: "." });

/** ¿Dibuja la consola los símbolos? Las de Windows anteriores a Windows Terminal y la consola de Linux, no todas. */
function drawsSymbols(env, platform) {
  if (platform === "win32") return Boolean(env.WT_SESSION || env.TERM_PROGRAM || env.ConEmuTask || /^xterm/.test(env.TERM ?? ""));
  return env.TERM !== "linux" && env.TERM !== "dumb";
}

/** La terminal de `stream`: su ancho (`width`, nunca más de 100, que ya no se lee bien; `columns`, el de verdad), su color y sus símbolos. */
export function terminal(stream = process.stdout, { env = process.env, platform = process.platform } = {}) {
  const asked = Number(stream?.columns);
  const columns = Number.isInteger(asked) && asked > 0 ? asked : 80;
  const [color, draws] = [colorAllowed(env), drawsSymbols(env, platform)];
  return { width: Math.max(40, Math.min(100, columns)), columns, color, draws, paint: painter(color), symbols: draws ? UNICODE : ASCII };
}

/** Pregunta en la terminal y espera la línea. Con Ctrl+C, o sin nada más que leer, es que el propietario lo dejó. */
export function ask(question, { input = process.stdin, output = process.stdout, terminal: raw = undefined } = {}) {
  return new Promise((resolve, reject) => {
    const lines = createInterface({ input, output, ...(raw === undefined ? {} : { terminal: raw }) });
    let answered = false;
    lines.once("close", () => { if (!answered) reject(Object.assign(new Error("CANCELLED: lo dejaste sin terminar; no se ha cambiado nada"), { code: "CANCELLED" })); });
    lines.question(question, (answer) => { answered = true; lines.close(); resolve(answer.trim()); });
  });
}

/** Como `ask`, sin enseñar lo que se escribe o se pega: se dice, para que no parezca que no llega. */
export async function askSecret(question, { input = process.stdin, output = process.stdout } = {}) {
  output.write(`${question}(no se verá lo que pegues) `);
  const silent = Object.assign(new Writable({ write: (chunk, encoding, done) => done() }), { columns: output.columns, isTTY: output.isTTY });
  try { return await ask("", { input, output: silent, terminal: input.isTTY === true }); } finally { output.write("\n"); }
}

const STATUS_COLOR = Object.freeze({ ok: "green", warn: "yellow", fail: "red", info: "dim" });

/** Lo más estrecha que queda una columna que se recorta: con menos no se entiende. */
const NARROWEST = 6;

/**
 * Las filas en columnas que caben en `width`. La columna que identifica la fila
 * (`id`, la primera si no se dice otra) es lo que se copia: no se recorta nunca
 * (TM1, 1.7.4). Se estrechan las demás, la más ancha antes; si ni así caben, cada
 * fila va en clave y valor, una debajo de otra.
 */
function tableLines({ columns, rows, id = 0 }, width, { paint, symbols }) {
  const cells = rows.map((row) => columns.map((_, index) => printable(row[index])));
  const widths = columns.map((name, index) => Math.max(name.length, ...cells.map((row) => row[index].length)));
  const excess = () => widths.reduce((sum, value) => sum + value, 0) + 2 * (widths.length - 1) - width;
  while (excess() > 0) {
    const widest = Math.max(...widths.filter((_, index) => index !== id));
    if (!(widest > NARROWEST)) return cells.flatMap((row) => stackedRow(columns, row, id, width, paint));
    widths[widths.findIndex((value, index) => index !== id && value === widest)] -= 1;
  }
  const line = (row) => row.map((cell, index) => clip(cell, widths[index], symbols.clip).padEnd(widths[index])).join("  ").trimEnd();
  return [paint("dim", line(columns)), ...cells.map(line)];
}

/** Una fila que no cabe en columnas: lo que la identifica y, debajo, lo demás con su nombre. */
function stackedRow(columns, row, id, width, paint) {
  const rest = columns.map((name, index) => [name, row[index], index]).filter(([, value, index]) => index !== id && value);
  const label = Math.max(0, ...rest.map(([name]) => name.length));
  return [...wrap(row[id], width).map((line) => paint("bold", line)),
    ...rest.flatMap(([name, value]) => wrap(value, Math.max(10, width - label - 4))
      .map((line, index) => `  ${index ? " ".repeat(label) : paint("dim", name.padEnd(label))}  ${line}`))];
}

/**
 * Los bloques que describe quien enseña algo, en líneas de la terminal:
 * - un texto, o `{ text, color }`: un párrafo;
 * - `{ title }`: un encabezado, con una línea en blanco delante;
 * - `{ status, text, command }`: un estado (`ok`, `warn`, `fail`, `info`), entero;
 * - `{ pairs: [[clave, valor]] }`: clave y valor, con las claves alineadas;
 * - `{ table: { columns, rows, id } }`: `id`, la columna que no se recorta;
 * - `{ list: [texto] }`;
 * - `{ next, text }`: la orden que sigue. No se parte: se copia entera.
 */
export function render(blocks, ui) {
  const { width, paint, symbols } = ui;
  const lines = [];
  const hang = (mark, text, color) => wrap(text, width - mark.length - 1)
    .forEach((line, index) => lines.push(`${index ? " ".repeat(mark.length) : color ? paint(color, mark) : mark} ${line}`));
  for (const block of blocks.flat().filter(Boolean)) {
    if (typeof block === "string") lines.push(...wrap(block, width));
    else if (block.title) lines.push(...(lines.length ? [""] : []), ...wrap(block.title, width).map((line) => paint("bold", line)));
    else if (block.status) {
      hang(symbols[block.status], block.text, STATUS_COLOR[block.status]);
      if (block.command) lines.push(`  ${paint("cyan", printable(block.command))}`);
    } else if (block.pairs) {
      const pairs = block.pairs.filter(([, value]) => value !== null && value !== undefined && value !== "");
      const label = Math.min(28, Math.max(0, ...pairs.map(([key]) => key.length)));
      for (const [key, value] of pairs) wrap(value, width - label - 2)
        .forEach((line, index) => lines.push(`${index ? " ".repeat(label) : paint("dim", clip(key, label, symbols.clip).padEnd(label))}  ${line}`));
    } else if (block.table) { if (block.table.rows.length) lines.push(...tableLines(block.table, width, ui)); }
    else if (block.list) for (const entry of block.list) hang(` ${symbols.bullet}`, entry);
    else if (block.next) {
      if (block.text) lines.push(...wrap(block.text, width));
      lines.push(`${symbols.next} ${paint("cyan", printable(block.next))}`);
    } else if (block.text) lines.push(...wrap(block.text, width).map((line) => paint(block.color, line)));
  }
  return lines.join("\n");
}
