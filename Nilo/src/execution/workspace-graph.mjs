import { readFile } from "node:fs/promises";
import { dirname, join, posix, relative } from "node:path";
import { exists } from "#core/paths";
import { readJson, sha256 } from "#core/json";
import { projectTree } from "#core/project-boundary";

const LOCKFILES = ["pnpm-lock.yaml", "package-lock.json", "yarn.lock", "bun.lock", "bun.lockb"];
const TOOLCHAIN_FILES = ["pnpm-workspace.yaml", "turbo.json", "nx.json", "tsconfig.json"];

/** Los `package.json` del contenido del proyecto (`projectTree`). */
function packageFiles(root) {
  return projectTree(root).files.filter((path) => posix.basename(path) === "package.json").map((path) => join(root, path));
}

async function fileFingerprint(path) {
  if (!(await exists(path))) return null;
  return sha256(await readFile(path));
}

export async function buildWorkspaceGraph(root) {
  const files = packageFiles(root);
  const packages = [];
  for (const file of files) {
    let manifest;
    try { manifest = await readJson(file); } catch { continue; }
    const path = relative(root, dirname(file)).replaceAll("\\", "/") || ".";
    const name = typeof manifest.name === "string" ? manifest.name : path;
    const declared = { ...manifest.dependencies, ...manifest.devDependencies, ...manifest.peerDependencies, ...manifest.optionalDependencies };
    packages.push({ name, path, private: manifest.private === true, declared_dependencies: Object.keys(declared).sort(), manifest_sha256: sha256(manifest) });
  }
  const names = new Set(packages.map((entry) => entry.name));
  for (const entry of packages) entry.dependencies = entry.declared_dependencies.filter((name) => names.has(name));
  for (const entry of packages) entry.dependents = packages.filter((candidate) => candidate.dependencies.includes(entry.name)).map((candidate) => candidate.name).sort();
  const lockfiles = [];
  for (const name of LOCKFILES) {
    const path = join(root, name);
    const digest = await fileFingerprint(path);
    if (digest) lockfiles.push({ path: name, sha256: digest });
  }
  const adapters = [];
  if (await exists(join(root, "pnpm-workspace.yaml"))) adapters.push("pnpm-workspace");
  if (await exists(join(root, "turbo.json"))) adapters.push("turborepo");
  if (await exists(join(root, "nx.json"))) adapters.push("nx");
  const toolchain_files = [];
  for (const name of TOOLCHAIN_FILES) {
    const digest = await fileFingerprint(join(root, name));
    if (digest) toolchain_files.push({ path: name, sha256: digest });
  }
  const body = { schema_version: "1.4.0", adapters, packages: packages.sort((a, b) => a.path.localeCompare(b.path)), lockfiles, toolchain_files };
  return { ...body, graph_sha256: sha256(body) };
}

export function resolveScopePackage(graph, scope) {
  const value = typeof scope === "string" ? scope.trim() : "";
  if (!value || value === "." || value.includes(",")) return null;
  return graph.packages.find((entry) => entry.name === value)
    ?? graph.packages.find((entry) => entry.path === value)
    ?? null;
}
