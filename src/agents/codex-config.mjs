/**
 * Lo que Nilo escribe en `.codex/config.toml` (X2, 12.0.0), sin tocar lo ajeno.
 *
 * Dos claves, cada una en su tabla:
 * - `[features] default_mode_request_user_input = true`: la herramienta de
 *   opción múltiple de Codex (`request_user_input`) también fuera del modo plan,
 *   que es como Nilo pregunta al propietario;
 * - `[shell_environment_policy.set] NILO_PROVIDER = "codex"`: los comandos de
 *   Nilo saben que los ejecuta Codex (la forma de las preguntas, P1).
 *
 * Al escribir no es un parser de TOML: localiza la cabecera de cada tabla y su clave, la
 * pone o la quita, y deja cada otra línea como estaba. Para leer está `tomlTables`. Una tabla que ya existe
 * recibe la clave dentro; si no existe, se añade al final.
 *
 * Qué claves son de Nilo no se decide aquí (A1, 22.4.1): lo dice el registro de
 * la integración (`settingsOwnership` en `#agents/hooks`). Este módulo sólo lee
 * y escribe valores por clave plana `tabla.clave`.
 */
export const CODEX_SETTINGS = Object.freeze([
  { table: "features", key: "default_mode_request_user_input", value: "true" },
  { table: "shell_environment_policy.set", key: "NILO_PROVIDER", value: "\"codex\"" },
]);

/** Lo que Nilo escribe hoy, por clave plana `tabla.clave` y con el valor TOML tal cual. */
export const codexWrites = () => Object.fromEntries(CODEX_SETTINGS.map(({ table, key, value }) => [`${table}.${key}`, value]));

const header = (line) => line.trim().match(/^\[\s*([^\][]+?)\s*\]\s*(?:#.*)?$/)?.[1].replace(/\s*\.\s*/g, ".") ?? null;
const valueOf = (line) => line.split("=").slice(1).join("=").replace(/#.*$/, "").trim();
const keyOf = (line) => line.trim().match(/^"?([A-Za-z0-9_-]+)"?\s*=/)?.[1] ?? null;
/** La tabla y la clave de una clave plana: la clave es lo que sigue al último punto. */
const split = (flat) => ({ table: flat.slice(0, flat.lastIndexOf(".")), key: flat.slice(flat.lastIndexOf(".") + 1) });
const linesOf = (text) => String(text ?? "").replace(/\r\n/g, "\n").split("\n");

/** Dónde empieza y termina el cuerpo de una tabla (`[nombre]`), o `null` si no está. */
function tableRange(lines, table) {
  const start = lines.findIndex((line) => header(line) === table);
  if (start < 0) return null;
  let end = start + 1;
  while (end < lines.length && header(lines[end]) === null && !/^\s*\[\[/.test(lines[end])) end += 1;
  return { start, end };
}

/** El valor actual de cada clave plana, o `undefined` si no está. */
export function codexSettingValues(text, keys) {
  const lines = linesOf(text);
  return Object.fromEntries(keys.map((flat) => {
    const { table, key } = split(flat);
    const range = tableRange(lines, table);
    const line = range ? lines.slice(range.start + 1, range.end).find((entry) => keyOf(entry) === key) : undefined;
    return [flat, line === undefined ? undefined : valueOf(line)];
  }));
}

/**
 * El TOML con cada clave plana puesta a su valor, o quitada si el valor es
 * `undefined` (una tabla que se queda vacía desaparece), y si cambió.
 */
export function withCodexSettings(text, values) {
  const original = String(text ?? "").replace(/\r\n/g, "\n");
  const lines = linesOf(text);
  if (lines.at(-1) === "") lines.pop();
  let removed = false;
  for (const [flat, value] of Object.entries(values)) {
    const { table, key } = split(flat);
    const range = tableRange(lines, table);
    const at = range ? lines.slice(range.start + 1, range.end).findIndex((entry) => keyOf(entry) === key) : -1;
    if (value === undefined) {
      if (at < 0) continue;
      removed = true;
      lines.splice(range.start + 1 + at, 1);
      const body = lines.slice(range.start + 1, range.end - 1);
      if (body.every((entry) => entry.trim() === "")) lines.splice(range.start, range.end - 1 - range.start);
      continue;
    }
    const line = `${key} = ${value}`;
    if (!range) {
      if (lines.length && lines.at(-1).trim() !== "") lines.push("");
      lines.push(`[${table}]`, line);
    } else if (at >= 0) lines[range.start + 1 + at] = line;
    else {
      // Tras la última línea con contenido de la tabla, no tras sus líneas en blanco.
      let insert = range.end;
      while (insert > range.start + 1 && lines[insert - 1].trim() === "") insert -= 1;
      lines.splice(insert, 0, line);
    }
  }
  // Quitar una tabla deja huecos: sólo entonces se compactan las líneas en blanco.
  const joined = lines.join("\n");
  const body = removed ? joined.replace(/\n{3,}/g, "\n\n").replace(/^\n+/, "").replace(/\n*$/, "") : joined;
  const next = body.trim() ? `${body}\n` : "";
  return { text: next, changed: next !== original };
}

/** ¿Tiene el TOML las claves de Nilo con su valor? */
export function hasNiloSettings(text = "") {
  const current = codexSettingValues(text, Object.keys(codexWrites()));
  return Object.entries(codexWrites()).every(([flat, value]) => current[flat] === value);
}

/** Las claves de un encabezado de tabla TOML, con sus comillas resueltas: `projects.'C:\x'` → `["projects", "C:\\x"]`. */
function headerKeys(header) {
  const keys = [];
  let index = 0;
  while (index < header.length) {
    const char = header[index];
    if (char === "." || char === " ") { index += 1; continue; }
    if (char === "'" || char === "\"") {
      const close = header.indexOf(char, index + 1);
      keys.push(header.slice(index + 1, close === -1 ? undefined : close));
      index = close === -1 ? header.length : close + 1;
    } else {
      const end = header.slice(index).search(/[.\s]/);
      keys.push(end === -1 ? header.slice(index) : header.slice(index, index + end));
      index = end === -1 ? header.length : index + end;
    }
  }
  return keys;
}

/** Un valor TOML sencillo: texto entre comillas, booleano o número. Lo demás, su texto. */
function scalar(raw) {
  const value = raw.replace(/\s+#.*$/, "").trim();
  if (/^".*"$/.test(value) || /^'.*'$/.test(value)) return value.slice(1, -1);
  if (value === "true" || value === "false") return value === "true";
  return Number.isFinite(Number(value)) ? Number(value) : value;
}

/** Las tablas de un TOML con sus claves sencillas: `[{ keys, values }]`. Basta para leer lo que decide la confianza. */
export function tomlTables(text) {
  const tables = [{ keys: [], values: {} }];
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const header = /^\s*\[([^[\]]+)\]\s*$/.exec(line);
    if (header) { tables.push({ keys: headerKeys(header[1].trim()), values: {} }); continue; }
    const pair = /^\s*([A-Za-z0-9_-]+|"[^"]*"|'[^']*')\s*=\s*(.+)$/.exec(line);
    if (pair) tables.at(-1).values[pair[1].replace(/^["']|["']$/g, "")] = scalar(pair[2]);
  }
  return tables;
}
