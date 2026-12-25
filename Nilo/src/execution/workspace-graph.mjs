import { readFile } from "node:fs/promises";
import { dirname, join, posix, relative } from "node:path";
import { exists } from "#core/paths";
import { readJson, sha256 } from "#core/json";
import { projectTree } from "#core/project-boundary";
import { t } from "#core/texts";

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

const under = (path, directory) => directory === "." || path === directory || path.startsWith(`${directory}/`);

/**
 * Lo que afecta un cambio (BL1, 1.3.0): los paquetes que contienen las rutas
 * tocadas (el más interior de cada una) y, por el grafo, todos los que dependen
 * de ellos, directa o transitivamente. `paths` null o vacío no se sabe: todo
 * aplica. Es la única regla con que se elige qué comprobar de un bloque: la usan
 * las validaciones registradas y el `check` de arquitectura.
 */
export function affectedBy(graph, paths) {
  const touched = [...new Set((paths ?? []).map((path) => String(path).replaceAll("\\", "/").replace(/^\.\//, "")))];
  if (!touched.length) return { known: false, paths: [], packages: [] };
  const packages = graph?.packages ?? [];
  const byName = new Map(packages.map((entry) => [entry.name, entry]));
  const affected = new Set();
  for (const path of touched) {
    const owner = packages.filter((entry) => under(path, entry.path)).sort((left, right) => right.path.length - left.path.length)[0];
    if (owner) affected.add(owner.path);
  }
  const queue = [...affected];
  while (queue.length) {
    const current = queue.shift();
    const entry = packages.find((candidate) => candidate.path === current);
    for (const name of entry?.dependents ?? []) {
      const dependent = byName.get(name);
      if (dependent && !affected.has(dependent.path)) { affected.add(dependent.path); queue.push(dependent.path); }
    }
  }
  return { known: true, paths: touched, packages: [...affected].sort() };
}

/**
 * Si lo que comprueba `scope` cambia con `affected` (de `affectedBy`): la raíz,
 * sin scope o sin rutas conocidas, siempre; un paquete (por nombre o ruta), si
 * está afectado (y todos si cambió algo del paquete raíz, fuera de toda app); un directorio que no es paquete, si una ruta tocada está dentro
 * o contiene o está dentro de un paquete afectado. Una lista separada por comas
 * aplica si aplica cualquiera de sus partes. Devuelve el motivo cuando no aplica.
 */
export function scopeAffected(graph, affected, scope) {
  const value = typeof scope === "string" ? scope.trim().replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/$/, "") : "";
  if (!affected.known || !value || value === ".") return { applies: true };
  const parts = value.split(",").map((part) => part.trim()).filter(Boolean);
  for (const part of parts) {
    const pkg = resolveScopePackage(graph ?? { packages: [] }, part);
    if (pkg ? affected.packages.includes(pkg.path) || affected.packages.includes(".") || pkg.path === "."
      : affected.paths.some((path) => under(path, part)) || affected.packages.some((path) => under(path, part) || under(part, path))) return { applies: true };
  }
  return { applies: false, reason: t`${value} no contiene ${affected.paths.join(", ")} ni depende de lo que cambió` };
}
