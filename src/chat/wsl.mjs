import { execFile, spawn } from "node:child_process";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { runCli } from "#agents/external-agents";
import { machinePaths } from "#autonomy/machine";
import { t } from "#core/texts";

/**
 * El trabajo de un turno de chat en Windows (CH6, 1.8.0). Windows no tiene con qué
 * encerrar a un programa en una carpeta, así que el agente trabaja dentro de WSL, con el
 * mismo encierro que en Linux (`#chat/wall`) y las mismas preguntas. El turno sigue siendo
 * de aquí: espera su sitio, late y se para como siempre.
 *
 * Al otro lado corre `wsl-turn.mjs`, de este mismo Nilo. Dice que escucha, recibe el
 * encargo y contesta si allí se puede trabajar y si no, qué falta: entonces el
 * turno sólo consulta. La entrada queda abierta: si este proceso muere, se cierra y para.
 *
 * `NILO_CHAT_WSL` elige otra distribución que la predeterminada, u `off`.
 */
const READY_MS = 120_000;
const MARK = "NILO-WSL ";
const NODE = "20.19";

const RUN = `command -v node >/dev/null 2>&1 && [ "$(node -p 'const [a, b] = process.versions.node.split("."); a > 20 || (a == 20 && b >= 19)')" = true ] || { echo '${MARK}{"missing":"node"}'; exit 96; }; exec node "$0"`;
// Con los ajustes de su terminal: ahí es donde nvm y los instaladores ponen sus programas en el PATH.
const BOOT = `script=$(wslpath -u "$1") || exit 95; if command -v bash >/dev/null 2>&1; then exec bash -lic '${RUN.replaceAll("'", "'\\''")}' "$script"; else exec sh -lc '${RUN.replaceAll("'", "'\\''")}' "$script"; fi`;

const unavailable = (cause, why, steps = []) => ({ available: false, cause, why, steps });
const lines = (text) => text.replaceAll("\0", "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);

/** Las distribuciones que hay; la primera es la predeterminada. */
const distributions = ({ command, args, env }) => new Promise((done) => { execFile(command, [...args, "--list", "--quiet"], { env, timeout: 20_000, windowsHide: true }, (error, stdout) => done(error ? [] : lines(stdout))); });

/** Por qué ahí no se llegó ni a empezar. */
async function notStarted({ said, ...start }) {
  if (!(await distributions(start)).length) return unavailable("wsl-missing", t("falta WSL, el Linux de Windows, donde Nilo encierra al agente"), ["wsl --install"]);
  return unavailable("wsl-failed", t`WSL no arranca${said.length ? ` (${said.at(-1).slice(0, 200)})` : ""}`);
}

/** Lo de git de Windows sin lo que Linux vería cambiado cada fichero, o no sabría quién firma. */
async function gitSettings(root, env) {
  const found = await Promise.all(["core.autocrlf", "user.name", "user.email"].map(async (key) => [key, await runCli("git", ["config", "--get", key], { cwd: root, env, timeoutMs: 10_000 }).catch(() => ({ code: 1 }))]));
  return found.filter(([, { code, stdout }]) => code === 0 && stdout.trim()).map(([key, { stdout }]) => [key, stdout.trim()]);
}

/**
 * Trabaja el turno dentro de WSL. Devuelve `null` si lo hizo, con su final ya en la
 * conversación, o el encierro que no se pudo poner, con lo que falta. Apagado, no dice nada.
 */
export async function workInWsl({ id, turnId, root, env, show, secrets, provider, limitMs }, { command = "wsl.exe", args = [], readyMs = READY_MS } = {}) {
  const distro = env.NILO_CHAT_WSL ?? null;
  if (distro === "off") return undefined;
  const environment = { ...env, WSL_UTF8: "1" };
  const request = { id, turnId, root, home: machinePaths(env).home, profile: env.USERPROFILE ?? homedir(), show, secrets, provider, limitMs, git: await gitSettings(root, env) };
  const script = fileURLToPath(new URL("./wsl-turn.mjs", import.meta.url)).replaceAll("\\", "/");
  const child = spawn(command, [...args, ...(distro ? ["-d", distro] : []), "--exec", "sh", "-c", BOOT, "nilo", script], { cwd: root, env: environment, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  let ready = null;
  let rest = "";
  let errors = "";
  let late = false;
  child.stdin.on("error", () => {});
  const timer = setTimeout(() => { late = true; child.kill(); }, readyMs);
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    rest += chunk;
    for (let end; (end = rest.indexOf("\n")) >= 0;) {
      const line = rest.slice(0, end);
      rest = rest.slice(end + 1);
      if (ready || !line.startsWith(MARK)) continue;
      const said = JSON.parse(line.slice(MARK.length));
      // La hora va en cuanto está ahí para leerla: arrancar WSL puede tardar.
      if (said.listening) child.stdin.write(`${JSON.stringify({ ...request, now: Date.now() })}\n`);
      else { ready = said; clearTimeout(timer); }
    }
    if (rest.length > 100_000) rest = "";
  });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { errors = `${errors}${chunk}`.slice(-4_000); });
  const code = await new Promise((done) => { child.once("error", () => done(null)); child.once("close", done); });
  clearTimeout(timer);
  if (ready?.missing === "node") return inside(distro, unavailable("node-missing", t`falta Node.js ${NODE} o posterior`, [t("curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt install -y nodejs")]), { command, args, env: environment });
  if (ready?.wall) return inside(ready.distro, ready.wall);
  if (!ready) return late ? unavailable("wsl-failed", t("WSL tardó demasiado en arrancar")) : notStarted({ command, args, env: environment, said: lines(errors) });
  if (code !== 0) throw new Error(t`se cortó lo que corría dentro de WSL${lines(errors).length ? ` (${lines(errors).at(-1)})` : ""}`);
  return null;
}

/** Lo que falta dentro, dicho para quien lo lee desde fuera: en qué distribución, y cómo se entra. */
async function inside(name, wall, start = null) {
  const distro = name ?? (await distributions(start))[0] ?? t("la predeterminada");
  return { ...wall, why: t`dentro de WSL (${distro}) ${wall.why}`, steps: wall.steps.length ? [`wsl -d ${distro}`, ...wall.steps, t("Después, abre otra conversación con /nueva.")] : [] };
}
