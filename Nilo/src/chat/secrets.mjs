import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { SECRET_READ_RULES, isSecretFile } from "#governance/delicate-actions";
import { redactUntrustedText } from "#core/untrusted-text";

/**
 * Los ficheros con claves de un proyecto (OF1 y EV1, 1.8.0): lo que de ellos no puede
 * llegar al chat ni al agente. En el encierro están tapados (`#chat/wall`); donde no lo
 * hay, o si el propietario los permite, queda la regla de no leerlos.
 *
 * Se conocen por su nombre: una clave guardada con otro, o en el historial de git, se lee.
 */

/** Las plantillas se escriben para leerse: no llevan claves. */
const TEMPLATE = /\.(?:example|sample|template|dist|defaults?)$/i;
export const isSecretName = (name) => (/^\.env(?:$|[.-])/i.test(name) && !TEMPLATE.test(name)) || (isSecretFile(name) && !TEMPLATE.test(name));

/** Lo mismo para las herramientas de Claude Code, que se niegan por patrón y no saben exceptuar una plantilla. */
export const SECRET_RULES = Object.freeze([...["", ".local", ".*.local", ".prod", ".production", ".dev", ".development", ".stage", ".staging", ".test"].flatMap((name) => [`Read(**/.env${name})`, `Edit(**/.env${name})`]),
  "Read(**/*.key)", "Edit(**/*.key)", "Edit(**/*.pem)", ...SECRET_READ_RULES]);

/** Las rutas de los que hay en un proyecto, sin entrar en las dependencias ni en git. */
export async function secretFiles(root) {
  const found = [];
  const walk = async (directory) => {
    const inner = [];
    for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) { if (!["node_modules", ".git"].includes(entry.name)) inner.push(walk(path)); }
      else if (isSecretName(entry.name)) found.push(path);
    }
    await Promise.all(inner);
  };
  await walk(root);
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
