import { posix } from "node:path";

/**
 * Fallos del runner aislado que no dicen nada del candidato.
 *
 * Un executable que la imagen no trae (#44) o una herramienta que escribe en el
 * workspace montado en sólo lectura (#45, #42) o donde el usuario no-root del
 * runner no tiene permiso (#49), o un subproceso que la imagen no trae (#50), fallaban igual con cualquier
 * código: se clasificaban como LOCAL_IMPLEMENTATION, gastaban las rondas y
 * escalaban al debugger con la recomendación genérica de reproducir en local.
 *
 * Sólo se diagnostica lo que corrió en Docker y con firmas que Docker, Node o el
 * kernel emiten literalmente: un test que menciona "read-only" en una aserción
 * sigue siendo un fallo del candidato.
 */

const WORKSPACE = "/workspace";

function executableMissing(command, executable) {
  if (command.exit_code === 127 && /executable file not found|no such file or directory/i.test(command.stderr ?? "")) return true;
  // Entrypoints de imágenes anteriores a F1 que convierten `bun` en `node bun`.
  const escaped = executable.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`Cannot find module ['"]?${WORKSPACE}/${escaped}['"]?`).test(`${command.stderr ?? ""}\n${command.stdout ?? ""}`);
}

/**
 * Rutas que la herramienta no pudo escribir: `EROFS` (mount de sólo lectura) o
 * `EACCES` (el `runner.user` no-root sin permiso, #49). Node deja la ruta
 * relativa si así se la pidieron: es relativa al cwd del contenedor.
 */
