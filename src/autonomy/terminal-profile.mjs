import { appendFile, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { homedir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { AGENT_MARKS } from "#core/language";
import { exists } from "#core/paths";
import { killTree } from "#core/processes";
import { resolveExecutable } from "#core/system";
import { t } from "#core/texts";
import { ACCOUNT_CREDENTIALS, ACCOUNT_MARKS, DEFAULT_ACCOUNT, machinePaths } from "#autonomy/machine";

/**
 * El perfil de las terminales del propietario (AC1, 1.8.1): qué fichero lee cada una al abrirse, la línea que carga
 * su cuenta y si una nueva entra de verdad con ella.
 *
 * El perfil es suyo: aquí sólo se escribe después de que él lo diga. Se añade al final un bloque marcado, una sola vez,
 * y quitarlo lo deja byte a byte como estaba. Comprobarlo abre una terminal y lee de ella el nombre de la cuenta,
 * nunca su token.
 */

const windows = process.platform === "win32";
/** Un perfil lento es normal; uno que no termina, también existe. */
const OPEN_MS = 15_000;
/** Las marcas no se traducen: hay que reconocerlas en cualquier idioma. */
const START = "# >>> nilo account:use >>>";
const END = "# <<< nilo account:use <<<";
const BLOCK = new RegExp(`(?:\\r?\\n)?${START}(?:(?!${START})[\\s\\S])*?${END}(?:\\r?\\n)?`);

/** Los intérpretes en cuyo perfil una directiva de Windows impide cargar nada. */
const BLOCKING = new Set(["Restricted", "AllSigned"]);

const ownHome = (env) => env.HOME ?? env.USERPROFILE ?? homedir();

/** El entorno de una terminal que se abre de nuevas: sin lo que dejó ésta, ni lo de un agente, ni ninguna credencial. */
function freshEnvironment(env) {
  const inherited = new Set([...AGENT_MARKS, ...Object.values(ACCOUNT_MARKS), ...Object.values(ACCOUNT_CREDENTIALS).flatMap(({ tokens, folder }) => [...tokens, folder]),
    // Heredada de otro PowerShell, cada una rompería al que se abre: carga sus módulos o su directiva.
    "PSMODULEPATH", "PSEXECUTIONPOLICYPREFERENCE"]);
  return Object.fromEntries(Object.entries(env).filter(([key]) => !inherited.has(key.toUpperCase())));
}

/**
 * Lo que un intérprete contesta entre `<nilo:` y `>`, o null si no contesta a tiempo. No espera a que cierre: un perfil
 * puede dejar algo suyo en marcha con la salida abierta. Fuera de Windows va en su propia sesión, para que uno
 * interactivo no se quede con la terminal desde la que se mira.
 */
function answerOf(command, args, { env, timeoutMs = OPEN_MS }) {
  return new Promise((resolve) => {
    let output = "", timer = null;
    const child = spawn(command, args, { env: freshEnvironment(env), cwd: ownHome(env), stdio: ["ignore", "pipe", "ignore"], windowsHide: true, detached: !windows });
    const finish = (answer) => {
      if (timer === null) return;
      clearTimeout(timer); timer = null;
      child.stdout.destroy(); child.unref();
      if (answer === null) killTree(child).catch(() => {});
      resolve(answer);
    };
    timer = setTimeout(() => finish(null), timeoutMs);
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      output = (output + chunk).slice(-64_000);
      const found = /<nilo:([^>]*)>/.exec(output);
      if (found) finish(found[1]);
    });
    child.once("error", () => finish(null));
    child.once("exit", () => setTimeout(() => finish(null), 500));
  });
}

const posixQuote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
/** En ASCII, valga la codificación que valga el perfil: Windows PowerShell 5.1 y PowerShell 7 leen distinto uno sin marca. */
const powershellQuote = (value) => {
  const text = `'${String(value).replaceAll("'", "''")}'`;
  return /^[\x20-\x7e]*$/.test(text) ? text : `(${text.replace(/[^\x20-\x7e]/g, (char) => `'+[char]${char.charCodeAt(0)}+'`)})`;
};

