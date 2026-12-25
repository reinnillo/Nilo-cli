import { readFileSync, realpathSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { compareReleases } from "#core/release-order";
import { PRODUCT_NAME, RELEASE_LINE, VERSION } from "#core/version";

const OWN = fileURLToPath(new URL("../../bin/nilo.mjs", import.meta.url));

/** La copia que `npx` baja para una vez: npm la borra al limpiar su caché. */
export const temporaryCopy = (path) => path.split(/[\\/]/).includes("_npx");

/** La orden `nilo` instalada en esa carpeta del PATH, si es la de este paquete y no es anterior a ésta. */
function installedIn(directory, platform) {
  try {
    // npm deja en POSIX un enlace al fichero, y en Windows una orden al lado de sus paquetes.
    const entry = realpathSync(platform === "win32" ? join(directory, "node_modules", PRODUCT_NAME, "bin", "nilo.mjs") : join(directory, "nilo"));
    const { name, version } = JSON.parse(readFileSync(join(dirname(dirname(entry)), "package.json"), "utf8"));
    return name === PRODUCT_NAME && !temporaryCopy(entry) && compareReleases({ version, line: RELEASE_LINE }, { version: VERSION, line: RELEASE_LINE }) >= 0 ? entry : null;
  } catch { return null; }
}

/**
 * La ruta de Nilo que se puede dejar escrita (1.8.0): los hooks, la credencial de git y
 * los temporizadores la guardan y la usan meses después. Es la de este mismo programa,
 * salvo que corra desde `npx`: entonces, la de la orden `nilo` instalada, si la hay.
 */
export function cliEntry({ own = OWN, env = process.env, platform = process.platform } = {}) {
  if (!temporaryCopy(own)) return own;
  for (const directory of (env.PATH ?? env.Path ?? "").split(delimiter).filter((path) => path && !temporaryCopy(path))) {
    const entry = installedIn(directory, platform);
    if (entry) return entry;
  }
  return own;
}
