import { readdir, readFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { exists, safeRelativePath } from "./paths.mjs";
import { readJson, sha256 } from "./json.mjs";

const SKIP = new Set([".git", ".harness", "node_modules", ".next", "dist", "build", "coverage"]);
const LOCKFILES = ["pnpm-lock.yaml", "package-lock.json", "yarn.lock", "bun.lock", "bun.lockb"];
const TOOLCHAIN_FILES = ["pnpm-workspace.yaml", "turbo.json", "nx.json", "tsconfig.json"];

async function packageFiles(root) {
  const found = [];
  const queue = [root];
  while (queue.length) {
    const directory = queue.shift();
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.isDirectory() && !SKIP.has(entry.name)) queue.push(join(directory, entry.name));
      if (entry.isFile() && entry.name === "package.json") found.push(join(directory, entry.name));
    }
  }
  return found.sort();
}

async function fileFingerprint(path) {
  if (!(await exists(path))) return null;
  return sha256(await readFile(path));
}

export async function buildWorkspaceGraph(root) {
  const files = await packageFiles(root);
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

export function packageForPath(graph, path) {
  const normalized = safeRelativePath(path);
  return [...graph.packages].sort((a, b) => b.path.length - a.path.length)
    .find((entry) => entry.path === "." || normalized === entry.path || normalized.startsWith(`${entry.path}/`)) ?? null;
}

export function affectedWorkspaceNames(graph, changedPaths) {
  const direct = new Set(changedPaths.map((path) => packageForPath(graph, path)?.name).filter(Boolean));
  const affected = new Set(direct);
  const queue = [...direct];
  while (queue.length) {
    const current = queue.shift();
    const node = graph.packages.find((entry) => entry.name === current);
    for (const dependent of node?.dependents ?? []) if (!affected.has(dependent)) { affected.add(dependent); queue.push(dependent); }
  }
  return { direct: [...direct].sort(), transitive: [...affected].sort() };
}

export function dependencyClosure(graph, packageNames) {
  const closure = new Set(packageNames);
  const queue = [...packageNames];
  while (queue.length) {
    const current = queue.shift();
    const node = graph.packages.find((entry) => entry.name === current);
    for (const dependency of node?.dependencies ?? []) if (!closure.has(dependency)) { closure.add(dependency); queue.push(dependency); }
  }
  return [...closure].sort();
}

export function resolveScopePackage(graph, scope) {
  const value = typeof scope === "string" ? scope.trim() : "";
  if (!value || value === "." || value.includes(",")) return null;
  return graph.packages.find((entry) => entry.name === value)
    ?? graph.packages.find((entry) => entry.path === value)
    ?? null;
}
