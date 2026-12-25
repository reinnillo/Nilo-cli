import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { chmod, cp, mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { readJson, sha256, writeJsonAtomic } from "#core/json";
import { t } from "#core/texts";
import { WALL_FACT } from "#core/wall";
import { runCli } from "#agents/external-agents";
import { EXTERNAL_AGENTS } from "#agents/external-catalog";
import { confinementRemedy, diagnoseConfinement, systemHost } from "#agents/external-confinement";
import { ACCOUNT_CREDENTIALS, accountFile, machinePaths, namedAccounts } from "#autonomy/machine";
import { chatPaths } from "#chat/conversation";
import { secretFiles } from "#chat/secrets";
import { projectGuards } from "#governance/project-guards";
import { wallFilter } from "#chat/wall-filter";

/**
 * El encierro de un turno de chat (CH2, 1.7.5): dentro, el agente ve y cambia su
 * proyecto y nada más, así que no se le pregunta orden por orden.
 *
 * Se monta lo necesario, no se tapa lo conocido: en el equipo de otra persona hay
 * carpetas que Nilo no conoce. Entran los programas del sistema, el proyecto, las
 * CLIs con su sesión, el estado de Nilo sin sus conversaciones y las cachés de npm y
 * pnpm. No entran la carpeta personal, otros proyectos, `/run` (Docker, systemd) ni la
 * cuenta de GitHub, que sólo tiene la orden que el propietario permite (`#chat/gate`).
 * Los ficheros con claves del proyecto se ven vacíos, salvo que él los permita (EV1, 1.8.0).
 *
 * Lo que una sesión sin encierro ejecutaría después (ajustes, hooks, skills, plugins)
 * entra de sólo lectura: si no, lo escrito aquí saldría de aquí.
 *
 * bubblewrap no admite más de 9000 argumentos, y su línea se monta en cada turno: lo que crece con el uso del equipo
 * se tapa de una vez y se enseña lo de este proyecto, nunca una entrada por cada cosa ajena (EC1, 1.8.0). Las otras
 * listas sólo crecen al instalar programas o cuentas, o con los ficheros con claves del proyecto.
 *
 * Sólo en Linux, con bubblewrap; en Windows, dentro de WSL (`#chat/wsl`). Donde no arranca, el turno sólo consulta.
 */

/** Lo del sistema que se enseña. `/var`, `/srv`, `/mnt` y los demás no: ahí también viven proyectos. */
const SYSTEM = ["/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32", "/etc", "/opt", "/sys", "/nix", "/snap", "/var/lib/ca-certificates"];
/** Donde quedan, dentro, el git de verdad y la puerta. */
export const WALL_REAL = "/run/nilo/real";
export const WALL_DOOR = "/run/nilo/door";

/** Las cachés que se comparten. Lo que `npx` guarda para ejecutar después no: lo correría otra sesión sin encierro. */
const CACHES = [".npm", ".local/share/pnpm/store", ".cache/pnpm"];

/**
 * La carpeta de cada CLI. `fixed`: lo que ejecutaría o leería otra sesión, de sólo lectura, y se crea vacío si no
 * está para que tampoco se pueda estrenar. `writable`: su sesión y lo que renueva. Lo demás son conversaciones y
 * ficheros de otros proyectos, y se ve vacío; salvo lo que nombran sus propios ajustes, como el programa de un hook.
 */
const CLI_FOLDERS = Object.freeze({
  claude: { name: ".claude", files: { "settings.json": "{}\n", "CLAUDE.md": "" }, settings: ["settings.json"],
    folders: ["agents", "commands", "hooks", "output-styles", "plugins", "rules", "skills"],
    writable: /^(\.credentials|\.last-|projects$|cache$|state$|statsig$|policy-limits|remote-settings|mcp-needs-auth-cache|stats-cache|.*\.lock$)/ },
  codex: { name: ".codex", files: { "config.toml": "", "AGENTS.md": "" }, settings: ["config.toml", "hooks.json"], folders: ["hooks", "packages", "plugins", "prompts", "rules", "skills"],
    writable: /^(auth\.|cache$|\.?tmp$|log$|models_cache|installation_id$|version\.json$|.*\.?locks?$)/ },
});

/** Lo de Nilo que un turno lee, y lo que además escribe. Las conversaciones y cualquier otra cosa que haya ahí no se ven. */
const NILO_READ = ["OWNER.md", "accounts", "account-offers.json", "autonomy-offers.json", "autonomy.json", "canal", "hub", "hub.json", "identity.json", "language.json", "machine.json", "profiles", "resume.json", "runtime", "update.json", "wake"];
const NILO_WRITE = ["feedback", "limits", "locks"];

const bind = (path, at = path) => ["--bind", path, at];
const show = (path, at = path) => ["--ro-bind", path, at];
const inside = (path, folder) => path === folder || path.startsWith(folder === "/" ? "/" : `${folder}/`);
/** Una ruta vacía no es ninguna: `realpath` la toma por la carpeta actual. */
const real = (path) => { try { return path ? realpathSync(path) : null; } catch { return null; } };
const entries = (path) => { try { return readdirSync(path, { withFileTypes: true }); } catch { return []; } };

/** Lo que hace falta de un programa instalado fuera del sistema: su paquete entero si es de npm; si no, su fichero. */
const programRoot = (path) => (path.includes("/node_modules/") ? path.slice(0, path.indexOf("/node_modules/") + "/node_modules".length) : path);

/** Los programas del PATH que no están en el sistema (nvm, `~/.local/bin`): sus carpetas y aquello a lo que apuntan. */
function programs(path, root, home) {
  const mounts = [];
  const seen = new Set();
  const add = (target) => { if (!seen.has(target) && !SYSTEM.some((folder) => inside(target, folder))) { seen.add(target); mounts.push(...show(target)); } };
  for (const directory of [...String(path ?? "").split(delimiter), dirname(process.execPath)]) {
    const actual = directory.startsWith("/") ? real(directory) : null;
    if (!actual || inside(actual, root)) continue;
    // Una carpeta del PATH que contiene la personal la enseñaría entera: de ella, sólo sus programas.
    const wide = inside(home, actual);
    if (!wide) add(actual);
    if (!wide && actual !== directory && !seen.has(directory) && !SYSTEM.some((folder) => inside(directory, folder))) { seen.add(directory); mounts.push("--symlink", actual, directory); }
    for (const entry of entries(actual)) {
      if (wide && entry.isFile() && !entry.name.startsWith(".")) add(join(actual, entry.name));
      const target = entry.isSymbolicLink() ? real(join(actual, entry.name)) : null;
      if (target && inside(home, target)) continue;
      // Una CLI de agente trae ficheros a su lado; de lo demás basta el programa.
      if (target && !inside(target, actual) && !inside(target, root)) add(["claude", "codex"].includes(entry.name) && !target.includes("/node_modules/") ? dirname(target) : programRoot(target));
    }
  }
  add(programRoot(fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "")));
  return mounts;
}

