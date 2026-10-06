import { readdir, readlink, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { readHarnessConfig } from "#install/install";
import { projectIsolation } from "#execution/isolation";

function staticPath(pattern) {
  if (typeof pattern !== "string" || !pattern.trim() || isAbsolute(pattern) || /\0/.test(pattern)) return null;
  const slash = pattern.trim().replaceAll("\\", "/");
  const wildcard = slash.search(/[*!?[]/);
  return wildcard < 0 ? slash : slash.slice(0, wildcard).replace(/\/$/, "") || ".";
}

function contains(parent, child) {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== "..");
}

function configuredMounts(root, config) {
  return (config?.execution?.runners?.docker?.extra_mounts ?? [])
    .filter((entry) => typeof entry?.host_path === "string" && typeof entry.read_only === "boolean")
    .map((entry) => ({ ...entry, absolute: resolve(root, entry.host_path) }));
}

function scopePaths(item) {
  const unit = item.code_unit?.scope ?? {};
  return [
    ...((item.read_set ?? []).map((path) => ({ path, mode: "read" }))),
    ...((unit.read_paths ?? []).map((path) => ({ path, mode: "read" }))),
    ...((item.write_set ?? []).map((path) => ({ path, mode: "write" }))),
    ...((unit.write_paths ?? []).map((path) => ({ path, mode: "write" }))),
  ];
}

/**
 * Clasifica la superficie declarada sin configurar nada ni abrir Docker. Un
 * patrón interno no aparece; uno externo exige exactamente el mount y modo que
 * lo cubrirían. Las rutas ambiguas se tratan como déficit, nunca como permiso.
 */
export function mountScopeDeficits(root, config, items) {
  const mounts = configuredMounts(root, config);
  const deficits = [];
  for (const item of items) {
    const seen = new Set();
    for (const entry of scopePaths(item)) {
      const base = staticPath(entry.path);
      if (!base) continue;
      const target = resolve(root, base);
      if (contains(root, target)) continue;
      const mount = mounts.find((candidate) => contains(candidate.absolute, target));
      const code = !mount ? "EXTERNAL-MOUNT-REQUIRED"
        : entry.mode === "write" && mount.read_only ? "EXTERNAL-MOUNT-WRITE-REQUIRED" : null;
      if (!code) continue;
      const key = `${item.id}|${entry.mode}|${entry.path}|${code}`;
      if (!seen.has(key)) deficits.push({ unit_id: item.id, path: entry.path, mode: entry.mode, code,
        mount: mount ? { host_path: mount.host_path, read_only: mount.read_only } : null });
      seen.add(key);
    }
  }
  return deficits;
}

/** `--extra-mount` que cubriría el déficit; la ruta es la parte estática del patrón. */
export function mountFlagFor(deficit) {
  return `--extra-mount ${staticPath(deficit.path)}:${deficit.mode === "write" ? "read-write" : "read-only"}`;
}

export async function externalMountDiagnostics(root, items) {
  const config = await readHarnessConfig(root);
  // En el host una ruta hermana no necesita mount: sólo el contenedor la oculta (H1, 9.0.0).
  return projectIsolation(config) === "docker" ? mountScopeDeficits(root, config, items) : [];
}

/**
 * Los `node_modules` que Node recorre desde la superficie de la unit: el de cada
 * directorio de su alcance y el de cada antecesor, hasta la raíz del proyecto.
 */
async function resolutionModules(root, item) {
  const found = new Set();
  for (const entry of scopePaths(item)) {
    const base = staticPath(entry.path);
    if (!base) continue;
    let directory = resolve(root, base);
    if (!contains(root, directory)) continue;
    for (;;) {
      const modules = join(directory, "node_modules");
      if (await isDirectory(modules)) found.add(modules);
      if (directory === root) break;
      directory = dirname(directory);
    }
  }
  return [...found].sort();
}

const isDirectory = (path) => stat(path).then((info) => info.isDirectory(), () => false);

/** Enlaces de primer nivel y de cada scope (`@x/y`) de un `node_modules`. */
async function moduleLinks(modules) {
  const links = [];
  const visit = async (directory, depth) => {
    for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink()) links.push({ path, target: await readlink(path) });
      else if (depth === 0 && entry.isDirectory() && entry.name.startsWith("@")) await visit(path, 1);
    }
  };
  await visit(modules, 0);
  return links;
}

/**
 * Dependencias enlazadas fuera del proyecto que el runner no ve (#76, #77).
 *
 * Un `file:` de npm enlaza en `node_modules` un directorio de fuera del
 * proyecto. El runner monta el proyecto en `/workspace` y cada hermano en su ruta
 * del host, así que un enlace absoluto resuelve si hay un mount que cubre su
 * destino, y uno relativo que sale del proyecto nunca: en el contenedor sube desde
 * `/workspace`, no desde la ruta del host. Sin esto, el import fallaba como un
 * FAIL del candidato (Vite `Failed to resolve import`) y gastaba rondas. Se mide
 * en disco, no se lee del stderr de ninguna herramienta.
 *
 * Lee disco: la usan la auditoría que falla y el doctor, no `next`, que corre en
 * cada hook.
 */
export async function dependencyLinkDeficits(root, config, items) {
  const mounts = configuredMounts(root, config);
  const deficits = [];
  for (const item of items) {
    const seen = new Set();
    for (const modules of await resolutionModules(root, item)) {
      for (const link of await moduleLinks(modules)) {
        const target = isAbsolute(link.target) ? resolve(link.target) : resolve(dirname(link.path), link.target);
        if (contains(root, target)) continue;
        const code = !isAbsolute(link.target) ? "EXTERNAL-LINK-RELATIVE"
          : mounts.some((mount) => contains(mount.absolute, target)) ? null : "EXTERNAL-MOUNT-REQUIRED";
        if (!code) continue;
        const path = relative(root, target).replaceAll("\\", "/");
        const key = `${code}|${path}`;
        if (seen.has(key)) continue;
        seen.add(key);
        deficits.push({ unit_id: item.id, path, mode: "read", code, mount: null, source: "dependency-link",
          link: relative(root, link.path).replaceAll("\\", "/"),
          detail: code === "EXTERNAL-LINK-RELATIVE"
            ? `${relative(root, link.path).replaceAll("\\", "/")} enlaza ${path} con una ruta relativa que sale del proyecto: en el runner sube desde /workspace `
              + "y ningún mount la resuelve; declara la dependencia con su ruta absoluta (file:/ruta) y monta ese directorio"
            : `${relative(root, link.path).replaceAll("\\", "/")} enlaza ${target}, fuera del proyecto y sin mount: ${mountFlagFor({ path, mode: "read" })}` });
      }
    }
  }
  return deficits;
}

/** Todo lo que la unit necesita ver en el runner y no está montado: su superficie declarada y sus dependencias enlazadas. */
export async function runnerVisibilityDiagnostics(root, items) {
  const config = await readHarnessConfig(root);
  if (projectIsolation(config) !== "docker") return [];
  return [...mountScopeDeficits(root, config, items), ...await dependencyLinkDeficits(root, config, items)];
}
