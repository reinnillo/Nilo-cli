import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const RELEASE_NOTES = "docs/release-notes.md";
const DISTRIBUTABLE_ROOTS = ["assets/", "bin/", "src/", "templates/"];
const DISTRIBUTABLE_FILES = new Set(["package.json", "package-lock.json"]);

function git(args, cwd = root) {
  return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** Un tag de release: `vX.Y.Z` en la línea antigua y `nilo@X.Y.Z` desde 1.0.22 (L1). */
const RELEASE_TAG = /^(?:v|nilo@)\d+\.\d+\.\d+$/;

export function needsReleaseDocumentation(paths) {
  return paths.some((path) => DISTRIBUTABLE_FILES.has(path) || DISTRIBUTABLE_ROOTS.some((rootPath) => path.startsWith(rootPath)));
}

export function verifyReleaseDocumentation({ changedPaths, releaseNotes, version }) {
  if (!needsReleaseDocumentation(changedPaths)) return { ok: true, required: false };
  if (!changedPaths.includes(RELEASE_NOTES)) throw new Error(`RELEASE_DOCUMENTATION_REQUIRED: actualiza ${RELEASE_NOTES}`);
  const heading = new RegExp(`^##\\s+${String(version).replaceAll(".", "\\.")}(?:\\s|$)`, "m");
  if (!heading.test(releaseNotes)) throw new Error(`RELEASE_DOCUMENTATION_VERSION_REQUIRED: falta la sección ${version} en ${RELEASE_NOTES}`);
  return { ok: true, required: true };
}

/**
 * La release anterior es el tag de release más cercano en la historia de HEAD (L1,
 * 1.0.22), no el de número más alto: con la línea nueva, `v22.8.0` tiene un número
 * mayor que `nilo@1.0.22` y es anterior. Así vale dentro de una línea y en el salto.
 */
export function previousReleaseTag(cwd = root) {
  const missing = (detail) => new Error(`RELEASE_DOCUMENTATION_BASE_MISSING: no hay tag de release previo (vX.Y.Z o nilo@X.Y.Z): ${detail}`);
  let tag;
  try {
    tag = git(["describe", "--tags", "--abbrev=0", "--match", "v[0-9]*", "--match", "nilo@[0-9]*", "HEAD"], cwd);
  } catch (error) {
    throw missing(String(error.stderr ?? error.message).trim());
  }
  if (!RELEASE_TAG.test(tag)) throw missing(`el más cercano, ${tag}, no es X.Y.Z`);
  return tag;
}

export async function verifyReleaseDocumentationForHead() {
  const base = previousReleaseTag();
  const repositoryRoot = git(["rev-parse", "--show-toplevel"]);
  const prefix = `${relative(repositoryRoot, root).replaceAll("\\", "/")}/`;
  // Enteras (G1, 1.0.24): sin -z, git cita una ruta con tildes o comillas.
  const changedPaths = git(["diff", "-z", "--name-only", base, "--", "."])
    .split("\0").filter(Boolean)
    .map((path) => path.startsWith(prefix) ? path.slice(prefix.length) : path);
  const [releaseNotes, packageJson] = await Promise.all([
    readFile(resolve(root, RELEASE_NOTES), "utf8"),
    readFile(resolve(root, "package.json"), "utf8"),
  ]);
  const result = verifyReleaseDocumentation({ changedPaths, releaseNotes, version: JSON.parse(packageJson).version });
  return { ...result, base, changed_paths: changedPaths };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await verifyReleaseDocumentationForHead();
