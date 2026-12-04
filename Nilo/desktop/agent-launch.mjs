import { spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";
import { FIRST_REQUEST, providerOfKind } from "../src/install/agent-providers.mjs";

// Terminales de Linux, en orden, con cómo se les pasa la orden que ejecutan.
const LINUX_TERMINALS = Object.freeze([
  ["gnome-terminal", (run) => ["--", ...run]],
  ["konsole", (run) => ["-e", ...run]],
  ["xfce4-terminal", (run) => ["-x", ...run]],
  ["x-terminal-emulator", (run) => ["-e", ...run]],
]);

function onPath(name, path) {
  for (const dir of path.split(delimiter).filter(Boolean)) {
    try { accessSync(join(dir, name), constants.X_OK); return true; } catch { /* sigue buscando */ }
  }
  return false;
}

/**
 * La orden que abre una terminal en la carpeta del proyecto con el CLI del
 * proveedor y la primera petición ya enviada, o null si este sistema no tiene
 * una terminal conocida. La carpeta va como directorio de trabajo, nunca dentro
 * de la línea de órdenes; la petición es constante.
 */
export function agentLaunchCommand({ provider, project, platform = process.platform, path = process.env.PATH ?? "",
  comSpec = process.env.ComSpec, exists = onPath } = {}) {
  const { command } = providerOfKind(provider, "cli");
  if (typeof project !== "string" || !project) throw new Error("Primero prepara el proyecto");
  const options = { cwd: project, detached: true, stdio: "ignore", windowsHide: false };
  if (platform === "win32") {
    // Con detached, Windows le da a cmd su propia ventana de consola; /k la deja abierta al salir del agente.
    return { command: comSpec ?? "cmd.exe", args: ["/d", "/k", command, FIRST_REQUEST], options };
  }
  if (platform !== "linux") return null;
  // bash -i carga ~/.bashrc, donde nvm y otros gestores ponen el CLI en el PATH.
  const run = ["bash", "-ic", `${command} "$1"; exec bash`, "nilo", FIRST_REQUEST];
  for (const [terminal, argsFor] of LINUX_TERMINALS) {
    if (exists(terminal, path)) return { command: terminal, args: argsFor(run), options };
  }
  return null;
}

/** Abre el agente; devuelve false si no hay una terminal conocida en este sistema. */
export async function launchAgent({ provider, project, spawnProcess = spawn }) {
  const launch = agentLaunchCommand({ provider, project });
  if (!launch) return false;
  await new Promise((resolve, reject) => {
    const child = spawnProcess(launch.command, launch.args, launch.options);
    child.once("error", reject);
    child.once("spawn", () => { child.unref(); resolve(); });
  });
  return true;
}
