import { spawn } from "node:child_process";
import { detachedEnvironment } from "#core/process-table";

/**
 * Abre la URL en el navegador del sistema. Es una cortesía: la URL ya se
 * imprimió, así que si no hay navegador (un servidor sin escritorio) quien la
 * pidió la abre a mano; el error se devuelve, no se lanza.
 */
export function openInBrowser(url, { platform = process.platform } = {}) {
  const [command, args] = platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
    : platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  return new Promise((resolve) => {
    const child = spawn(command, args, { detached: true, env: detachedEnvironment(), stdio: "ignore", windowsHide: true });
    child.once("error", (error) => resolve({ opened: false, reason: error.message }));
    child.once("spawn", () => { child.unref(); resolve({ opened: true }); });
  });
}
