import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { SECRET_READ_RULES } from "#governance/delicate-actions";
import { KEY_PATTERNS, credentialIn, redactUntrustedText } from "#core/untrusted-text";

/**
 * Los ficheros con claves de un proyecto (OF1 y EV1, 1.8.0): lo que de ellos no puede
 * llegar al chat ni al agente. En el encierro están tapados (`#chat/wall`); donde no lo
 * hay, o si el propietario los permite, queda la regla de no leerlos.
 *
 * Cuáles son lo dice `credentialFile` (`#core/untrusted-text`), el mismo que decide qué no se guarda (SE1, 1.8.5): una clave
 * con un nombre cualquiera, o en el historial de git, se lee.
 */

/** Lo mismo para las herramientas de Claude Code, que se niegan por patrón: no saben exceptuar una plantilla ni un certificado público. */
export const SECRET_RULES = Object.freeze([...["", ".local", ".*.local", ".prod", ".production", ".dev", ".development", ".stage", ".staging", ".test"].flatMap((name) => [`Read(**/.env${name})`, `Edit(**/.env${name})`]),
  ...KEY_PATTERNS.map((name) => `Edit(**/${name})`), ...SECRET_READ_RULES]);

/** Las rutas de los que hay en un proyecto, sin entrar en las dependencias ni en git. */
export async function secretFiles(root) {
  const found = [];
  const walk = async (directory) => {
    const inner = [];
    const entries = await readdir(join(root, directory), { withFileTypes: true }).catch(() => []);
    // Un entorno de Python puede llamarse `.env`: es lo instalado, no claves.
    if (entries.some((entry) => entry.name === "pyvenv.cfg")) return;
    for (const entry of entries) {
      const path = directory ? `${directory}/${entry.name}` : entry.name;
      if (entry.isDirectory()) { if (!["node_modules", ".git"].includes(entry.name)) inner.push(walk(path)); }
      else if (credentialIn(root, path)) found.push(join(root, path));
    }
    await Promise.all(inner);
  };
  await walk("");
  return found.sort();
}

/** De un fichero de variables, las que son claves: por su nombre, o porque un valor así de largo y sin espacios no es otra cosa. */
const secretValues = (text) => [...text.matchAll(/^\s*(?:export\s+)?([\w.]+)\s*=\s*(["']?)(.*?)\2\s*$/gm)]
  .filter(([, name, , value]) => value.length >= 6 && (/key|token|secret|pass|pwd|credential|auth|private|dsn|salt/i.test(name) || /^\S{24,}$/.test(value))).map(([, , , value]) => value);

/** Tapa en un texto las claves de los ficheros del proyecto y cualquier otra con forma conocida. */
export async function maskSecrets(root, text) {
  const values = [];
  for (const path of await secretFiles(root)) values.push(...secretValues(await readFile(path, "utf8").catch(() => "")));
  return redactUntrustedText(values.sort((a, b) => b.length - a.length).reduce((clean, value) => clean.replaceAll(value, "***"), text));
}