function posixShell(command, id, env, timeoutMs) {
  const home = ownHome(env);
  const file = join(machinePaths(env).home, "account.sh");
  const ask = `printf '<nilo:%s|%s>' ${Object.values(ACCOUNT_MARKS).map((mark) => `"\${${mark}-}"`).join(" ")}`;
  const probe = (flags) => () => answerOf(command, [...flags, "-c", ask], { env, timeoutMs });
  const block = `case $- in *i*) if [ -r ${posixQuote(file)} ]; then . ${posixQuote(file)}; fi ;; esac`;
  if (id === "zsh") {
    const profile = join(env.ZDOTDIR || home, ".zshrc");
    return { id, name: "zsh", file, block, newline: "\n", openings: async () => [{ profile, probe: probe(["-i"]) }] };
  }
  return { id, name: "bash", file, block, newline: "\n",
    async openings() {
      // La de inicio de sesión (un servidor por ssh, la Terminal de macOS) lee sólo el primero que exista de estos tres.
      let login = join(home, ".bash_profile");
      for (const name of [".profile", ".bash_login", ".bash_profile"]) if (await exists(join(home, name))) login = join(home, name);
      return [{ profile: join(home, ".bashrc"), probe: probe(["-i"]) }, { profile: login, probe: probe(["-l", "-i"]) }];
    } };
}

function powershell(command, id, name, env) {
  const file = join(machinePaths(env).home, "account.ps1");
  const ask = `[Console]::Out.Write('<nilo:' + ${Object.values(ACCOUNT_MARKS).map((mark) => `$env:${mark}`).join(" + '|' + ")} + '>')`;
  let where = null;
  /** Dónde está su perfil lo sabe él: la carpeta Documentos se puede llevar a otro sitio. */
  const locate = () => (where ??= answerOf(command, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
    "[Console]::Out.Write('<nilo:' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$PROFILE)) + '|' + (Get-ExecutionPolicy) + '>')"], { env }).then((answer) => {
    const [profile, policy] = (answer ?? "").split("|");
    return profile ? { profile: Buffer.from(profile, "base64").toString("utf8"), policy } : null;
  }));
  return { id, name, file, block: `if (Test-Path -LiteralPath ${powershellQuote(file)}) { . ${powershellQuote(file)} }`, newline: "\r\n",
    async openings() {
      const found = await locate();
      return found ? [{ profile: found.profile, probe: () => answerOf(command, ["-NoLogo", "-NonInteractive", "-Command", ask], { env }) }] : [];
    },
    async blocked() {
      const policy = (await locate())?.policy;
      return BLOCKING.has(policy) ? { policy, command: "Set-ExecutionPolicy -Scope CurrentUser RemoteSigned" } : null;
    } };
}

/**
 * Las terminales de esta máquina que Nilo sabe preparar: el intérprete del propietario y, en Windows, los dos
 * PowerShell. `NILO_TERMINALS` limita cuáles (`bash,zsh`, u `off`): las pruebas no abren las del propietario.
 */
export async function terminalShells(env = process.env, platform = process.platform, { timeoutMs } = {}) {
  const only = env.NILO_TERMINALS ? env.NILO_TERMINALS.split(",").map((name) => name.trim()) : null;
  const wanted = (id) => !only || only.includes(id);
  const found = [];
  let own = env.SHELL;
  if (!own && platform !== "win32") try { own = userInfo().shell; } catch { /* sin usuario en el sistema, como en algún contenedor */ }
  const id = own ? basename(own.replaceAll("\\", "/")).replace(/\.exe$/i, "").toLowerCase() : null;
  // Una ruta como /usr/bin/bash no es de Windows, y el `bash` de su PATH puede ser el de WSL, que es otra máquina.
  if (["bash", "zsh"].includes(id) && wanted(id) && (platform !== "win32" || /^[A-Za-z]:/.test(own)) && isAbsolute(own) && await exists(own)) found.push(posixShell(own, id, env, timeoutMs));
  if (platform === "win32") {
    for (const [name, key, title] of [["powershell", "powershell", "Windows PowerShell"], ["pwsh", "pwsh", "PowerShell 7"]]) {
      if (!wanted(key)) continue;
      try { found.push(powershell(await resolveExecutable(name, env), key, title, env)); } catch { /* no está instalado */ }
    }
  }
  return found;
}

