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
 * No es un parser de TOML: localiza la cabecera de cada tabla y su clave, la
 * pone o la quita, y deja cada otra línea como estaba. Una tabla que ya existe
 * recibe la clave dentro; si no existe, se añade al final.
 */
export const CODEX_SETTINGS = Object.freeze([
  { table: "features", key: "default_mode_request_user_input", value: "true" },
  { table: "shell_environment_policy.set", key: "NILO_PROVIDER", value: "\"codex\"" },
]);

const header = (line) => line.trim().match(/^\[\s*([^\][]+?)\s*\]\s*(?:#.*)?$/)?.[1].replace(/\s*\.\s*/g, ".") ?? null;
const valueOf = (line) => line.split("=").slice(1).join("=").replace(/#.*$/, "").trim();
const keyOf = (line) => line.trim().match(/^"?([A-Za-z0-9_-]+)"?\s*=/)?.[1] ?? null;

/** Dónde empieza y termina el cuerpo de una tabla (`[nombre]`), o `null` si no está. */
function tableRange(lines, table) {
  const start = lines.findIndex((line) => header(line) === table);
  if (start < 0) return null;
  let end = start + 1;
  while (end < lines.length && header(lines[end]) === null && !/^\s*\[\[/.test(lines[end])) end += 1;
  return { start, end };
}

/** El TOML con las claves de Nilo puestas, y si cambió. */
export function withNiloSettings(text = "") {
  const lines = String(text ?? "").replace(/\r\n/g, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  for (const { table, key, value } of CODEX_SETTINGS) {
    const range = tableRange(lines, table);
    const line = `${key} = ${value}`;
    if (!range) {
      if (lines.length && lines.at(-1).trim() !== "") lines.push("");
      lines.push(`[${table}]`, line);
      continue;
    }
    const at = lines.slice(range.start + 1, range.end).findIndex((entry) => keyOf(entry) === key);
    if (at >= 0) lines[range.start + 1 + at] = line;
    else {
      // Tras la última línea con contenido de la tabla, no tras sus líneas en blanco.
      let insert = range.end;
      while (insert > range.start + 1 && lines[insert - 1].trim() === "") insert -= 1;
      lines.splice(insert, 0, line);
    }
  }
  const next = `${lines.join("\n")}\n`;
  return { text: next, changed: next !== String(text ?? "").replace(/\r\n/g, "\n") };
}

/** El TOML sin las claves de Nilo; una tabla que se queda vacía desaparece. */
export function withoutNiloSettings(text = "") {
  const lines = String(text ?? "").replace(/\r\n/g, "\n").split("\n");
  for (const { table, key, value } of CODEX_SETTINGS) {
    const range = tableRange(lines, table);
    if (!range) continue;
    const at = lines.slice(range.start + 1, range.end).findIndex((entry) => keyOf(entry) === key && valueOf(entry) === value);
    if (at < 0) continue;
    lines.splice(range.start + 1 + at, 1);
    const body = lines.slice(range.start + 1, range.end - 1);
    if (body.every((entry) => entry.trim() === "")) lines.splice(range.start, range.end - 1 - range.start);
  }
  const next = lines.join("\n").replace(/\n{3,}/g, "\n\n").replace(/^\n+/, "").replace(/\n*$/, "");
  return next.trim() ? `${next}\n` : "";
}

/** ¿Tiene el TOML las claves de Nilo con su valor? */
export function hasNiloSettings(text = "") {
  const lines = String(text ?? "").replace(/\r\n/g, "\n").split("\n");
  return CODEX_SETTINGS.every(({ table, key, value }) => {
    const range = tableRange(lines, table);
    return Boolean(range) && lines.slice(range.start + 1, range.end)
      .some((entry) => keyOf(entry) === key && valueOf(entry) === value);
  });
}