/** Las conversaciones de las carpetas de trabajo de Nilo que se enseñan, las últimas: hay una por cada encargo que tuvo la suya. */
const OWN_FOLDERS = 200;
const isFolder = (path) => { try { return lstatSync(path).isDirectory(); } catch { return false; } };

/** Dónde guarda Claude lo hablado en una carpeta. */
const claudeProject = (root) => root.replace(/[^a-zA-Z0-9]/g, "-");

/** La carpeta de una CLI dentro del encierro (ver `CLI_FOLDERS`). `blank(isDirectory)` da los montajes que vacían una ruta. */
async function cliFolder(provider, folder, { root, home, own, scratch, blank }) {
  const policy = CLI_FOLDERS[provider];
  for (const [name, content] of Object.entries(policy.files)) await writeFile(join(folder, name), content, { flag: "wx" }).catch((error) => { if (error.code !== "EEXIST") throw error; });
  for (const name of policy.folders) await mkdir(join(folder, name), { recursive: true });
  const settings = policy.settings.map((name) => { try { return readFileSync(join(folder, name), "utf8"); } catch { return ""; } }).join("\n");
  const mounts = bind(folder);
  for (const entry of entries(folder)) {
    const path = join(folder, entry.name);
    const fixed = Object.hasOwn(policy.files, entry.name) || policy.settings.includes(entry.name) || policy.folders.includes(entry.name) || settings.includes(`${policy.name}/${entry.name}`);
    if (fixed) mounts.push("--ro-bind-try", path, path);
    else if (!policy.writable.test(entry.name)) mounts.push(...await blank(path, entry.isDirectory()));
  }
  if (provider === "codex") {
    // Codex guarda juntas las conversaciones de todos los proyectos: aquí, las de éste aparte.
    await mkdir(join(own, "sessions"), { recursive: true });
    await mkdir(join(folder, "sessions"), { recursive: true });
    mounts.push(...bind(join(own, "sessions"), join(folder, "sessions")));
    return mounts;
  }
  // Claude tiene una carpeta por cada sitio donde se le ha hablado: todas quedan detrás de una, y se enseñan las de este
  // proyecto. Las que se crean durante el turno nacen en ella y `closeWall` las guarda en su sitio. Un enlace no se
  // enseña: lo pudo dejar un turno, y lo que nombra se buscaría fuera del encierro.
  const mine = claudeProject(root);
  const projects = join(folder, "projects");
  await mkdir(join(projects, mine), { recursive: true });
  const spoken = join(scratch, "conversaciones", sha256(folder).slice(0, 16));
  await mkdir(spoken, { recursive: true });
  await writeJsonAtomic(`${spoken}.json`, { to: projects, prefix: `${mine}--Nilo-` });
  const changed = (path) => { try { return lstatSync(path).mtimeMs; } catch { return 0; } };
  const nested = entries(projects).filter((entry) => entry.isDirectory() && entry.name.startsWith(`${mine}--Nilo-`)).map(({ name }) => join(projects, name));
  const recent = nested.length > OWN_FOLDERS ? nested.map((path) => [changed(path), path]).sort(([left], [right]) => right - left).slice(0, OWN_FOLDERS).map(([, path]) => path) : nested;
  mounts.push(...bind(spoken, projects), ...[join(projects, mine), ...recent].filter(isFolder).flatMap((path) => bind(path)));
  // Su configuración nombra los demás proyectos y puede declarar servidores que otra sesión ejecutaría: una copia, con lo de éste.
  const config = folder === join(home, policy.name) ? join(home, ".claude.json") : join(folder, ".claude.json");
  if (existsSync(config)) {
    const { projects = {}, mcpServers: _, ...rest } = JSON.parse(readFileSync(config, "utf8"));
    const copy = join(scratch, `claude-${sha256(folder).slice(0, 8)}.json`);
    await writeFile(copy, JSON.stringify({ ...rest, projects: Object.hasOwn(projects, root) ? { [root]: projects[root] } : {} }), { mode: 0o600 });
    mounts.push(...bind(copy, config));
  }
  return mounts;
}

