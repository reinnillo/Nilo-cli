import { spawn } from "node:child_process";
import { chmod, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { placeOf } from "#core/host-paths";
import { runCli } from "#agents/external-agents";
import { readChatProject, updateChatProject } from "#chat/projects";
import { WALL_REAL, wallEnvironment } from "#chat/wall";
import { either, t, toOwner } from "#core/texts";

/**
 * La puerta del encierro (CH2, 1.7.5): lo único que sale de él. Dentro no está la
 * cuenta de GitHub; `git` y `gh` son unos sustitutos que piden aquí la orden que la
 * necesita. El propietario ve la orden exacta y, si la permite, corre aparte, sin
 * intérprete y con la cuenta, en un encierro donde el agente no está.
 */

const TITLES = toOwner(() => Object.freeze({ "pr create": t("Abrir un pull request"), "pr merge": t("Fusionar un pull request"), "pr close": t("Cerrar un pull request"), "pr comment": t("Comentar en un pull request"),
  "issue create": t("Crear un issue"), "issue close": t("Cerrar un issue"), "issue comment": t("Comentar en un issue"), "release create": t("Publicar una versión en GitHub"), "release delete": t("BORRAR una versión de GitHub"),
  "run rerun": t("Repetir las pruebas de GitHub"), "workflow run": t("Lanzar un proceso de GitHub"), "repo delete": t("BORRAR un repositorio de GitHub") }));
/** Lo que `gh` sólo lee. */
const READS = Object.freeze({ run: ["list", "view", "watch"], pr: ["list", "view", "status", "checks", "diff"], issue: ["list", "view", "status"], release: ["list", "view"], workflow: ["list", "view"] });
/** Las opciones de git cuyo valor va en la palabra siguiente: sin ellas no se sabe cuál es el remoto. */
const WITH_VALUE = new Set(["-o", "--push-option", "--depth", "--deepen", "--shallow-since", "--shallow-exclude", "-j", "--jobs", "--refmap", "--negotiation-tip", "--server-option", "--recurse-submodules"]);
const ORDER_MS = 10 * 60_000;
const OUTPUT_CHARS = 200_000;

/** Los programas que dentro del encierro piden aquí en vez de correr: los sustitutos de git y gh, y el que saca una orden al equipo (OF1, 1.8.0). */
const SUBSTITUTES = ["git", "gh", "ejecutar"];
/** Quien puede pedir: también Nilo, para publicar (DC1, 1.8.0), que ahí dentro es el de siempre. */
const PROGRAMS = [...SUBSTITUTES, "nilo"];

/** Una petición bien formada; lo demás no se mira siquiera. */
export const wellFormed = ({ program, args, cwd } = {}) => PROGRAMS.includes(program) && typeof cwd === "string"
  && Array.isArray(args) && args.length > 0 && args.every((word) => typeof word === "string" && !word.includes("\0")) && args.join(" ").length <= 8_000;

/** La orden como se escribiría en una terminal: es lo que lee el propietario. */
export const shown = ({ program, args }) => [program, ...args].map((word) => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`)).join(" ");

const refuse = (text) => ({ refuse: text });

/**
 * `gh repo create` (RG1, 1.8.0), con lo que el propietario puede leer de una vez: el
 * nombre, quién lo verá y la descripción. Lo demás que admite `gh` hace más cosas.
 */
function creation(words) {
  const asked = { visibility: "private" };
  const names = [];
  for (let index = 0; index < words.length; index += 1) {
    const [word, inline] = /^--description=/.test(words[index]) ? ["--description", words[index].slice("--description=".length)] : [words[index]];
    if (["--private", "--public", "--internal"].includes(word)) asked.visibility = word.slice(2);
    else if (["-d", "--description"].includes(word)) asked.description = inline ?? words[index += 1] ?? "";
    else if (word.startsWith("-")) return refuse(t`Al crear un repositorio desde el chat, ${word.split("=")[0]} no se admite: sólo el nombre, --private o --public, y --description. Subir viene después, con \`git push\`, y tiene su permiso.`);
    else names.push(word);
  }
  const [, owner = null, name] = names.length === 1 ? /^(?:([\w-]+)\/)?([\w.-]{1,100})$/.exec(names[0]) ?? [] : [];
  if (!name) return refuse(t("Di un solo nombre, sin espacios: `gh repo create NOMBRE --private`, o ORGANIZACIÓN/NOMBRE."));
  return { title: asked.visibility === "public" ? t("Crear un repositorio PÚBLICO en GitHub: lo verá cualquiera") : t("Crear un repositorio en GitHub"), create: { ...asked, owner, name } };
}

