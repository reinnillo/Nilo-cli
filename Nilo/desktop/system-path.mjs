import { spawn } from "node:child_process";
import { posix, win32 } from "node:path";

/**
 * El escritorio puede omitir ubicaciones que sí ve una terminal. En Linux y macOS,
 * las que añaden gestores como nvm sólo existen tras cargar la configuración de la
 * shell del usuario: `shellPath` trae ese PATH, y aquí se suma al del escritorio.
 */
export function desktopPath({ platform, path = "", shellPath = "", home, appData, programFiles }) {
  const windows = platform === "win32";
  const separator = windows ? ";" : ":";
  const extra = windows
    ? [programFiles && win32.join(programFiles, "nodejs"), appData && win32.join(appData, "npm"), home && win32.join(home, ".local", "bin")]
    : [...shellPath.split(":"), "/usr/local/bin", ...(platform === "darwin" ? ["/opt/homebrew/bin"] : []), home && posix.join(home, ".local", "bin")];
  const paths = path.split(separator).filter(Boolean);
  const key = (value) => windows ? value.toLowerCase() : value;
  const seen = new Set(paths.map(key));
  for (const value of extra) if (value && !seen.has(key(value))) { paths.push(value); seen.add(key(value)); }
  return paths.join(separator);
}

const MARK = "__NILO_PATH__";

/** El PATH que ve la shell interactiva del usuario; cadena vacía si no responde a tiempo. */
export function loginShellPath({ shell = process.env.SHELL || "/bin/bash", timeoutMs = 5000, spawnProcess = spawn } = {}) {
  return new Promise((resolve) => {
    let output = "";
    let child;
    try { child = spawnProcess(shell, ["-ilc", `printf '${MARK}%s${MARK}' "$PATH"`], { stdio: ["ignore", "pipe", "ignore"] }); }
    catch { resolve(""); return; }
    const timer = setTimeout(() => { child.kill(); resolve(""); }, timeoutMs);
    child.stdout.on("data", (chunk) => { if (output.length < 65536) output += chunk; });
    child.once("error", () => { clearTimeout(timer); resolve(""); });
    child.once("close", () => {
      clearTimeout(timer);
      resolve(new RegExp(`${MARK}(.*?)${MARK}`, "s").exec(output)?.[1] ?? "");
    });
  });
}
