import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { t } from "#core/texts";

/** Bibliotecas instaladas por npm, servidas sólo tras verificar el manifiesto. */
const require = createRequire(import.meta.url);
const dependencyDirectory = (name, directories) => directories?.[name] ?? dirname(require.resolve(name));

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
 * Comprueba las bibliotecas instaladas y que el manifiesto y los avisos viajen en el tarball.
 */
export async function vendorProblems(directory = VENDOR_DIRECTORY, { packed = null, packageDirectories = null } = {}) {
  const libraries = await vendorManifest(directory);
  const problems = [];
  const pkg = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"));
  for (const name of await readdir(directory)) {
    if (!NOT_LIBRARIES.has(name)) problems.push(`VENDOR-UNLISTED: ${name}`);
  }
  for (const library of libraries) {
    if (pkg.dependencies?.[library.package] !== library.version) problems.push(`VENDOR-VERSION-MISMATCH: ${library.file}`);
    let content;
    try { content = await readFile(join(dependencyDirectory(library.package, packageDirectories), library.file)); } catch {
      problems.push(`VENDOR-MISSING: ${library.file}`);
      continue;
    }
    if (sha256(content) !== library.sha256) problems.push(`VENDOR-SHA-MISMATCH: ${library.file}`);
    if (!content.subarray(0, 1024).toString("utf8").includes(library.license_header)) problems.push(`VENDOR-LICENSE-HEADER: ${library.file}`);
  }
  for (const name of NOT_LIBRARIES) if (packed && !packed.has(name)) problems.push(`VENDOR-NOT-PACKED: ${name}`);
  return problems;
}

/** El contenido de una librería del manifiesto, comprobado contra su sha256; `null` si no está en él. */
export async function vendorFile(file, directory = VENDOR_DIRECTORY, packageDirectories = null) {
  const library = (await vendorManifest(directory)).find((entry) => entry.file === file);
  if (!library) return null;
  const content = await readFile(join(dependencyDirectory(library.package, packageDirectories), library.file));
  if (sha256(content) !== library.sha256) throw new Error(t`VENDOR-SHA-MISMATCH: ${library.file} no casa con su sha256 del manifiesto`);
  return content.toString("utf8");
}