/** El estado de Nilo y la carpeta de Claude pueden estar en discos distintos, y ahí no se renombra: se copia. */
const move = (from, to) => rename(from, to).catch(async (error) => { if (error.code !== "EXDEV") throw error; await cp(from, to, { recursive: true }); });

/** Lleva lo de una carpeta a otra sin pisar nada: con el mismo nombre, manda lo que ya estaba. */
async function mergeFolder(from, to) {
  if (!existsSync(to)) { await move(from, to); return; }
  if (!isFolder(to)) return;
  for (const { name } of entries(from)) {
    if (isFolder(join(from, name))) await mergeFolder(join(from, name), join(to, name));
    else if (!existsSync(join(to, name))) await move(join(from, name), join(to, name));
  }
}

/** Cierra un encierro, o lo que dejó un turno que murió: guarda las conversaciones que se crearon dentro y borra lo demás. Si no se pueden guardar, no borra nada. */
export async function closeWall(scratch) {
  const folder = join(scratch, "conversaciones");
  for (const file of (existsSync(folder) ? await readdir(folder) : []).filter((name) => name.endsWith(".json"))) {
    const { to, prefix } = await readJson(join(folder, file));
    const made = join(folder, file.slice(0, -".json".length));
    // Las que ya estaban dejan aquí su sitio, vacío.
    for (const entry of entries(made)) if (entry.isDirectory() && entry.name.startsWith(prefix) && entries(join(made, entry.name)).length) await mergeFolder(join(made, entry.name), join(to, entry.name));
  }
  await rm(scratch, { recursive: true, force: true });
}

