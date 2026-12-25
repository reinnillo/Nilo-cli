import { spawnSync } from "node:child_process";
import { access } from "node:fs/promises";
import { constants } from "node:fs";
import { delimiter, extname, isAbsolute, join, resolve } from "node:path";
import { t } from "#core/texts";

/**
 * Ejecuta un comando del sistema sin shell y devuelve su código y su salida. Es
 * el único camino con que Nilo pregunta o pide algo al sistema (el timer, la
 * sonda de la PC, el gestor de usuario de systemd); lo que se prueba lo
 * sustituye.
 */
export function systemRun(command, args, { env, timeout } = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", windowsHide: true, ...(env ? { env } : {}), ...(timeout ? { timeout } : {}) });
  return { code: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? (result.error?.message ?? "") };
}

/**
 * La ruta de un ejecutable como la resolvería el sistema con ese entorno: su
 * PATH y, en Windows, PATHEXT. Falla si no está. La usan la ejecución de
 * comandos y la prueba de instalación de la autonomía (U3, 22.4.1).
 */
export async function resolveExecutable(executable, environment = process.env, base) {
  if (isAbsolute(executable)) return executable;
  if (executable.includes("/") || executable.includes("\\")) {
    if (!base || !isAbsolute(base)) throw new Error(t`EXECUTABLE-BASE-REQUIRED: el ejecutable relativo ${executable} necesita una carpeta base absoluta`);
    const path = resolve(base, executable);
    try { await access(path, constants.F_OK); }
    catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
      throw new Error(t`EXECUTABLE-RELATIVE-NOT-FOUND: ejecutable relativo ${executable} no encontrado en ${base}`);
    }
    return path;
  }
  const pathValue = environment.PATH ?? environment.Path ?? environment.path ?? "";
  const extensions = process.platform === "win32"
    ? (environment.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";") : [""];
  for (const directory of pathValue.split(delimiter).filter(Boolean)) {
    for (const extension of extensions) {
      const candidatePath = join(directory, extname(executable) ? executable : `${executable}${extension.toLowerCase()}`);
      try { await access(candidatePath, constants.X_OK); return candidatePath; } catch {}
      if (process.platform === "win32") {
        const upper = join(directory, extname(executable) ? executable : `${executable}${extension.toUpperCase()}`);
        try { await access(upper, constants.F_OK); return upper; } catch {}
      }
    }
  }
  throw new Error(t`ejecutable no resuelto: ${executable}`);
}