/**
 * Qué hacer con una orden, sólo por lo que dice: `refuse` (nunca) o `title` (la decide
 * el propietario), con `reads` si sólo lee. En las de git, también la carpeta que
 * pide con `-C`, la orden sin ella y su remoto.
 */
export function judge({ program, args }) {
  if (program === "gh") {
    const [group, action] = args;
    if (["auth", "config", "alias", "extension", "ssh-key", "gpg-key"].includes(group)) return refuse(t("Eso toca la sesión de GitHub y no se hace desde el chat."));
    if (group === "pr" && action === "checkout") return refuse(t("Desde el chat, trae el pull request con `git fetch origin pull/NUMERO/head` y cámbiate con `git switch --detach FETCH_HEAD`."));
    if (group === "repo" && action === "create") return creation(args.slice(2));
    if (group === "repo" && action === "fork") return refuse(t("Copiar un repositorio de otro (fork) no se hace desde el chat."));
    const reads = Boolean(READS[group]?.includes(action)) && !args.some((word) => /^(-R|--repo|-w|--web|--hostname)/.test(word) || word.includes("://"));
    return { title: reads ? t("Consultar GitHub") : TITLES[`${group} ${action}`] ?? t("Usar tu cuenta de GitHub"), args, folder: ".", reads };
  }
  let at = 0;
  let folder = ".";
  for (; at < args.length && args[at].startsWith("-"); at += 1) {
    if (args[at] === "-C") folder = join(folder, args[at += 1] ?? "");
    else if (!["--no-pager", "-P"].includes(args[at])) return refuse(t`La opción ${args[at].split("=")[0]} de git cambia qué se ejecuta, y no se permite en una orden que usa tu cuenta.`);
  }
  const words = args.slice(at);
  const [verb, ...rest] = words;
  if (!["push", "fetch", "ls-remote"].includes(verb)) return refuse(t("Esa orden no se puede pedir desde el chat."));
  if (rest.some((word) => /^--(?:repo|exec|receive-pack|upload-pack|all$|multiple)/.test(word)) && verb !== "push") return refuse(t("Di de qué remoto: una orden que usa tu cuenta va a un solo sitio."));
  if (rest.some((word) => /^--(?:repo|exec|receive-pack)/.test(word))) return refuse(t("Di el remoto como `git push REMOTO RAMA`."));
  if (verb === "push" && rest.some((word) => /^(?:--force|--mirror|\+)/.test(word) || /^-[a-z]*f/i.test(word))) return refuse(t("Un push forzado borra historia en GitHub y no se hace desde el chat."));
  let remote = null;
  for (let index = 0; index < rest.length && remote === null; index += 1) {
    if (WITH_VALUE.has(rest[index])) index += 1;
    else if (!rest[index].startsWith("-")) remote = rest[index];
  }
  const deletes = verb === "push" && rest.some((word) => /^(?:--delete|--prune|-[a-z]*d|:)/.test(word));
  return { title: verb !== "push" ? t("Traer cambios de GitHub") : deletes ? t("BORRAR una rama en GitHub") : t("Subir cambios a GitHub"), args: words, folder, remote, verb };
}

/** La carpeta desde la que se pidió, si de verdad está en el proyecto. */
export async function insideProject(root, ...parts) {
  const [project, folder] = await Promise.all([realpath(root), realpath(resolve(...parts))].map((read) => read.catch(() => null)));
  return project && folder && (folder === project || folder.startsWith(project + sep)) ? folder : null;
}

