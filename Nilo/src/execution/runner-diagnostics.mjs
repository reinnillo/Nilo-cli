import { posix } from "node:path";

/**
 * Fallos del runner aislado que no dicen nada del candidato.
 *
 * Un executable que la imagen no trae (#44) o una herramienta que escribe en el
 * workspace montado en sólo lectura (#45, #42) fallaban igual con cualquier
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

function readOnlyPaths(command) {
  const output = `${command.stderr ?? ""}\n${command.stdout ?? ""}`;
  const paths = [...output.matchAll(/EROFS:[^\n']*'([^']+)'/g)].map((match) => match[1]);
  return [...new Set(paths)];
}

/** Qué hacer con una ruta que la herramienta no pudo escribir. */
function writableRemedy(path, image) {
  const configure = (flag) => `nilo quality:runner:configure --image ${image} ${flag} --apply`;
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

export function runnerDiagnostics(command) {
  if (!command || command.exit_code === 0 || command.enforcement?.runner !== "docker") return [];
  const image = command.enforcement.image ?? "IMAGEN";
  const executable = command.argv?.[0] ?? null;
  const diagnostics = [];
  if (executable && executableMissing(command, executable)) {
    diagnostics.push({ code: "RUNNER-EXECUTABLE-MISSING", executable, image,
      command: `nilo quality:runner:configure --image IMAGEN_CON_${executable.toUpperCase().replace(/[^A-Z0-9]/g, "_")} --apply`,
      detail: `la imagen ${image} no trae ${executable}: registra una imagen que lo incluya; ningún cambio del código lo arregla` });
  }
  for (const path of readOnlyPaths(command)) {
    diagnostics.push({ code: "RUNNER-READ-ONLY-PATH", written_path: path, image, ...writableRemedy(path, image) });
  }
  return diagnostics;
}
