import { spawnSync } from "node:child_process";

/**
 * Ejecuta un comando del sistema sin shell y devuelve su código y su salida. Es
 * el único camino con que Nilo pregunta o pide algo al sistema (el timer, la
 * sonda de la PC, el gestor de usuario de systemd); lo que se prueba lo
 * sustituye.
 */
export function systemRun(command, args, { env } = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", windowsHide: true, ...(env ? { env } : {}) });
  return { code: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? (result.error?.message ?? "") };
}