/** El repositorio de GitHub de una dirección, o null si no es de GitHub. */
export const githubRepository = (url) => /^https:\/\/(?:[^/@]+@)?github\.com\/([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/.exec(String(url ?? "").trim())?.[1] ?? null;

/** Ejecuta sin intérprete: lo que se aprobó es lo que corre, palabra por palabra. */
export function execute({ command, args }, words, { cwd, env, timeoutMs = ORDER_MS }) {
  return new Promise((done) => {
    const child = spawn(command, [...args, ...words], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    const out = { stdout: "", stderr: "" };
    const timer = setTimeout(() => { out.stderr += t("\nTardó demasiado y se paró.\n"); child.kill("SIGKILL"); }, timeoutMs);
    for (const name of ["stdout", "stderr"]) child[name].setEncoding("utf8").on("data", (chunk) => { if (out[name].length < OUTPUT_CHARS) out[name] += chunk; });
    child.once("error", (error) => { clearTimeout(timer); done({ code: 127, ...out, stderr: `${error.message}\n` }); });
    child.once("close", (code) => { clearTimeout(timer); done({ code: code ?? 1, ...out }); });
  });
}

/**
 * El entorno de una orden permitida: la cuenta de GitHub, y git sin nada que la
 * configuración del proyecto, que el agente escribe, pudiera ejecutar o desviar. Los
 * hooks sólo corren en `push`, donde se avisa.
 */
export function orderEnvironment(env, token, { hooks = false } = {}) {
  const settings = [["core.fsmonitor", "false"], ["core.sshCommand", "false"], ["core.askPass", ""], ["credential.helper", ""], ["credential.https://github.com.helper", ""],
    ["credential.https://github.com.helper", '!f() { echo username=x-access-token; echo "password=$GH_TOKEN"; }; f'],
    ["url.https://github.com/.insteadOf", "git@github.com:"], ["url.https://github.com/.insteadOf", "ssh://git@github.com/"],
    ...(hooks ? [] : [["core.hooksPath", "/dev/null"]])];
  return { ...wallEnvironment(env, { account: false }), ...(token ? { GH_TOKEN: token } : {}), GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", GIT_ALLOW_PROTOCOL: "https",
    GIT_CONFIG_COUNT: String(settings.length), ...Object.fromEntries(settings.flatMap(([key, value], index) => [[`GIT_CONFIG_KEY_${index}`, key], [`GIT_CONFIG_VALUE_${index}`, value]])) };
}

/** Lo que en la configuración de un proyecto llevaría la conexión a otro sitio. */
const DIVERTS = /^(?:http\..*(?:proxy|ssl|cookiefile|extraheader)|url\.|include|core\.gitproxy|remote\..*\.(?:proxy|vcs|receivepack|uploadpack))/i;

/**
 * A dónde va una orden y con qué cuenta: `{ repository, login, hooks }`, o `refuse`. Lo
 * dice git con la configuración de este momento, no el texto de la orden.
 */
export async function destination({ verdict, cwd, wall, env }) {
  const git = (...words) => execute(wall.order(cwd), ["git", ...words], { cwd, env: orderEnvironment(env, null), timeoutMs: 20_000 });
  const names = (await git("config", "--includes", "--show-scope", "--name-only", "--list")).stdout.split("\n").map((line) => line.split("\t"));
  const diverted = names.find(([scope, name]) => ["local", "worktree"].includes(scope) && DIVERTS.test(name ?? ""))?.[1];
  if (diverted) return refuse(t`La configuración de git de este proyecto desvía la conexión (${diverted}). Con eso no se usa tu cuenta desde el chat.`);
  const branch = (await git("symbolic-ref", "--short", "-q", "HEAD")).stdout.trim();
  const setting = async (...keys) => { for (const key of keys) { const { code, stdout } = await git("config", "--get", key); if (code === 0) return stdout.trim(); } return null; };
  const push = verdict.verb === "push";
  const remote = verdict.remote ?? (await setting(...(push ? [`branch.${branch}.pushRemote`, "remote.pushDefault"] : []), `branch.${branch}.remote`) ?? "origin");
  const urls = /[:/]/.test(remote) ? [(await git("ls-remote", "--get-url", remote)).stdout.trim()]
    : (await git("remote", "get-url", ...(push ? ["--push"] : []), "--all", remote)).stdout.trim().split("\n").filter(Boolean);
  const repositories = [...new Set(urls.map(githubRepository))];
  if (!urls.length) return refuse(t`Este proyecto no tiene el remoto ${remote}: no se sabe en qué repositorio de GitHub va. Si ya existe, pídele al propietario su dirección y añádela con \`git remote add ${remote} DIRECCIÓN\`; si no, ofrécele crearlo con \`gh repo create NOMBRE --private\`.`);
  if (repositories.length !== 1 || !repositories[0]) return refuse(t`Desde el chat sólo se usa GitHub, y ${remote} apunta a otro sitio.`);
  // El hook que correría de verdad: sin la configuración que los apaga.
  const hooks = push && (await execute(wall.order(cwd), ["sh", "-c", 'test -x "$(git rev-parse --git-path hooks/pre-push)"'], { cwd, env: orderEnvironment(env, null, { hooks: true }), timeoutMs: 20_000 })).code === 0;
  return { repository: repositories[0], login: await setting("credential.https://github.com.username"), hooks };
}

/** Corre la orden que el propietario permitió, con su cuenta de GitHub, que se pide a `gh` fuera del encierro. */
async function perform({ order, wall, env, run = runCli }) {
  const { code, stdout } = await run("gh", ["auth", "token", "--hostname", "github.com", ...(order.login ? ["--user", order.login] : [])], { env, timeoutMs: 20_000 });
  const token = stdout.trim();
  if (code !== 0 || !token) return { code: 1, stdout: "", stderr: t`En este equipo no hay sesión de GitHub${order.login ? t` de ${order.login}` : ""}: el propietario la abre ahí${placeOf(env)} con \`gh auth login\`.\n` };
  const environment = orderEnvironment(env, token, { hooks: order.args[0] === "push" });
  const result = await execute(wall.order(order.cwd), [order.program, ...order.args], { cwd: order.cwd, env: { ...environment, ...(order.pinned ? { GH_REPO: order.pinned } : {}) } });
  // La clave no vuelve al agente ni aunque la orden la escriba.
  return { ...result, stdout: result.stdout.replaceAll(token, "***"), stderr: result.stderr.replaceAll(token, "***") };
}

/** Lo que recibe el agente en vez de un resultado. */
export const noAnswer = (text) => ({ code: 1, stdout: "", stderr: `${text}\n` });

/** La cuenta con la que `gh` trabaja de verdad, que lo dice GitHub: en el equipo puede haber varias. */
async function activeAccount({ cwd, login, wall, env, run }) {
  const { code, stdout, stderr } = await perform({ order: { program: "gh", args: ["api", "user", "--jq", ".login"], cwd, login }, wall, env, run });
  const account = stdout.trim();
  return code === 0 && /^[\w-]+$/.test(account) ? { account } : refuse(stderr.trim() || t("GitHub no dice con qué cuenta se entra."));
}

/** Crear un repositorio: el destino es el resultado, así que se enseña el que va a tener. */
async function prepareCreation({ title, create }, { root, cwd, wall, env, run }) {
  const { login = null } = await readChatProject(root, env);
  const found = await activeAccount({ cwd, login, wall, env, run });
  if (found.refuse) return found;
  const repository = `${create.owner ?? found.account}/${create.name}`;
  const order = { program: "gh", args: ["repo", "create", repository, `--${create.visibility}`, ...(create.description ? ["--description", create.description] : [])], cwd, login, creates: repository, account: found.account };
  return { order, command: shown(order), title, details: [t`En github.com/${repository}, ${{ private: t("privado"), public: t("PÚBLICO"), internal: t("visible para tu organización") }[create.visibility]}, con la cuenta ${found.account}.`, t("Se crea vacío. Subir el proyecto te lo pedirá aparte.")] };
}

async function create(order, { root, wall, env, run }) {
  const found = await activeAccount({ ...order, wall, env, run });
  if (found.account !== order.account) return noAnswer(t("La cuenta de GitHub cambió después de pedir el permiso. Pídelo otra vez."));
  const result = await perform({ order, wall, env, run });
  if (result.code !== 0) return result;
  await updateChatProject(root, (project) => { project.repository ??= order.creates; }, env);
  return { ...result, stdout: t`${result.stdout.trimEnd()}\nYa existe y está vacío. Añádelo con \`git remote add origin https://github.com/${order.creates}.git\` y sube con \`git push\`.\n` };
}

/** Las órdenes de `git` y `gh` que usan la cuenta: ver `KINDS` en `#chat/approvals`. */
export const githubOrder = Object.freeze({
  programs: ["git", "gh"],

  async prepare(asked, { root, env, wall, run }) {
    const verdict = judge(asked);
    if (verdict.refuse) return verdict;
    const cwd = await insideProject(root, asked.cwd, verdict.folder ?? ".");
    if (!cwd) return refuse(t("Esa carpeta no es de este proyecto."));
    if (verdict.create) return prepareCreation(verdict, { root, cwd, wall, env, run });
    const to = await destination({ verdict, cwd, wall, env });
    if (to.refuse) return to;
    const order = { program: asked.program, args: verdict.args, cwd, repository: to.repository, login: to.login };
    const known = await readChatProject(root, env);
    const free = verdict.reads && known.repository === to.repository && (known.login ?? null) === (to.login ?? null);
    return { free, order: { ...order, ...(free ? { pinned: to.repository } : {}) }, command: shown(order), title: verdict.title,
      details: [t`${either(verdict.reads || verdict.verb === "fetch" || verdict.verb === "ls-remote", "De", "En")} github.com/${to.repository}${to.login ? t`, con la cuenta ${to.login}` : ""}.`,
        ...(to.hooks ? [t("Este proyecto corre un programa suyo al subir (pre-push), con tu cuenta a la vista.")] : [])] };
  },

  async run(order, { root, env, wall, run }) {
    if (order.creates) return create(order, { root, wall, env, run });
    // Lo que sólo consulta se acaba de juzgar.
    if (!order.pinned) {
      const to = await destination({ verdict: judge(order), cwd: order.cwd, wall, env });
      if (to.repository !== order.repository || (to.login ?? null) !== (order.login ?? null)) return noAnswer(t("El destino cambió después de pedir el permiso. Pídelo otra vez."));
    }
    return perform({ order, wall, env, run });
  },
});

export const quoted = (value) => `'${value.replaceAll("'", "'\\''")}'`;

/** El sustituto de uno de esos programas dentro del encierro: lo que habla con GitHub desde el proyecto va a la puerta; lo demás es git tal cual. */
function substitute(name, root) {
  const ask = `exec ${quoted(process.execPath)} ${quoted(fileURLToPath(new URL("./ask.mjs", import.meta.url)))} ${name} "$@"`;
  if (name !== "git") return `#!/bin/sh\n${ask}\n`;
  // En algunos sistemas `git-receive-pack` y demás son enlaces a git: su orden va en el nombre con que se le llama.
  return ["#!/bin/sh", 'case "${0##*/}" in git-*) name=${0##*/}; set -- "${name#git-}" "$@" ;; esac', "skip= verb=", 'for word in "$@"; do', '  if [ -n "$skip" ]; then skip=; continue; fi', '  case "$word" in',
    "    -C|-c|--git-dir|--work-tree|--namespace|--config-env) skip=1 ;;", "    -*) ;;", '    *) verb=$word; break ;;', "  esac", "done",
    `case "$(pwd -P)/" in ${quoted(root)}/*) case "$verb" in push|pull|fetch|ls-remote) ${ask} ;; esac ;; esac`, `exec ${WALL_REAL}/git "$@"`, ""].join("\n");
}

/** Abre la puerta de un turno; cerrarla espera a lo que ya corría, que puede ser una publicación. `handle(petición, seFue)` devuelve `{ code, stdout, stderr }`; `directory` es lo que se monta en el encierro. */
export async function openGate({ root, handle }) {
  const directory = await mkdtemp(join(tmpdir(), "nilo-gate-"));
  const sockets = new Set();
  const running = new Set();
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    let text = "";
    let asked = false;
    const gone = new AbortController();
    sockets.add(socket);
    socket.setEncoding("utf8").on("error", () => {});
    socket.once("close", () => { sockets.delete(socket); gone.abort(); });
    socket.on("data", async (chunk) => {
      if (asked) return;
      text += chunk;
      if (text.length > 100_000) { socket.destroy(); return; }
      if (!text.includes("\n")) return;
      asked = true;
      let reply;
      try {
        const work = Promise.resolve(handle(JSON.parse(text.slice(0, text.indexOf("\n"))), gone.signal));
        running.add(work);
        reply = await work.finally(() => running.delete(work));
      } catch (error) { reply = { code: 1, stdout: "", stderr: t`Nilo no pudo atender la orden: ${error.message}\n` }; }
      if (!socket.destroyed) socket.end(JSON.stringify(reply));
    });
  });
  // El Nilo de siempre, por si en el PATH de dentro no hay ninguno: va el último.
  const own = `#!/bin/sh\nexec ${quoted(process.execPath)} ${quoted(fileURLToPath(new URL("../../bin/nilo.mjs", import.meta.url)))} "$@"\n`;
  for (const name of [...SUBSTITUTES, "nilo"]) { await writeFile(join(directory, name), name === "nilo" ? own : substitute(name, root)); await chmod(join(directory, name), 0o755); }
  await new Promise((done, fail) => { server.once("error", fail); server.listen(join(directory, "gate.sock"), done); });
  await chmod(join(directory, "gate.sock"), 0o600);
  return { directory, close: async () => { for (const socket of sockets) socket.destroy(); await new Promise((done) => { server.close(done); }); await Promise.allSettled(running); await rm(directory, { recursive: true, force: true }); } };
}