/** La configuración de git del usuario sin lo que lleva cuentas, llaves o desvíos: quién firma los commits y sus gustos. */
async function gitSettings(scratch, env, extra = []) {
  const { code, stdout } = await runCli("git", ["config", "--global", "--includes", "--list", "-z"], { env, timeoutMs: 10_000 });
  const file = join(scratch, "gitconfig");
  const lines = [];
  for (const entry of code === 0 ? stdout.split("\0").filter(Boolean) : []) {
    const cut = entry.indexOf("\n");
    const key = cut < 0 ? entry : entry.slice(0, cut);
    const [, section, sub, name] = /^([^.]+)(?:\.(.*))?\.([^.]+)$/s.exec(key) ?? [];
    if (!section || /^(credential|url|http|https|include|includeif|gpg|ssh)$/i.test(section) || /^(gpgsign|signingkey|sshcommand|askpass|hookspath|fsmonitor)$/i.test(name)) continue;
    lines.push(`[${section}${sub ? ` ${JSON.stringify(sub)}` : ""}]\n\t${name} = ${cut < 0 ? "true" : JSON.stringify(entry.slice(cut + 1))}`);
  }
  // Lo que traiga de otro sitio va delante: lo de aquí manda.
  const brought = extra.map(([key, value]) => `[${key.slice(0, key.indexOf("."))}]\n\t${key.slice(key.indexOf(".") + 1)} = ${JSON.stringify(value)}`);
  await writeFile(file, `${[...brought, ...lines].join("\n")}\n`);
  return file;
}

/** Lo que el agente recibe del entorno: lo suyo y su cuenta, nada de lo que lleve a otra sesión de este equipo. */
const PASSED = /^(HOME|USER|LOGNAME|LANG|LANGUAGE|LC_.*|TZ|PATH|NILO_HOME|NILO_CHAT|NILO_ACCOUNT_.*|NILO_WAKE_DISABLED|NILO_HOST|(?:https?|no|all)_proxy|NODE_EXTRA_CA_CERTS|SSL_CERT_(?:FILE|DIR))$/i;
const ACCOUNT_VARIABLES = Object.values(ACCOUNT_CREDENTIALS).flatMap(({ tokens, folder }) => [...tokens, folder]);

export function wallEnvironment(env, { account = true } = {}) {
  const kept = Object.entries(env).filter(([key, value]) => value !== undefined && (PASSED.test(key) || (account && ACCOUNT_VARIABLES.includes(key))));
  return { ...Object.fromEntries(kept), SHELL: "/bin/bash", TERM: "dumb",
    // Una orden que espera un permiso espera a una persona: no la corta el tope de la herramienta.
    ...(account ? { BASH_DEFAULT_TIMEOUT_MS: "1200000", BASH_MAX_TIMEOUT_MS: "3600000" } : {}) };
}

