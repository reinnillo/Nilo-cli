import { execFileSync } from "node:child_process";
import { access, constants } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { HOST_ENV, hostPath } from "#core/host-paths";
import { EXTERNAL_AGENTS } from "#agents/external-catalog";
import { workTurn } from "#chat/turn";
import { t } from "#core/texts";

/**
 * El lado de Linux de un turno de Windows (CH6, 1.8.0): lo arranca `#chat/wsl` dentro de
 * WSL y le escribe una línea con lo que hay que hacer. Contesta una con `ready` o con el
 * encierro que no se pudo poner, y trabaja. Si se cierra la entrada, quien lo lanzó murió.
 */
const CLOCK_MS = 10_000;
const INSTALL = Object.freeze({ claude: "sudo npm install -g @anthropic-ai/claude-code", codex: "sudo npm install -g @openai/codex" });

const answer = (message) => new Promise((done) => { process.stdout.write(`\nNILO-WSL ${JSON.stringify(message)}\n`, done); });
const refuse = (cause, why, steps = []) => ({ available: false, cause, why, steps });

const heard = new Promise((done) => { createInterface({ input: process.stdin }).once("line", (text) => done(text)).once("close", () => done(null)); });
await answer({ listening: true });
const line = await heard;
if (line === null) process.exit(1);
process.stdin.on("end", () => process.exit(1)).on("close", () => process.exit(1)).resume();

const request = JSON.parse(line);
const distro = process.env.WSL_DISTRO_NAME ?? "Linux";
const drives = execFileSync("wslpath", ["-u", "C:\\"], { encoding: "utf8" }).trim().replace(/c\/?$/i, "");
const here = (path) => hostPath(path, { drives, distro });
const root = here(request.root);

/** Sin los programas de Windows, que WSL añade al PATH: una CLI de allí no ve este encierro. */
const PATH = String(process.env.PATH ?? "").split(":").filter((folder) => folder.startsWith("/") && !(folder.startsWith(drives) && /^[a-z](?:\/|$)/i.test(folder.slice(drives.length)))).join(":");
const env = { ...process.env, PATH, NILO_HOME: here(request.home), [HOST_ENV]: JSON.stringify({ root: request.root, here: root, drives, distro }) };

async function installed(name) {
  for (const folder of PATH.split(":")) if (await access(join(folder, name), constants.X_OK).then(() => true, () => false)) return true;
  return false;
}

/** Lo que impediría trabajar aquí, antes de poner el encierro. */
async function missing() {
  const { name, command } = EXTERNAL_AGENTS[request.provider];
  if (Math.abs(Date.now() - request.now) > CLOCK_MS) return refuse("wsl-clock", t("el reloj va a otra hora que el de Windows. Se arregla cerrándolo, desde Windows, con `wsl --shutdown`"));
  if (!root || !await access(join(root, ".Nilo"), constants.W_OK).then(() => true, () => false)) return refuse("project-unreachable", t("no se llega a la carpeta de este proyecto"));
  if (!await installed("git")) return refuse("git-missing", t("falta git"), ["sudo apt install git"]);
  if (!await installed(command)) return refuse("cli-missing", t`falta ${name}`, [INSTALL[request.provider], EXTERNAL_AGENTS[request.provider].auth.login]);
  return null;
}

const problem = await missing();
if (problem) await answer({ distro, wall: problem });
else {
  await workTurn({ id: request.id, turnId: request.turnId, root, env, limitMs: request.limitMs, show: request.show.map(here).filter(Boolean), secrets: request.secrets, homes: [here(request.profile)].filter(Boolean), git: [...request.git, ["safe.directory", root]],
    ready: (wall) => answer(wall.available ? { distro, ready: true } : { distro, wall: { available: false, cause: wall.cause, why: wall.why, steps: wall.steps } }) });
}
process.exit(0);