/* ---------- El perfil ---------- */

/** El texto de un perfil sin perder un byte: el que no lleva marca de UTF-16 se lee byte a carácter. */
async function readProfile(path) {
  let bytes;
  try { bytes = await readFile(path); } catch (error) { if (error.code === "ENOENT") return { text: null, encoding: "latin1" }; throw error; }
  if (bytes[0] === 0xfe && bytes[1] === 0xff) throw new Error(t`${path} está en una codificación que Nilo no sabe editar (UTF-16 BE)`);
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf16le" : "latin1";
  return { text: bytes.toString(encoding), encoding };
}

const encoded = (text, encoding) => (encoding === "latin1" ? Buffer.from(text, "utf8").toString("latin1") : text);

/** ¿Lo carga ya una línea suya, puesta a mano? Vale escrita con `~` o con la variable de su carpeta. */
function byHand({ text, encoding }, file, env) {
  const readable = encoding === "latin1" ? Buffer.from(text ?? "", "latin1").toString("utf8") : text;
  const plain = (value) => value.replaceAll("\\", "/").toLowerCase();
  const home = plain(ownHome(env));
  return readable.replace(BLOCK, "").split(/\r?\n/).some((line) => !line.trim().startsWith("#")
    && plain(line).replace(/~(?=\/)|\$\{?home\}?|\$\{?env:userprofile\}?/g, () => home).includes(plain(file)));
}

const inPlace = (profile, shell, env) => profile.text !== null && (BLOCK.test(profile.text) || byHand(profile, shell.file, env));

/** Deja el bloque en un perfil, una sola vez. Devuelve si cambió algo. */
async function putBlock(path, shell, env) {
  const profile = await readProfile(path);
  const { text, encoding } = profile;
  const newline = text ? (text.includes("\r\n") ? "\r\n" : "\n") : shell.newline;
  const block = encoded([START, shell.block, END, ""].join(newline), encoding);
  const present = text === null ? null : BLOCK.exec(text);
  if (present) {
    const next = text.replace(BLOCK, () => (/^\r?\n/.exec(present[0])?.[0] ?? "") + block);
    if (next === text) return false;
    await writeFile(path, Buffer.from(next, encoding));
    return true;
  }
  if (text !== null && byHand(profile, shell.file, env)) return false;
  if (text === null) await mkdir(dirname(path), { recursive: true });
  // Añadir no puede dejar a medias lo que ya había. Sin salto delante, el fichero lo creó Nilo.
  await appendFile(path, Buffer.from((text === null ? "" : newline) + block, encoding));
  return true;
}

/** Quita el bloque de un perfil; si el fichero lo creó Nilo y no hay nada más, el fichero. */
async function dropBlock(path) {
  const { text, encoding } = await readProfile(path);
  const present = text === null ? null : BLOCK.exec(text);
  if (!present) return false;
  if (present[0] === text && text.startsWith(START)) await rm(await realpath(path));
  else await writeFile(path, Buffer.from(text.replace(BLOCK, ""), encoding));
  return true;
}

/* ---------- Lo que se hace con ellas ---------- */

const shortened = (path, env) => { const home = ownHome(env); return path.startsWith(home) ? `~${path.slice(home.length)}` : path; };