/** Los programas a los que la puerta ocupa el sitio: todas las rutas por las que se llega a ellos desde el PATH. */
const placesOf = (name, path) => [...new Set(String(path ?? "").split(delimiter).filter((directory) => directory.startsWith("/")).map((directory) => real(join(directory, name))).filter(Boolean))];

/** Lo que el sistema no deja hacer desde el chat, sin mirar nada más; null si ahí puede trabajar. */
export const platformLimit = (platform = process.platform) => (platform === "linux" ? null
  : t`desde el chat, en ${platform === "win32" ? "Windows" : platform === "darwin" ? "Mac" : t("este sistema")} Nilo sólo puede consultar`);
/** Lo mismo, para quien aún no lo ha conectado: en Windows depende de lo que tenga instalado, y se mira al trabajar. */
export const chatLimit = (platform = process.platform) => (platform === "win32" ? t("en Windows, desde el chat Nilo cambia código sólo si tienes WSL preparado; si no, consulta, y al escribirle te dice qué falta") : platformLimit(platform));

const unavailable = (cause, why, steps = []) => ({ available: false, cause, why, steps });

/** Por qué no arranca bubblewrap aquí, y lo que hace quien administra el equipo para arreglarlo. */
async function explainFailure(env, output, loose) {
  if (/maximum number of arguments/i.test(String(output))) {
    return unavailable("bwrap-too-many", t`para protegerte tendría que tapar o enseñar demasiadas cosas una por una (${loose.keys} ficheros con claves en este proyecto y ${loose.programs} programas instalados), y el programa que encierra al agente no puede con tantas. Quita del proyecto los ficheros con claves que no uses, o dile a quien te entregó Nilo que te pasa esto`);
  }
  const host = systemHost({ run: runCli });
  if (!(await host.resolve("bwrap", env))) return unavailable("bwrap-missing", t("falta bubblewrap, el programa con que Nilo encierra al agente"), ["sudo apt install bubblewrap"]);
  const diagnosis = await diagnoseConfinement(EXTERNAL_AGENTS.codex, { status: "unavailable" }, host, { env });
  if (!diagnosis) return unavailable("bwrap-failed", t`bubblewrap no arranca (${String(output).trim().split("\n").at(-1).slice(0, 200)})`);
  let profileFile = null;
  if (diagnosis.profile) {
    profileFile = join(chatPaths(env).home, "apparmor-bwrap");
    await mkdir(dirname(profileFile), { recursive: true });
    await writeFile(profileFile, diagnosis.profile.text);
  }
  const { steps } = confinementRemedy(diagnosis, { profileFile });
  return unavailable(diagnosis.cause, diagnosis.why, diagnosis.target_present ? steps.slice(0, 1) : steps.filter((step) => step.startsWith("sudo")));
}

/**
 * Prepara el encierro de un turno y comprueba que arranca. Devuelve `available: false` con la causa, o:
 * - `agent(cwd)`: lo que va delante de la CLI (`runCli`, `prefix`), con la puerta puesta;
 * - `order(cwd)`: lo que va delante de una orden que el propietario permitió: el proyecto, sin las CLIs ni la puerta;
 * - `environment`, lo que el entorno del agente lleva de más, y `close()`;
 * - `covered` y `exposed`, los ficheros con claves que tapó y los que no puede tapar, porque los guarda git.
 * `docker`, el Docker del proyecto (`useProjectDocker`): entra su llave y nada más del equipo.
 * `homes`, otras carpetas personales que el proyecto no puede contener, y `git`, ajustes de git de fuera, `[clave, valor]`.
 */
