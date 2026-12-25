import { usageError } from "#core/error-class";
import { t } from "#core/texts";
/**
 * Un comando declarado como texto, partido en ejecutable y argumentos sin
 * shell: comillas simples y dobles, y nada de redirecciones, tuberías ni
 * saltos de línea. Vive aparte porque lo leen la ejecución y la regla del cwd
 * (`#execution/operation-cwd`), y la ejecución importa esa regla.
 */
export function parseCommand(command) {
  if (typeof command !== "string" || !command.trim()) throw usageError(t("command debe ser texto no vacío"));
  if (/\r|\n|\0/.test(command)) throw new Error(t("command contiene controles no permitidos"));
  const tokens = [];
  const pattern = /"((?:\\.|[^"\\])*)"|'([^']*)'|([^\s]+)/g;
  let match;
  let consumed = 0;
  while ((match = pattern.exec(command))) {
    if (command.slice(consumed, match.index).trim()) throw new Error(t("command contiene sintaxis no soportada"));
    const token = match[1] !== undefined ? match[1].replace(/\\"/g, '"') : match[2] !== undefined ? match[2] : match[3];
    tokens.push(token);
    consumed = pattern.lastIndex;
  }
  if (command.slice(consumed).trim() || !tokens.length) throw new Error(t("command no se pudo tokenizar"));
  return { executable: tokens[0], args: tokens.slice(1) };
}