function unwritablePaths(command) {
  const output = `${command.stderr ?? ""}\n${command.stdout ?? ""}`;
  const cwd = command.enforcement.cwd ?? WORKSPACE;
  const found = new Map();
  for (const [, errno, path] of output.matchAll(/\b(EROFS|EACCES):[^\n']*'([^']+)'/g)) {
    const absolute = posix.resolve(cwd, path);
    if (!found.has(absolute)) found.set(absolute, errno);
  }
  return [...found].map(([path, errno]) => ({ path, errno }));
}

const within = (path, parent) => path === parent || path.startsWith(`${parent}/`);

// El runner aislado no da acceso a ningún daemon de contenedores, por diseño (#50).
const CONTAINER_RUNTIMES = new Set(["docker", "docker-compose", "podman", "nerdctl"]);

/**
 * Executables del sistema que un subproceso del test no encontró: la firma
 * literal de Node `spawn <exe> ENOENT`. Un nombre relativo o bajo /workspace es
 * un fichero del candidato que no existe, y eso sigue siendo del candidato.
 */
function missingSubprocesses(command) {
  const output = `${command.stderr ?? ""}\n${command.stdout ?? ""}`;
  const found = new Set();
  for (const [, path] of output.matchAll(/\bspawn(?:Sync)? ([^\s'"]+) ENOENT\b/g)) {
    if (path.includes("/") && (!path.startsWith("/") || within(path, WORKSPACE))) continue;
    found.add(posix.basename(path));
  }
  return [...found];
}

// Una imagen de ámbito (#54) se vuelve a registrar con su --path: sin él, el
// comando reemplazaría la imagen del proyecto.
const scopeFlag = (enforcement) => enforcement.image_scope ? ` --path ${enforcement.image_scope}` : "";

function imageCommand(executable, enforcement) {
  return `nilo quality:runner:configure --image IMAGEN_CON_${executable.toUpperCase().replace(/[^A-Z0-9]/g, "_")}${scopeFlag(enforcement)} --apply`;
}

/**
 * El directorio de primer nivel que contiene todo el write_set, o null. Es a
 * lo que se le puede dar su propia imagen sin cambiar la del resto (#54).
 */
function writeSetDirectory(writeSet = []) {
  const firsts = new Set(writeSet.map((entry) => {
    const parts = String(entry).replaceAll("\\", "/").split("/").filter((part) => part && part !== ".");
    return parts.length > 1 && !/[*?[\]{}!]/.test(parts[0]) ? parts[0] : null;
  }));
  return firsts.size === 1 && !firsts.has(null) ? [...firsts][0] : null;
}

// Sin imagen de ámbito, la unit puede llevarse la suya sin tocar la del proyecto.
function scopedAlternative(executable, enforcement, writeSet) {
  const directory = enforcement.image_scope ? null : writeSetDirectory(writeSet);
  return directory ? `; si sólo ${directory}/ usa esa toolchain, regístrala para ese directorio sin cambiar la del proyecto: `
    + `nilo quality:runner:configure --image IMAGEN_CON_${executable.toUpperCase().replace(/[^A-Z0-9]/g, "_")} --path ${directory} --apply` : "";
}

/** Qué hacer con una ruta que la herramienta no pudo escribir. */
function writableRemedy(path, image, enforcement) {
  // Un scratch o una copia efímera ya montados no se arreglan declarándolos
  // otra vez: si aun así no se puede escribir, son los permisos del runner.
  // Son las rutas de esas clases en el modelo de montaje de la invocación
  // (`containerMounts`, execution.mjs), no una relectura de sus argumentos.
  const mounted = [...(enforcement.scratch_paths ?? []), ...(enforcement.ephemeral_paths ?? [])].find((parent) => within(path, parent));
  if (mounted) {
    return { remedy: "runner-permissions", path: posix.relative(WORKSPACE, mounted), command: null,
      detail: `${mounted} ya está montado escribible y el usuario del runner (${enforcement.user ?? "runner.user"}) no puede escribir en ${path}: `
        + "es un fallo de permisos del runner aislado; ningún cambio del código lo arregla" };
  }
  const configure = (flag) => `nilo quality:runner:configure --image ${image}${scopeFlag(enforcement)} ${flag} --apply`;
  if (path !== WORKSPACE && !path.startsWith(`${WORKSPACE}/`)) {
    return { remedy: "tool-temp-dir", command: null,
      detail: `la herramienta escribe en ${path}, fuera de /workspace y de /tmp: configúrala para usar /tmp (p. ej. TMPDIR o su opción de caché)` };
  }
  const relative = posix.relative(WORKSPACE, path);
  const parts = relative.split("/");
  const modules = parts.indexOf("node_modules");
  // Una caché bajo node_modules se sirve con un tmpfs vacío; cualquier otra
  // ruta necesita el contenido real, así que va una copia efímera del directorio.
  if (modules !== -1 && parts.length > modules + 2) {
    const scratch = parts.slice(0, modules + 2).join("/");
    return { remedy: "scratch", path: scratch, command: configure(`--scratch ${scratch}`),
      detail: `la herramienta escribe su caché en ${scratch}: un tmpfs escribible y descartable lo resuelve sin abrir el workspace` };
  }
  const directory = posix.dirname(relative) === "." ? "." : posix.dirname(relative);
  return { remedy: "ephemeral", path: directory, command: configure(`--extra-mount ${directory}:ephemeral`),
    detail: `la herramienta escribe en ${directory}: una copia efímera escribible del directorio lo resuelve sin tocar el proyecto` };
}

// `writeSet` es el de la unit: permite ofrecer una imagen sólo para su directorio (#54).
export function runnerDiagnostics(command, { writeSet } = {}) {
  if (!command || command.exit_code === 0 || command.enforcement?.runner !== "docker") return [];
  const image = command.enforcement.image ?? "IMAGEN";
  const executable = command.argv?.[0] ?? null;
  const diagnostics = [];
  if (executable && executableMissing(command, executable)) {
    diagnostics.push({ code: "RUNNER-EXECUTABLE-MISSING", executable, image, command: imageCommand(executable, command.enforcement),
      detail: `la imagen ${image} no trae ${executable}: registra una imagen que lo incluya; ningún cambio del código lo arregla`
        + scopedAlternative(executable, command.enforcement, writeSet) });
  }
  for (const missing of missingSubprocesses(command)) {
    if (diagnostics.some((entry) => entry.executable === missing)) continue;
    diagnostics.push(CONTAINER_RUNTIMES.has(missing)
      ? { code: "RUNNER-SUBPROCESS-MISSING", executable: missing, image, remedy: "host-lane", command: null,
        detail: `la aceptación lanza ${missing} y el runner aislado no da acceso a ningún daemon de contenedores: montar su socket `
          + "daría control del host a todas las auditorías del proyecto; esta unit se certifica en el host: el planner lo declara en su "
          + "contrato (code_unit.acceptance.runner: host con host_reason)" }
      : { code: "RUNNER-SUBPROCESS-MISSING", executable: missing, image, remedy: "image", command: imageCommand(missing, command.enforcement),
        detail: `la aceptación lanza ${missing} y la imagen ${image} no lo trae: registra una imagen que lo incluya; ningún cambio del código lo arregla`
          + scopedAlternative(missing, command.enforcement, writeSet) });
  }
  for (const { path, errno } of unwritablePaths(command)) {
    diagnostics.push({ code: errno === "EROFS" ? "RUNNER-READ-ONLY-PATH" : "RUNNER-PERMISSION-DENIED", written_path: path, image,
      ...writableRemedy(path, image, command.enforcement) });
  }
  return diagnostics;
}
