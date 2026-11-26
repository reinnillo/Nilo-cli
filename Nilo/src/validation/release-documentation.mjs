import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compareReleases } from "#core/release-order";

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const RELEASE_NOTES = "docs/release-notes.md";
const DISTRIBUTABLE_ROOTS = ["assets/", "bin/", "src/", "templates/"];
const DISTRIBUTABLE_FILES = new Set(["package.json", "package-lock.json"]);

function git(args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true }).trim();
}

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

function previousReleaseTag() {
  const tags = git(["tag", "--merged", "HEAD"])
    .split(/\r?\n/).filter((tag) => /^v\d+\.\d+\.\d+$/.test(tag));
  if (!tags.length) throw new Error("RELEASE_DOCUMENTATION_BASE_MISSING: no hay tag semver previo");
  const release = (tag) => ({ version: tag.slice(1) });
  return tags.sort((a, b) => compareReleases(release(b), release(a)))[0];
}

export async function verifyReleaseDocumentationForHead() {
  const base = previousReleaseTag();
  const repositoryRoot = git(["rev-parse", "--show-toplevel"]);
  const prefix = `${relative(repositoryRoot, root).replaceAll("\\", "/")}/`;
  const changedPaths = git(["diff", "--name-only", base, "--", "."])
    .split(/\r?\n/).filter(Boolean)
    .map((path) => path.startsWith(prefix) ? path.slice(prefix.length) : path);
  const [releaseNotes, packageJson] = await Promise.all([
    readFile(resolve(root, RELEASE_NOTES), "utf8"),
    readFile(resolve(root, "package.json"), "utf8"),
  ]);
  const result = verifyReleaseDocumentation({ changedPaths, releaseNotes, version: JSON.parse(packageJson).version });
  return { ...result, base, changed_paths: changedPaths };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await verifyReleaseDocumentationForHead();