/** true si entra con las cuentas esperadas, false si no, null si no contestó. Sin marca entra con la sesión de su CLI. */
async function enters(opening, expected) {
  const answer = await opening.probe();
  if (answer === null) return null;
  const names = answer.split("|");
  return Object.keys(ACCOUNT_MARKS).every((provider, index) => !expected[provider] || (names[index] || DEFAULT_ACCOUNT) === expected[provider]);
}

const together = (results) => (results.includes(false) ? false : results.includes(null) || !results.length ? null : true);

function described(shell, { loads, changed = [], blocked = null, problem = null }, env) {
  const why = loads === true ? null : problem ?? (blocked ? t`Windows no deja que ${shell.name} cargue su perfil (la directiva de ejecución es ${blocked.policy})`
    : loads === null ? t("no contestó a tiempo, así que no se sabe") : null);
  return { terminal: shell.name, loads, ...(changed.length ? { changed: changed.map((path) => shortened(path, env)) } : {}), ...(why ? { why } : {}), ...(blocked && loads !== true ? { command: blocked.command } : {}) };
}

/** Abre una terminal nueva de cada tipo y mira con qué cuenta entra. No cambia nada. */
export async function checkTerminals(expected, { env = process.env, platform, shells } = {}) {
  return Promise.all((shells ?? await terminalShells(env, platform)).map(async (shell) => {
    const openings = await shell.openings();
    const loads = together(await Promise.all(openings.map((opening) => enters(opening, expected))));
    return described(shell, { loads, blocked: loads === true ? null : await shell.blocked?.() }, env);
  }));
}

/** ¿Está la línea en su sitio? Sólo lee los perfiles, sin abrir ninguna terminal: que esté no asegura que entre. */
export async function terminalsReady({ env = process.env, platform, shells } = {}) {
  return Promise.all((shells ?? await terminalShells(env, platform)).map(async (shell) => {
    const [main] = await shell.openings();
    const ready = main ? await readProfile(main.profile).then((profile) => inPlace(profile, shell, env), () => null) : null;
    return { terminal: shell.name, ready, ...(main ? { profile: shortened(main.profile, env) } : {}) };
  }));
}

/** Con permiso del propietario: la línea en el perfil de cada terminal que no entre ya, y otra terminal nueva para comprobarlo. */
export async function prepareTerminals(expected, { env = process.env, platform, shells } = {}) {
  return Promise.all((shells ?? await terminalShells(env, platform)).map(async (shell) => {
    const changed = [];
    try {
      const blocked = await shell.blocked?.() ?? null;
      // Con el perfil prohibido, crearlo sólo añadiría un error a cada terminal que abra.
      if (blocked) return described(shell, { loads: false, blocked }, env);
      const results = [];
      for (const opening of await shell.openings()) {
        let loads = await enters(opening, expected);
        if (loads !== true && await putBlock(opening.profile, shell, env)) { changed.push(opening.profile); loads = await enters(opening, expected); }
        results.push(loads);
      }
      return described(shell, { loads: together(results), changed }, env);
    } catch (error) { return described(shell, { loads: false, changed, problem: error.message }, env); }
  }));
}

/** Quita de los perfiles lo que puso Nilo. Una línea puesta a mano se queda, y se dice dónde. */
export async function releaseTerminals({ env = process.env, platform, shells } = {}) {
  const removed = new Set(), kept = new Set(), problems = [];
  for (const shell of shells ?? await terminalShells(env, platform)) {
    // Los tres de bash: cuál se lee pudo cambiar desde que se puso.
    const extra = shell.id === "bash" ? [".bash_profile", ".bash_login", ".profile"].map((name) => join(ownHome(env), name)) : [];
    for (const path of new Set([...(await shell.openings()).map((opening) => opening.profile), ...extra])) {
      try {
        if (await dropBlock(path)) removed.add(shortened(path, env));
        const left = await readProfile(path);
        if (left.text !== null && byHand(left, shell.file, env)) kept.add(shortened(path, env));
      } catch (error) { problems.push(error.message); }
    }
  }
  return { removed: [...removed], kept: [...kept], ...(problems.length ? { problems } : {}) };
}