export async function openWall({ root, env = process.env, door = null, shown = [], secrets = false, homes = [], git: settings = [], docker = null, platform = process.platform } = {}) {
  const limit = platformLimit(platform);
  if (limit) return unavailable("platform", limit);
  const home = real(env.HOME || homedir()) ?? homedir();
  const nilo = machinePaths(env).home;
  if ([home, nilo, ...homes].some((folder) => inside(folder, root)) || inside(root, nilo)) return unavailable("project-too-wide", t("la carpeta del proyecto contiene tu carpeta personal, y encerrar al agente en ella no protegería nada"));
  const chat = chatPaths(env).home;
  const scratch = join(chat, "walls", randomBytes(6).toString("hex"));
  await mkdir(join(scratch, "blank"), { recursive: true, mode: 0o700 });
  const close = () => closeWall(scratch);
  try {
    let blanks = 0;
    const blank = async (path, isDirectory) => {
      if (isDirectory) return ["--tmpfs", path];
      const file = join(scratch, "blank", String(blanks += 1));
      await writeFile(file, "");
      return bind(file, path);
    };
    const system = SYSTEM.filter((path) => existsSync(path)).flatMap((path) => { const at = real(path); return at !== path ? ["--symlink", at, path] : show(path); });
    const resolver = real("/etc/resolv.conf");
    const fact = join(scratch, "wall");
    await writeFile(fact, "nilo\n");
    await chmod(fact, 0o444);
    const git = await gitSettings(scratch, env, settings);
    const filter = wallFilter();
    if (filter) await writeFile(join(scratch, "filtro"), filter);
    // La base: los programas, y vacíos `/run`, `/tmp` y la carpeta personal.
    const tools = programs(env.PATH, root, home);
    const base = [...system, "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp", "--tmpfs", "/var/tmp", "--tmpfs", "/run",
      ...(resolver && !SYSTEM.some((folder) => inside(resolver, folder)) ? show(resolver) : []),
      "--tmpfs", home, ...tools, ...shown.filter((path) => existsSync(path)).flatMap((path) => show(path)), ...show(git, join(home, ".gitconfig"))];
    const last = ["--ro-bind", fact, WALL_FACT, "--unshare-pid", "--unshare-ipc", "--die-with-parent", "--new-session"];

    // Las CLIs: la de siempre y las cuentas de la máquina con carpeta propia, que también usa Nilo al repartir el trabajo.
    const own = join(chat, "codex", sha256(root).slice(0, 16));
    const folders = new Map(Object.entries(CLI_FOLDERS).map(([provider, { name }]) => [join(home, name), provider]));
    for (const { provider, name } of await namedAccounts(env)) {
      // La que entra con un token no tiene carpeta propia.
      const folder = real((await accountFile(provider, name, env)).values[ACCOUNT_CREDENTIALS[provider].folder]);
      if (folder && CLI_FOLDERS[provider]) folders.set(folder, provider);
    }
    const clis = [];
    for (const [folder, provider] of folders) if (existsSync(folder)) clis.push(...await cliFolder(provider, folder, { root, home, own, scratch, blank }));
    for (const name of NILO_WRITE) await mkdir(join(nilo, name), { recursive: true });
    await mkdir(join(own, "sqlite"), { recursive: true });
    const state = ["--tmpfs", nilo, ...NILO_READ.flatMap((name) => ["--ro-bind-try", join(nilo, name), join(nilo, name)]), ...NILO_WRITE.flatMap((name) => bind(join(nilo, name))),
      ...bind(join(own, "sqlite"), "/run/nilo/codex")];
    const caches = [...CACHES.filter((name) => existsSync(join(home, name))).flatMap((name) => bind(join(home, name))), ...(existsSync(join(home, ".npm")) ? ["--tmpfs", join(home, ".npm/_npx")] : [])];
    const gate = [];
    if (door) {
      gate.push(...show(door, WALL_DOOR));
      for (const name of ["git", "gh"]) {
        const [first, ...others] = placesOf(name, env.PATH);
        if (first) gate.push(...show(first, `${WALL_REAL}/${name}`), ...[first, ...others].flatMap((place) => show(join(door, name), place)));
      }
    }
    const keys = secrets ? { mounts: [], covered: [], exposed: [] } : await coverSecrets(root, scratch, env);
    const agent = [...base, ...caches, ...clis, ...state, ...bind(root), ...(await projectGuards(root)).flatMap(({ path, writable }) => (writable ? bind(path) : show(path))), ...keys.mounts, ...(docker ? show(docker.certificates) : []), ...gate, ...last];
    const order = [...base, ...bind(root), ...keys.mounts, ...last];
    const prefix = (mounts) => (cwd = root) => (filter ? { command: "sh", args: ["-c", 'exec 9<"$0"; exec bwrap --seccomp 9 "$@"', join(scratch, "filtro"), ...mounts, "--chdir", cwd] } : { command: "bwrap", args: [...mounts, "--chdir", cwd] });
    const probe = await runCli("true", [], { cwd: root, env: wallEnvironment(env), timeoutMs: 20_000, prefix: prefix(agent)() });
    if (probe.code !== 0) { await close(); return await explainFailure(env, probe.stderr || probe.error, { keys: keys.covered.length, programs: Math.round(tools.length / 3) }); }
    return { available: true, agent: prefix(agent), order: prefix(order), docker, environment: { CODEX_SQLITE_HOME: "/run/nilo/codex", ...docker?.environment, ...(door ? { PATH: [env.PATH, WALL_DOOR].filter(Boolean).join(delimiter) } : {}) }, covered: keys.covered, exposed: keys.exposed, close };
  } catch (error) {
    await close();
    throw error;
  }
}

