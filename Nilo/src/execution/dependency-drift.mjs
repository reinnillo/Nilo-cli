import { readFile, stat } from "node:fs/promises";
import { join, posix } from "node:path";
import { safeRelativePath } from "#core/paths";
import { t } from "#core/texts";

/**
 * ¿Lo instalado es lo que fija el lockfile? (H3, 9.0.0)
 *
 * Sin imagen de runner, las pruebas corren contra las dependencias del árbol. Una
 * dependencia declarada y sin instalar hacía fallar la aceptación y el fallo se
 * cargaba al candidato: gastaba ronda o mandaba al debugger a buscar un culpable
 * que no había. Este módulo es el dueño de esa pregunta, y la responde antes de
 * cada comando de la unit con el registro que deja el propio gestor.
 *
 * Nilo no instala: en el árbol compartido, reinstalar mientras otros developers
 * prueban les rompe la ejecución. Dice el comando y lo ejecuta el orchestrator.
 */

const NPM_LOCKFILES = ["npm-shrinkwrap.json", "package-lock.json"];

async function readJsonFile(path) {
  try { return JSON.parse(await readFile(path, "utf8")); } catch { return null; }
}

async function mtime(path) {
  try { return (await stat(path)).mtimeMs; } catch { return null; }
}

/** El comando de instalación del gestor, en el directorio del lockfile. */
function installCommand(manager, directory) {
  if (directory === ".") return `${manager} install`;
  if (manager === "npm") return `npm install --prefix ${directory}`;
  if (manager === "pnpm") return `pnpm --dir ${directory} install`;
  return `yarn --cwd ${directory} install`;
}

/**
 * npm, por contenido: cada paquete del lockfile frente a `node_modules/.package-lock.json`,
 * que npm reescribe en cada instalación. Los opcionales no cuentan, porque los de otra
 * plataforma no se instalan nunca; lo que `package.json` declara, sí, aunque el lockfile
 * aún no lo tenga.
 */
async function npmDrift(base, lockfileName) {
  const lockfile = await readJsonFile(join(base, lockfileName));
  if (!lockfile?.packages) return null;
  const manifest = await readJsonFile(join(base, "package.json"));
  const declared = Object.keys({ ...manifest?.dependencies, ...manifest?.devDependencies });
  const locked = Object.entries(lockfile.packages).filter(([path, entry]) => path.includes("node_modules/") && !entry.optional && !entry.devOptional);
  if (!locked.length && !declared.length) return null;
  const installed = (await readJsonFile(join(base, "node_modules", ".package-lock.json")))?.packages ?? null;
  if (!installed) return (await mtime(join(base, "node_modules"))) === null ? { not_installed: true } : null;
  const nameOf = (path) => path.slice(path.lastIndexOf("node_modules/") + "node_modules/".length);
  const missing = new Set();
  const changed = [];
  for (const [path, entry] of locked) {
    const current = installed[path];
    if (!current) missing.add(nameOf(path));
    else if (!entry.link && current.version !== entry.version) changed.push({ name: nameOf(path), locked: entry.version, installed: current.version });
  }
  for (const name of declared) if (!installed[`node_modules/${name}`]) missing.add(name);
  return missing.size || changed.length ? { missing: [...missing].sort(), changed } : null;
}

/**
 * pnpm y yarn, por fecha: su registro es YAML o binario. Un lockfile escrito después
 * de la última instalación es deriva; uno igual o anterior, no.
 */
async function recordDrift(base, lockfileName, records) {
  const lockfileTime = await mtime(join(base, lockfileName));
  for (const record of records) {
    const recordTime = await mtime(join(base, record));
    if (recordTime !== null) return lockfileTime > recordTime ? { lockfile_newer_than: record } : null;
  }
  return (await mtime(join(base, "node_modules"))) === null && (await mtime(join(base, ".pnp.cjs"))) === null ? { not_installed: true } : null;
}

const MANAGERS = [
  ...NPM_LOCKFILES.map((lockfile) => ({ manager: "npm", lockfile, drift: (base) => npmDrift(base, lockfile) })),
  { manager: "pnpm", lockfile: "pnpm-lock.yaml", drift: (base) => recordDrift(base, "pnpm-lock.yaml", ["node_modules/.pnpm/lock.yaml"]) },
  { manager: "yarn", lockfile: "yarn.lock",
    drift: (base) => recordDrift(base, "yarn.lock", ["node_modules/.yarn-integrity", ".yarn/install-state.gz", "node_modules/.yarn-state.yml"]) },
];

/** Los directorios desde `cwd` hasta la raíz, del más cercano al más lejano. */
function upwards(cwd) {
  const directories = [];
  for (let current = safeRelativePath(cwd || ".", "cwd") || "."; ; current = posix.dirname(current)) {
    directories.push(current);
    if (current === ".") return directories;
  }
}

function describe({ manager, directory, lockfile, found }) {
  const where = directory === "." ? lockfile : `${directory}/${lockfile}`;
  if (found.not_installed) return t`${where} fija dependencias y ${directory === "." ? t("el proyecto") : directory} no tiene ninguna instalada`;
  if (found.lockfile_newer_than) return t`${where} cambió después de la última instalación (${found.lockfile_newer_than})`;
  const parts = [];
  if (found.missing.length) parts.push(t`sin instalar: ${found.missing.slice(0, 8).join(", ")}${found.missing.length > 8 ? t` y ${found.missing.length - 8} más` : ""}`);
  if (found.changed.length) {
    parts.push(t`con otra versión: ${found.changed.slice(0, 8).map((entry) => t`${entry.name} ${entry.installed} (fija ${entry.locked})`).join(", ")}`
      + (found.changed.length > 8 ? t` y ${found.changed.length - 8} más` : ""));
  }
  return t`lo instalado no es lo que fija ${where} (${manager}): ${parts.join("; ")}`;
}

/**
 * La deriva del lockfile que gobierna `cwd` (relativo a `root`): una lista vacía si
 * lo instalado coincide, si no hay lockfile o si el gestor no deja un registro que
 * leer; si no, un diagnóstico con el comando de instalación.
 */
export async function dependencyDrift(root, cwd = ".") {
  for (const directory of upwards(cwd)) {
    const base = join(root, directory);
    for (const entry of MANAGERS) {
      if ((await mtime(join(base, entry.lockfile))) === null) continue;
      const found = await entry.drift(base);
      if (!found) return [];
      const diagnosis = { manager: entry.manager, directory, lockfile: entry.lockfile, found };
      return [{ code: "DEPENDENCY-DRIFT", manager: entry.manager, directory, lockfile: entry.lockfile,
        ...(found.missing ? { missing: found.missing, changed: found.changed } : {}),
        ...(found.not_installed ? { not_installed: true } : {}),
        command: installCommand(entry.manager, directory),
        detail: t`${describe(diagnosis)}; se instala con ${installCommand(entry.manager, directory)}` }];
    }
  }
  return [];
}
