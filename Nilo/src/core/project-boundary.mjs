import { existsSync, readdirSync } from "node:fs";
import { scopedExists } from "#core/read-scope";
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { t } from "#core/texts";

/**
 * El límite de la instalación (L1, 11.0.0; U3, 16.0.0): una unit, su
 * `code_unit` y el gate de escritura sólo escriben dentro de su instalación, en
 * cualquiera de los repos que hay bajo ella, porque cada uno se mide, se
 * commitea y firma con su cuenta (`#core/scm`). Hasta 16.0.0 el límite era el
 * repo y escribir en otro se le pedía al servicio que lo tenía. Una instalación
 * anidada es otra: escribir en ella es salir de esta. Aquí se responde una sola vez.
 */

const WINDOWS_DRIVE = /^[A-Za-z]:\//;
const normalized = (path) => String(path ?? "").trim().replaceAll("\\", "/");
const isAbsolutePath = (path) => path.startsWith("/") || WINDOWS_DRIVE.test(path) || isAbsolute(path);
const leavesParent = (child) => child === ".." || child.startsWith(`..${sep}`) || child.startsWith("../") || isAbsolute(child);

/** Si una ruta relativa sale de su raíz al resolverla (`../x`, `src/../../x`), sin mirar el disco. */
export function escapesRoot(path) {
  const clean = posix.normalize(normalized(path));
  return clean === ".." || clean.startsWith("../");
}

/** Si `path` —relativa al proyecto o absoluta— cae fuera de `root`. Una ruta vacía no es del proyecto. */
export function outsideProject(root, path) {
  const value = normalized(path);
  if (!value) return true;
  if (!isAbsolutePath(value)) return escapesRoot(value);
  return leavesParent(relative(resolve(root), resolve(value)));
}

/** La ruta como la ve el proyecto: relativa a `root` si está dentro, o tal cual si está fuera. */
export function projectRelative(root, path) {
  const value = normalized(path);
  if (!isAbsolutePath(value) || outsideProject(root, value)) return value;
  return relative(resolve(root), resolve(value)).replaceAll("\\", "/");
}

/** El remedio de una escritura fuera de la instalación. */
export const WRITE_OUTSIDE_REMEDY = t("una unit sólo escribe dentro de su instalación, en cualquier repo bajo ella; ",
  "otra instalación anidada trabaja lo suyo desde su raíz");

/** Lo que marca otra instalación de Nilo. */
export const INSTALLATION_MARKER = join(".Nilo", "config.json");

/** Lo que marca la raíz de otro repo: su Git o su Nilo. Una instantánea sin git no mide dentro. */
export const REPO_MARKERS = [".git", INSTALLATION_MARKER];

/**
 * Directorios que no son contenido del proyecto: control de versiones, estado
 * de Nilo y de los agentes, dependencias, salidas de build y cachés. El índice
 * del proyecto no los lee y una instantánea sin git no los mide.
 */
export const SKIP_DIRECTORIES = new Set([".git", ".Nilo", ".claude", ".codex", ".agents", "node_modules", ".next", ".nuxt", "dist", "build", "coverage", "vendor",
  "__pycache__", ".venv", "venv", "target", ".pytest_cache", ".output"]);

/**
 * Lo que impide listar un directorio sin que sea un fallo de Nilo: no tiene
 * permiso de lectura (el volumen de datos de otro servicio, #89) o desapareció
 * mientras se recorría. Como `git status`, se salta; cualquier otro error sube.
 */
const UNLISTABLE = new Set(["EACCES", "EPERM", "ENOENT"]);

/**
 * El contenido del proyecto bajo `root` (#89, 18.0.1): sus ficheros y
 * directorios, relativos con `/` y ordenados. Es el único recorrido de lo que
 * mide Nilo —el grafo de paquetes, la instantánea sin git, los repos anidados—:
 * salta `SKIP_DIRECTORIES`, no entra en un directorio con alguno de los
 * marcadores de `stopAt` (por defecto, otra instalación, que mide lo suyo) y
 * salta lo que no se puede listar. En `repositories` van los directorios con su
 * propio `.git`. Los marcadores salen del listado que ya se hizo (CE1, 1.8.0):
 * preguntarlos al disco costaba dos consultas más por directorio.
 */
export function projectTree(root, { stopAt = [INSTALLATION_MARKER] } = {}) {
  const files = [];
  const directories = [];
  const repositories = [];
  // Lo que no es contenido (`SKIP_DIRECTORIES`): dependencias, builds y cachés que hay instalados.
  const skipped = [];
  const queue = [""];
  while (queue.length) {
    const current = queue.shift();
    let entries;
    try {
      entries = readdirSync(current ? join(root, current) : root, { withFileTypes: true });
    } catch (error) {
      if (!UNLISTABLE.has(error.code)) throw error;
      if (current) directories.push(current);
      continue;
    }
    if (current) {
      const names = new Set(entries.map((entry) => entry.name));
      if (stopAt.some((marker) => names.has(marker.split(sep, 1)[0]) && (!marker.includes(sep) || existsSync(join(root, current, marker))))) continue;
      directories.push(current);
      if (names.has(".git")) repositories.push(current);
    }
    for (const entry of entries) {
      const path = current ? `${current}/${entry.name}` : entry.name;
      if (entry.isFile()) files.push(path);
      else if (entry.isDirectory() && SKIP_DIRECTORIES.has(entry.name)) skipped.push(path);
      else if (entry.isDirectory()) queue.push(path);
    }
  }
  return { files: files.sort(), directories: directories.sort(), repositories: repositories.sort(), skipped: skipped.sort() };
}

/**
 * La instalación anidada bajo `root` que contiene `path` (C2, 11.0.0), o null.
 * Las instalaciones se anidan (#86), así que «bajo la raíz» no basta: la ruta es
 * del primer directorio con `.Nilo/config.json` entre ella y `root`. Hasta 16.0.0
 * un `.git` también cortaba; ahora un repo anidado es de la instalación. De un
 * patrón se mira su parte estática; lo que no existe todavía no marca nada.
 */
async function nestedInstallationOf(root, path) {
  const base = resolve(root);
  const segments = projectRelative(root, path).split("/");
  const wildcard = segments.findIndex((segment) => /[*?[!{]/.test(segment));
  let directory = resolve(base, ...(wildcard < 0 ? segments : segments.slice(0, wildcard)));
  while (directory !== base && !leavesParent(relative(base, directory))) {
    // En un ámbito de lectura (1.0.24) cada marcador se pregunta una vez: una decisión mira las rutas de cada unit.
    if (await scopedExists(join(directory, INSTALLATION_MARKER))) return directory;
    directory = dirname(directory);
  }
  return null;
}

/**
 * El problema `WRITE-OUTSIDE-PROJECT` de las rutas de escritura de `paths` que
 * salen de la instalación `root` —o caen en una instalación anidada bajo ella—,
 * o null si todas están dentro, nombrando cada una.
 */
export async function writeOutsideProblem(root, label, paths = []) {
  const outside = [];
  for (const path of paths) if (outsideProject(root, path) || await nestedInstallationOf(root, path)) outside.push(path);
  if (!outside.length) return null;
  return t`WRITE-OUTSIDE-PROJECT: ${label} sale de la instalación: ${outside.join(", ")}; ${WRITE_OUTSIDE_REMEDY}`;
}
