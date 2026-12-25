import { t } from "../src/core/texts.mjs";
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
export function agentLaunchCommand({ provider, project, ...system } = {}) {
  const { command } = providerOfKind(provider, "cli");
  return terminalCommand({ words: [command, FIRST_REQUEST], project, ...system });
}

/**
 * La orden que abre una terminal para conectar otra cuenta (MC4, 1.7.3): el
 * inicio de sesión y el token son del usuario, en su terminal. El nombre es lo
 * único que viene de la ventana, y sólo si no puede ser otra cosa que un nombre.
 */
export function accountConnectCommand({ provider, name, project, ...system } = {}) {
  const { command } = providerOfKind(provider, "cli");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/.test(name ?? "") || name === "default") throw new Error(t("Escribe un nombre corto, sólo con letras sin acentos y números, como «trabajo»"));
  return terminalCommand({ words: ["nilo", "account:connect", name, "--provider", command], project, ...system });
}

function terminalCommand({ words, project, platform = process.platform, path = process.env.PATH ?? "", comSpec = process.env.ComSpec, exists = onPath }) {
  if (typeof project !== "string" || !project) throw new Error(t("Primero prepara el proyecto"));
  const options = { cwd: project, detached: true, stdio: "ignore", windowsHide: false };
  if (platform === "win32") {
    // Con detached, Windows le da a cmd su propia ventana de consola; /k la deja abierta al salir del agente.
    return { command: comSpec ?? "cmd.exe", args: ["/d", "/k", ...words], options };
  }
  if (platform !== "linux") return null;
  // bash -i carga ~/.bashrc, donde nvm y otros gestores ponen el CLI en el PATH.
  const [command, ...rest] = words;
  const run = ["bash", "-ic", `${command} ${rest.map((_, index) => `"$${index + 1}"`).join(" ")}; exec bash`, "nilo", ...rest];
  for (const [terminal, argsFor] of LINUX_TERMINALS) {
    if (exists(terminal, path)) return { command: terminal, args: argsFor(run), options };
  }
  return null;
}

/** Abre el agente; devuelve false si no hay una terminal conocida en este sistema. */
export const launchAgent = async ({ provider, project, spawnProcess = spawn }) => openTerminal(agentLaunchCommand({ provider, project }), spawnProcess);

/** Abre la terminal donde se conecta otra cuenta; devuelve false si no hay una conocida en este sistema. */
export const launchAccountConnect = async ({ provider, name, project, spawnProcess = spawn }) => openTerminal(accountConnectCommand({ provider, name, project }), spawnProcess);

async function openTerminal(launch, spawnProcess) {
  if (!launch) return false;
  await new Promise((resolve, reject) => {
    const child = spawnProcess(launch.command, launch.args, launch.options);
    child.once("error", reject);
    child.once("spawn", () => { child.unref(); resolve(); });
  });
  return true;
}
