import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Las librerías de navegador de terceros (R1, 22.3.0). Viajan como ficheros en
 * `assets/view/vendor/`, no como dependencias npm: Nilo no tiene dependencias en
 * ejecución y el navegador no lee `node_modules`. `manifest.json` es la única
 * fuente de lo que hay: nombre, versión, licencia, el texto que su cabecera de
 * licencia conserva (`license_header`), fichero y sha256. El servidor
 * sólo sirve lo que está en el manifiesto, cada carga comprueba su sha256 y
 * `verify:package` comprueba lo mismo sobre lo que va en el tarball.
 */

export const VENDOR_DIRECTORY = fileURLToPath(new URL("../../assets/view/vendor/", import.meta.url));
const MANIFEST = "manifest.json";
/** Lo que vive en la carpeta sin ser una librería. */
const NOT_LIBRARIES = new Set([MANIFEST, "LICENSES.md"]);

const sha256 = (content) => createHash("sha256").update(content).digest("hex");

export async function vendorManifest(directory = VENDOR_DIRECTORY) {
  const manifest = JSON.parse(await readFile(join(directory, MANIFEST), "utf8"));
  return manifest.libraries;
}

/**
 * Lo que no cuadra en la carpeta: un fichero que no casa con su sha256, que
 * perdió su cabecera de licencia, que no está en el manifiesto o, con `packed`
 * (las rutas del tarball relativas a `assets/view/vendor/`), que no va en él.
 */
export async function vendorProblems(directory = VENDOR_DIRECTORY, { packed = null } = {}) {
  const libraries = await vendorManifest(directory);
  const problems = [];
  const listed = new Set(libraries.map((library) => library.file));
  for (const name of await readdir(directory)) {
    if (!NOT_LIBRARIES.has(name) && !listed.has(name)) problems.push(`VENDOR-UNLISTED: ${name}`);
  }
  for (const library of libraries) {
    let content;
    try { content = await readFile(join(directory, library.file)); } catch {
      problems.push(`VENDOR-MISSING: ${library.file}`);
      continue;
    }
    if (sha256(content) !== library.sha256) problems.push(`VENDOR-SHA-MISMATCH: ${library.file}`);
    if (!content.subarray(0, 1024).toString("utf8").includes(library.license_header)) problems.push(`VENDOR-LICENSE-HEADER: ${library.file}`);
    if (packed && !packed.has(library.file)) problems.push(`VENDOR-NOT-PACKED: ${library.file}`);
  }
  for (const name of NOT_LIBRARIES) if (packed && !packed.has(name)) problems.push(`VENDOR-NOT-PACKED: ${name}`);
  return problems;
}

/** El contenido de una librería del manifiesto, comprobado contra su sha256; `null` si no está en él. */
export async function vendorFile(file, directory = VENDOR_DIRECTORY) {
  const library = (await vendorManifest(directory)).find((entry) => entry.file === file);
  if (!library) return null;
  const content = await readFile(join(directory, library.file));
  if (sha256(content) !== library.sha256) throw new Error(`VENDOR-SHA-MISMATCH: ${library.file} no casa con su sha256 del manifiesto`);
  return content.toString("utf8");
}