/**
 * Tapa los ficheros con claves del proyecto (EV1, 1.8.0), para el agente y para la orden
 * que se permitió. Uno que guarda git no se puede: lo vería cambiado y un commit lo
 * borraría.
 */
async function coverSecrets(root, scratch, env) {
  const cover = join(scratch, "tapado");
  await writeFile(cover, t("# Nilo tapa este fichero en el chat, porque guarda claves. El propietario lo permite, en la carpeta del proyecto, con: nilo chat:project --secrets\n"));
  const found = { mounts: [], covered: [], exposed: [] };
  const seen = new Set();
  for (const path of await secretFiles(root)) {
    // Un enlace se tapa donde está lo que enseña; si eso está fuera del proyecto, el agente no llega.
    const at = real(path);
    if (!at || !inside(at, real(root)) || seen.has(at)) continue;
    seen.add(at);
    const { code } = await runCli("git", ["ls-files", "--error-unmatch", "--", basename(at)], { cwd: dirname(at), env, timeoutMs: 10_000 });
    const name = path.slice(root.length + 1);
    if (code === 0) found.exposed.push(name);
    else { found.covered.push(name); found.mounts.push("--ro-bind", cover, at); }
  }
  return found;
}

/** Una ruta que el propietario quiere enseñar dentro del encierro (`chat:project --show`), o por qué no se puede. */
export function shownPath(value, { env = process.env } = {}) {
  const home = real(env.HOME || homedir()) ?? homedir();
  const path = real(value.replace(/^~(?=$|[\\/])/, home));
  if (!path) throw new Error(t`CHAT-SHOW-MISSING: ${value} no existe en este equipo`);
  const closed = [machinePaths(env).home, ...[".ssh", ".gnupg", ".config/gh", ".docker", ".netrc", ".git-credentials"].map((name) => join(home, name))].map((folder) => folder.replaceAll(sep, "/"));
  const asked = path.replaceAll(sep, "/");
  if ([...closed, home.replaceAll(sep, "/")].some((folder) => inside(folder, asked)) || closed.some((folder) => inside(asked, folder))) {
    throw new Error(t`CHAT-SHOW-REFUSED: ${basename(path) || path} guarda llaves o cuentas, o contiene la carpeta que las guarda: enséñale sólo la carpeta que le hace falta`);
  }
  return path;
}
