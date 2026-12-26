import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { containingProject, exists } from "#core/paths";
import { readJson } from "#core/json";
import { resolveExecutable } from "#core/system";
import { fixedExecutors } from "#agents/model-profile";
import { PROVIDER_IDS } from "#agents/roles";
import { observeSession, runCli } from "#agents/external-agents";
import { EXTERNAL_AGENTS } from "#agents/external-catalog";
import { classifyEnding, parseStructured } from "#agents/external-failures";
import { recordProviderEnding } from "#agents/external-providers";
import { cancelled, confirm } from "#core/dialog";
import { agentRuns } from "#core/language";
import { either, p, t } from "#core/texts";
import { readAccountLimits } from "#runtime/account-limits";
import { checkTerminals, prepareTerminals, releaseTerminals, terminalsReady } from "#autonomy/terminal-profile";
import { ACCOUNT_CREDENTIALS, ACCOUNT_MARKS, CLAUDE_LIMITS_NOTICE, DEFAULT_ACCOUNT, TOKEN_LIFETIME_DAYS, UNATTENDED_ENV, accountEnvironment, accountEnvironmentPath, accountFile, accountProjects,
  assertTokenDate, canonicalAccount, environmentWith, findAccount, machinePaths, markedAccount, namedAccounts, parseAccount, principalAccount, readRegistry, sameRoot, sharedAccounts, tokenExpiry, writeMachine } from "#autonomy/machine";

/**
 * Las cuentas del propietario en esta máquina (MC4, 1.7.3): conectarlas una vez,
 * decir cuál es la principal y pasar de una a otra sin volver a iniciar sesión.
 *
 * El token lo escribe su dueño en el fichero de la cuenta, en su editor. Nilo lo
 * comprueba con la CLI y no lo enseña, ni lo pone en un argumento, un registro o
 * un mensaje. Nada de esto toca el temporizador, y el perfil de su terminal, sólo si él lo dice (AC1, 1.8.1).
 */

const failure = (code, message) => Object.assign(new Error(`${code}: ${message}`), { code });

/** Conectar, cambiar y quitar cuentas es del propietario: ni una sesión desatendida ni el run de un rol lo hacen. */
function assertOwner(env, action) {
  const run = env[UNATTENDED_ENV] ?? env.NILO_EXTERNAL_RUN;
  if (run) throw failure("ACCOUNT-OWNER-ONLY", t`${action} es del propietario y esto es un trabajo que lanzó Nilo (${run}); lo hace él`);
}

/** El perfil de una terminal es de quien se sienta en ella: un agente no lo toca, aunque la sesión sea suya (AC1, 1.8.1). */
function assertOwnTerminal(env, command) {
  if (agentRuns(env)) throw failure("ACCOUNT-OWNER-ONLY", t`cambiar el perfil de sus terminales es del propietario, no de un agente. Pídele que ejecute en la suya: ${command}`);
}

/** El registro con un cambio aplicado; sin registro, uno que sólo guarda cuentas. */
async function changeRegistry(env, change) {
  const registry = change((await readRegistry(env)) ?? { projects: [] });
  delete registry.updated_at;
  await writeMachine(registry, env);
  return registry;
}

/**
 * La cuenta principal de un proveedor: la elegida o, si nunca se eligió, la
 * única que usan los proyectos de la máquina. Con varias, la de su CLI.
 */
function principalOf(registry, provider) {
  const used = new Set(accountProjects(registry).filter((entry) => entry.provider === provider).map((entry) => entry.account));
  return principalAccount(registry, provider) ?? (used.size === 1 ? parseAccount([...used][0]).name : DEFAULT_ACCOUNT);
}

/** Lo que manda sobre la cuenta elegida y puede hacer que se trabaje con otra: se dice, no se toca. */
export async function overridingCredentials(root = null, env = process.env) {
  const found = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"].filter((key) => env[key]).map((key) => t`${key} está en tu terminal`);
  const home = env.CLAUDE_CONFIG_DIR ?? join(env.USERPROFILE ?? env.HOME ?? homedir(), ".claude");
  const files = [join(home, "settings.json"), ...(root ? [join(root, ".claude", "settings.json"), join(root, ".claude", "settings.local.json")] : [])];
  for (const path of files) if ((await readJson(path).catch(() => null))?.apiKeyHelper) found.push(t`apiKeyHelper está en ${path}`);
  return found.map((what) => t`${what} y manda sobre la cuenta que elijas: Claude Code entrará con esa clave mientras siga ahí`);
}

/** `nilo account:list`: cada cuenta, cuál es la principal, quién la usa y cuándo caduca. */
export async function listAccounts({ env = process.env, now = new Date() } = {}) {
  const registry = await readRegistry(env);
  const projects = accountProjects(registry);
  const accounts = [];
  const named = await namedAccounts(env);
  const limits = await readAccountLimits({ env, now });
  for (const provider of PROVIDER_IDS) {
    const principal = principalOf(registry, provider);
    const here = markedAccount(provider, env);
    // Las que tienen con qué entrar, la de su CLI y las que un proyecto nombra aunque ya no tengan fichero.
    const names = [...new Set([...named.filter((account) => account.provider === provider).map((account) => account.name),
      ...projects.filter((project) => project.provider === provider).map((project) => parseAccount(project.account).name), DEFAULT_ACCOUNT])];
    for (const name of names) {
      const key = `${provider}:${name}`;
      const credential = name === DEFAULT_ACCOUNT ? "session" : named.find((account) => account.key === key)?.credential ?? null;
      const expiry = credential === "token" ? tokenExpiry(registry, key, now) : null;
      accounts.push({ account: key, credential, principal: name === principal, this_terminal: here === name,
        projects: projects.filter((project) => project.account === key).map((project) => project.root),
        limits: null, ...limits.get(key), ...(expiry ? { expires_at: expiry.expires_at, days_left: expiry.days_left } : {}),
        ...(expiry?.warn ? { warning: { message: expiry.why, command: expiry.command } } : {}),
        ...(credential === null ? { warning: { message: t`${key} no está conectada: quien la usa trabaja con la sesión de su CLI`, command: `nilo account:connect ${name}${provider === "claude" ? "" : ` --provider ${provider}`}` } } : {}) });
    }
  }
  return { accounts };
}

const quoteShell = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
const quotePowerShell = (value) => `'${String(value).replaceAll("'", "''")}'`;

/** Los ficheros que cargan la principal al abrir una terminal: dicen dónde está cada cuenta, no lo que contiene. */
export function shellFiles(registry, env = process.env) {
  const { home } = machinePaths(env);
  const chosen = PROVIDER_IDS.filter((provider) => principalAccount(registry, provider)).map((provider) => {
    const name = principalAccount(registry, provider);
    const { tokens, folder } = ACCOUNT_CREDENTIALS[provider];
    return { name, mark: ACCOUNT_MARKS[provider], keys: [...tokens, folder], path: name === DEFAULT_ACCOUNT ? null : accountEnvironmentPath(`${provider}:${name}`, env) };
  });
  const header = [t("# Carga la cuenta principal de Nilo en esta terminal. No contiene secretos."), t("# Lo escribe nilo account:use: no lo edites.")];
  const sh = [...header, 'if [ -z "${CLAUDECODE:-}${NILO_UNATTENDED:-}${NILO_EXTERNAL_RUN:-}" ]; then',
    "  nilo_account_load() {", "    nilo_cr=$(printf '\\r')", '    while IFS= read -r nilo_line || [ -n "$nilo_line" ]; do',
    '      nilo_line=${nilo_line%"$nilo_cr"}', '      nilo_line=${nilo_line#export }', '      case $nilo_line in *=*) ;; *) continue ;; esac',
    '      nilo_key=${nilo_line%%=*}', "      case $nilo_key in ''|[0-9]*|*[!A-Za-z0-9_]*) continue ;; esac", '      nilo_value=${nilo_line#*=}',
    "      case $nilo_value in \\\"*\\\") nilo_value=${nilo_value#\\\"}; nilo_value=${nilo_value%\\\"} ;; \\'*\\') nilo_value=${nilo_value#\\'}; nilo_value=${nilo_value%\\'} ;; esac",
    '      export "$nilo_key=$nilo_value"', '    done < "$1"', "    unset nilo_cr nilo_line nilo_key nilo_value", "  }",
    ...chosen.flatMap(({ name, mark, keys, path }) => (path
      ? [`  if [ -r ${quoteShell(path)} ]; then`, `    unset ${keys.join(" ")}`, `    nilo_account_load ${quoteShell(path)}`, `    export ${mark}=${name}`, "  fi"]
      : [`  case "\${${mark}:-${DEFAULT_ACCOUNT}}" in ${DEFAULT_ACCOUNT}) ;; *) unset ${keys.join(" ")} ;; esac`, `  export ${mark}=${DEFAULT_ACCOUNT}`])),
    "  unset -f nilo_account_load", "fi", ""].join("\n");
  const ps1 = [...header, "if (-not ($env:CLAUDECODE -or $env:NILO_UNATTENDED -or $env:NILO_EXTERNAL_RUN)) {",
    ...chosen.flatMap(({ name, mark, keys, path }) => {
      const clear = `foreach ($niloKey in ${keys.map(quotePowerShell).join(", ")}) { Remove-Item -LiteralPath "Env:$niloKey" -ErrorAction SilentlyContinue }`;
      return path ? [`  if (Test-Path -LiteralPath ${quotePowerShell(path)}) {`, `    ${clear}`, `    foreach ($niloLine in Get-Content -LiteralPath ${quotePowerShell(path)} -Encoding UTF8) {`,
        "      if ($niloLine.Trim() -match '^(?:export\\s+)?([A-Za-z_][A-Za-z0-9_]*)\\s*=\\s*(.*)$') {", "        $niloKey = $Matches[1]; $niloValue = $Matches[2]",
        "        if ($niloValue -match '^([\"''])(.*)\\1$') { $niloValue = $Matches[2] }", "        [Environment]::SetEnvironmentVariable($niloKey, $niloValue, 'Process')", "      }", "    }",
        `    $env:${mark} = ${quotePowerShell(name)}`, "  }"]
        : [`  if ($env:${mark} -and $env:${mark} -ne '${DEFAULT_ACCOUNT}') { ${clear} }`, `  $env:${mark} = '${DEFAULT_ACCOUNT}'`];
    }), "  Remove-Variable niloKey, niloValue, niloLine -ErrorAction SilentlyContinue", "}", ""].join("\r\n");
  // La marca de orden de bytes: sin ella Windows PowerShell 5.1 lee mal una ruta con acentos.
  return [{ shell: "sh", path: join(home, "account.sh"), content: sh, line: `. ${quoteShell(join(home, "account.sh"))}`, where: t("~/.bashrc o ~/.zshrc") },
    { shell: "powershell", path: join(home, "account.ps1"), content: `\uFEFF${ps1}`, line: `. ${quotePowerShell(join(home, "account.ps1"))}`, where: t("en PowerShell se abre con notepad $PROFILE") }];
}

/** La orden que deja las terminales entrando con una cuenta. */
const terminalsCommand = ({ provider, name }) => `nilo account:use ${name}${provider === "claude" ? "" : ` --provider ${provider}`} --terminals`;

/**
 * Las terminales nuevas, tras cambiar la principal (AC1, 1.8.1): se abre una de cada tipo y, si no entra con la cuenta,
 * se deja lista con permiso del propietario (`terminals`, o su sí en `ui`). Hasta 1.8.0 se daba por hecho.
 */
async function settleTerminals(target, { terminals, ui, env, platform, shells }) {
  const expected = { [target.provider]: target.name };
  const options = { env, platform, shells };
  if (terminals) return prepareTerminals(expected, options);
  const checked = await checkTerminals(expected, options);
  // Lo que Windows prohíbe no lo arregla un permiso: se dice cómo.
  const pending = checked.filter((entry) => entry.loads !== true && !entry.command);
  if (!ui || agentRuns(env) || !pending.length) return checked;
  const token = target.provider === "claude" && (await accountFile(target.provider, target.name, env)).credential === "token";
  ui.say([{ title: t("Tus terminales") }, t`Una terminal nueva (${pending.map((entry) => entry.terminal).join(", ")}) todavía no entra con ${target.key}. Nilo puede añadir una línea al final de su perfil, que se quita con nilo account:use --off.`,
    ...(token ? [t("Entran con el acceso de un año: a cambio, en ellas dejan de funcionar Remote Control y los conectores de claude.ai.")] : [])]);
  const agreed = await confirm(ui, t("¿La añado?")).catch((error) => { if (cancelled(error)) return false; throw error; });
  return agreed ? prepareTerminals(expected, options) : checked;
}

/** `nilo account:use --off`: las terminales nuevas vuelven a entrar con la sesión de su CLI. La cuenta principal no cambia. */
export async function leaveTerminals({ env = process.env, platform, shells } = {}) {
  assertOwner(env, t("cambiar el perfil de tus terminales"));
  assertOwnTerminal(env, "nilo account:use --off");
  return { terminals: "off", ...await releaseTerminals({ env, platform, shells }) };
}

/** La cuenta elegida de cada proveedor, sin las que son la sesión de su CLI: ésas no necesitan nada en la terminal. */
const chosenAccounts = (registry) => PROVIDER_IDS.map((provider) => ({ provider, name: principalAccount(registry, provider) })).filter(({ name }) => name && name !== DEFAULT_ACCOUNT);

/**
 * Las cuentas elegidas y si las terminales entran con ellas, o null si no hay ninguna elegida. `open` abre una de cada
 * tipo para saberlo (`doctor`); sin él sólo se mira si está la línea (`account:list`).
 */
export async function chosenTerminals({ open = false, env = process.env, platform, shells } = {}) {
  const chosen = chosenAccounts(await readRegistry(env));
  if (!chosen.length) return null;
  const found = open ? await checkTerminals(Object.fromEntries(chosen.map(({ provider, name }) => [provider, name])), { env, platform, shells }) : await terminalsReady({ env, platform, shells });
  return found.length ? { accounts: chosen.map(({ provider, name }) => `${provider}:${name}`), shells: found, command: terminalsCommand(chosen[0]) } : null;
}

/**
 * `nilo account:use NOMBRE [--project PATH] [--terminals] [--dry-run]`: cambia la principal y
 * los proyectos que usaban la anterior, o sólo un proyecto. Lo que ya está
 * abierto termina con su cuenta. `byOwner`: lo pide él desde la página, que pudo abrir un agente.
 */
export async function useAccount({ name, provider = null, project, dryRun = false, terminals = false, byOwner = false, ui = null, env = process.env, platform = process.platform, shells } = {}) {
  assertOwner(env, t("cambiar de cuenta"));
  if (terminals && project !== undefined) throw failure("ACCOUNT-USE-OPTIONS", t("tus terminales entran con la cuenta principal, no con la de un proyecto: usa --terminals sin --project"));
  const target = await findAccount(name, { provider, env });
  if (terminals && !byOwner) assertOwnTerminal(env, terminalsCommand(target));
  const root = project === undefined ? null : await containingProject(project);
  if (project !== undefined && !root) throw failure("NILO-NOT-INSTALLED", t`${project} no está en ningún proyecto de Nilo`);
  const before = (await readRegistry(env)) ?? { projects: [] };
  const previous = `${target.provider}:${principalOf(before, target.provider)}`;
  const mine = accountProjects(before).filter((entry) => entry.provider === target.provider);
  const moves = (entry) => parseAccount(entry.account).provider === target.provider && entry.account !== target.key
    && (root ? sameRoot(entry.root, root) : entry.account === previous);
  const changed = mine.filter(moves).map(({ root: path, account }) => ({ root: path, from: account }));
  const assigned = root && mine.some((entry) => sameRoot(entry.root, root));
  if (root && !assigned) changed.push({ root, from: previous });
  const change = (registry) => {
    const moved = (list) => list?.map((entry) => (moves(entry) ? { ...entry, account: target.key } : entry));
    const own = moved(registry.project_accounts) ?? [];
    return { ...registry, projects: moved(registry.projects), ...(own.length || (root && !assigned) ? { project_accounts: [...own, ...(root && !assigned ? [{ root, account: target.key }] : [])] } : {}),
      ...(root ? {} : { principal: { ...(registry.principal ?? {}), [target.provider]: target.name } }) };
  };
  const files = root ? [] : shellFiles(change(before), env);
  if (!dryRun) {
    await changeRegistry(env, change);
    await mkdir(machinePaths(env).home, { recursive: true });
    for (const file of files) await writeFile(file.path, file.content, "utf8");
  }
  const shell = files.find((file) => file.shell === (platform === "win32" ? "powershell" : "sh"));
  const seen = root ? [] : dryRun ? await terminalsReady({ env, platform, shells }) : await settleTerminals(target, { terminals, ui, env, platform, shells });
  const loads = seen.length > 0 && seen.every((entry) => (dryRun ? entry.ready : entry.loads) === true);
  const kept = root ? [] : mine.filter((entry) => !moves(entry) && entry.account !== target.key).map(({ root: path, account }) => ({ root: path, account }));
  const overriding = target.provider === "claude" ? await overridingCredentials(root, env) : [];
  return { account: target.key, ...(root ? { project: root } : { principal: true, previous }), applied: !dryRun, changed, ...(kept.length ? { kept } : {}),
    ...(shell ? { terminal: { loads, ...(dryRun ? {} : { checked: seen }), line: shell.line, where: shell.where, files: files.map((file) => file.path), command: terminalsCommand(target),
      this_terminal: (markedAccount(target.provider, env) ?? DEFAULT_ACCOUNT) === target.name } } : {}),
    note: root ? t("Lo que Nilo lance en ese proyecto irá con ella. Tus terminales siguen con la principal.") : t("Lo que ya está abierto termina con la cuenta con que se abrió. Cierra y vuelve a abrir tus terminales y sesiones para trabajar con la nueva")
      + (platform === "win32" ? t("; un programa abierto desde el menú de Windows no lee el perfil de la terminal: ábrelo desde ella.") : t("; en un servidor, reinicia también el de VS Code.")),
    ...(overriding.length ? { warnings: overriding } : {}) };
}

const TOKEN_KEY = "CLAUDE_CODE_OAUTH_TOKEN";
const PASTE_NOTE = Object.freeze([t("# Pega el token detras del signo = , en la misma linea, y guarda el fichero."), t("# Nilo lo comprueba y no lo ensena. No lo compartas con nadie.")]);

/** El token que se pegó, o por qué no lo parece. El motivo nunca lo enseña. */
export function pastedToken(text) {
  const lines = String(text).split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith("#"))
    // Otra variable de la cuenta (`CLAVE=valor`) no es un trozo del token.
    .filter((line) => !/^(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*\s*=/.test(line) || line.replace(/^export\s+/, "").startsWith(TOKEN_KEY))
    .map((line) => line.replace(/^(?:export\s+)?CLAUDE_CODE_OAUTH_TOKEN\s*=\s*/, "").replace(/^(["'])(.*)\1$/, "$2")).filter(Boolean);
  if (!lines.length) return { problem: t("el fichero está vacío: no hay ningún token guardado") };
  if (lines.length > 1 || /\s/.test(lines[0])) return { problem: t("el token está partido: tiene que ir entero en una sola línea, sin espacios") };
  if (lines[0].startsWith("sk-ant-api")) return { problem: t("eso es una clave de la API, no el token de claude setup-token") };
  if (!lines[0].startsWith("sk-ant-oat")) return { problem: t("eso no es el token de claude setup-token, que empieza por sk-ant-oat") };
  if (!/^[\w-]{60,}$/.test(lines[0])) return { problem: t("el token está cortado: cópialo entero") };
  return { token: lines[0] };
}

/** ¿Entra de verdad? Una petición mínima: `claude auth status` da por bueno cualquier token (contrastado con 2.1.355). */
async function probeToken(values, name, env) {
  const agent = EXTERNAL_AGENTS.claude;
  const { home } = machinePaths(env);
  const result = await runCli(agent.command, ["-p", "--output-format", "json", "--permission-mode", "dontAsk", "--model", "haiku"],
    { cwd: home, env: environmentWith("claude", name, values, env), input: t("Responde sólo: ok"), timeoutMs: 90_000 });
  const ending = classifyEnding({ access: "read", result, structured: parseStructured("claude-json", result.stdout), patterns: agent.endings.patterns });
  // Sin cupo también ha entrado: el límite es de la cuenta, y para saberlo la reconoció.
  if (["COMPLETED", "EXHAUSTED"].includes(ending.status)) return { state: "works", exhausted: ending.status === "EXHAUSTED" };
  if (ending.status === "AUTH") return { state: "rejected" };
  return { state: "unknown" };
}

/** Abre una CLI en la terminal del propietario: lo que él escribe y lo que ella enseña no pasan por Nilo. */
export const openInteractive = (command, args, { env, cwd }) => new Promise((resolve) => {
  // Sólo llegan constantes del catálogo de proveedores y códigos de sesión; en Windows las CLIs de npm son `.cmd` y necesitan el intérprete.
  const child = process.platform === "win32" ? spawn([command, ...args].join(" "), { env, cwd, stdio: "inherit", shell: true }) : spawn(command, args, { env, cwd, stdio: "inherit" });
  child.once("error", () => resolve(null));
  // Una que alguien cerró no tiene código, y sí arrancó.
  child.once("close", (code) => resolve(code ?? 1));
});

/** Abre un fichero en el editor del propietario y espera a que lo cierre, si su editor espera. */
async function openEditor(path, env) {
  const chosen = env.VISUAL || env.EDITOR;
  const windows = process.platform === "win32";
  const usual = async () => { try { await resolveExecutable("nano", env); return "nano"; } catch { return "vi"; } };
  const child = chosen ? spawn(`${chosen} ${windows ? `"${path}"` : quoteShell(path)}`, { env, stdio: "inherit", shell: true })
    : spawn(windows ? "notepad.exe" : await usual(), [path], { env, stdio: "inherit" });
  await new Promise((resolve) => { child.once("error", resolve); child.once("close", resolve); });
}

const secured = async (path, mode) => { if (process.platform !== "win32") await chmod(path, mode); };

async function accountsDirectory(env) {
  const { accounts } = machinePaths(env);
  await mkdir(accounts, { recursive: true, mode: 0o700 });
  await secured(accounts, 0o700);
  return accounts;
}

/** Escribe un fichero de cuenta sólo legible por su dueño. */
async function writeAccountFile(path, values, notes = []) {
  await writeFile(path, [...notes, ...Object.entries(values).map(([key, value]) => `${key}=${value}`), ""].join("\n"), { encoding: "utf8", mode: 0o600 });
  await secured(path, 0o600);
}

/** Lo que el fichero de la cuenta llevaba además de sus credenciales: conectarla otra vez lo conserva. */
async function otherValues(provider, name, env) {
  const { tokens, folder } = ACCOUNT_CREDENTIALS[provider];
  return Object.fromEntries(Object.entries((await accountFile(provider, name, env)).values).filter(([key]) => ![...tokens, folder].includes(key)));
}

/** Anota la cuenta que funciona y levanta la pausa que tuviera por no poder entrar. */
async function recordConnected(key, entry, { env, lift }) {
  const registry = await changeRegistry(env, (current) => {
    const { token_created_at: _, ...rest } = current.accounts?.[key] ?? {};
    return { ...current, accounts: { ...(current.accounts ?? {}), [key]: { ...rest, ...entry } } };
  });
  const { provider, name } = parseAccount(key);
  // Un proyecto movido o borrado no impide conectar la cuenta.
  if (lift) for (const root of new Set(accountProjects(registry).map((project) => project.root))) await recordProviderEnding(root, { provider, account: name, status: "COMPLETED" }, { env }).catch(() => null);
}

const today = (now) => new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);

/** Conecta una cuenta de Claude con su token de un año. */
async function connectToken({ name, identity, env, ui, now, interactive, editor }) {
  const agent = EXTERNAL_AGENTS.claude;
  const key = `claude:${name}`;
  const path = accountEnvironmentPath(key, env);
  await accountsDirectory(env);
  // El nuevo espera aparte: el anterior sólo se sustituye cuando se sabe que éste funciona, y uno a medias no es una cuenta.
  const pending = `${path}.nuevo`;
  const others = await otherValues("claude", name, env);
  const renewing = Boolean((await accountFile("claude", name, env)).credential);
  const waiting = (await exists(pending)) && Boolean(pastedToken(await readFile(pending, "utf8")).token);
  let keep = false;
  try {
    if (waiting) ui.say([t`Queda por comprobar el token que guardaste la vez anterior para ${name}.`]);
    else {
      ui.say([{ title: t`${either(renewing, "Renovar", "Conectar")} la cuenta ${name} de Claude` },
        { list: [t`Abre tu navegador y comprueba que ha entrado en claude.ai con ${identity ?? t`la cuenta ${name}`}. Si está en otra, cambia ahora: un token no dice de quién es.`,
          t("Claude te dará un token que dura un año. Cópialo entero."),
          t("Nilo te abrirá un fichero para que lo pegues y lo guardes.")] },
        { text: t("Con este token no funcionan Remote Control ni los conectores de claude.ai; si los necesitas, usa --folder."), color: "dim" }]);
      await ui.ask(t("Pulsa Enter para empezar, o Ctrl+C para dejarlo. "));
      const code = await interactive(agent.command, ["setup-token"], { env: environmentWith("claude", DEFAULT_ACCOUNT, {}, { ...env, [ACCOUNT_MARKS.claude]: name }) });
      if (code !== 0) throw failure("ACCOUNT-CANCELLED", t("Claude no terminó de crear el token; no se ha cambiado nada"));
      await writeAccountFile(pending, { ...others, [TOKEN_KEY]: "" }, PASTE_NOTE);
    }
    for (let open = !waiting; ; open = true) {
      if (open) {
        ui.say([{ text: t`Pega el token en este fichero y guárdalo: ${pending}` }]);
        await editor(pending, env);
        await ui.ask(t("Cuando lo hayas guardado, pulsa Enter. "));
      }
      const { token, problem } = pastedToken(await readFile(pending, "utf8"));
      if (problem) { ui.say([{ status: "fail", text: t`No sirve: ${problem}.` }]); await ui.ask(t("Pulsa Enter para abrir el fichero otra vez, o Ctrl+C para dejarlo. ")); continue; }
      ui.say([t("Comprobando que funciona…")]);
      const probe = await probeToken({ ...others, [TOKEN_KEY]: token }, name, env);
      if (probe.state === "rejected") { ui.say([{ status: "fail", text: t("Anthropic no acepta ese token. Comprueba que lo copiaste entero.") }]); await ui.ask(t("Pulsa Enter para abrir el fichero otra vez, o Ctrl+C para dejarlo. ")); continue; }
      if (probe.state === "unknown" && renewing) {
        keep = true;
        throw failure("ACCOUNT-UNCHECKED", t`no se pudo comprobar el token nuevo (sin conexión, o Anthropic no responde): ${name} sigue con el anterior. Repite nilo account:connect ${name} y sólo se comprobará`);
      }
      await writeAccountFile(pending, { ...others, [TOKEN_KEY]: token });
      await rename(pending, path);
      const created = today(now);
      await recordConnected(key, { token_created_at: created, ...(probe.state === "works" ? { checked_at: now.toISOString() } : {}) }, { env, lift: probe.state === "works" && !probe.exhausted });
      return { account: key, status: renewing ? "renewed" : "connected", credential: "token", checked: probe.state === "works", expires_at: tokenExpiry(await readRegistry(env), key, now).expires_at,
        ...(probe.state === "unknown" ? { warnings: [t("sin comprobar: no hubo conexión o Anthropic no respondió. El primer trabajo con la cuenta lo dirá")] } : probe.exhausted ? { note: t("Funciona, pero ahora mismo no le queda cupo.") } : {}) };
    }
  } finally {
    if (!keep) await rm(pending, { force: true });
  }
}

/** Quién es la sesión de una carpeta de Claude, sin nada secreto: su organización y su correo. */
export async function claudeIdentity(env) {
  const result = await runCli("claude", ["auth", "status"], { env, timeoutMs: 20_000 });
  try { const { orgId = null, email = null } = JSON.parse(result.stdout); return { organization: orgId, email }; } catch { return { organization: null, email: null }; }
}

/** Conecta una cuenta con su propia carpeta e inicio de sesión: en Codex, la única vía. */
async function connectFolder({ provider, name, env, ui, now, interactive }) {
  const agent = EXTERNAL_AGENTS[provider];
  const key = `${provider}:${name}`;
  const { folder: variable } = ACCOUNT_CREDENTIALS[provider];
  const { values, path } = await accountFile(provider, name, env);
  const folder = values[variable] ?? join(await accountsDirectory(env), `${provider}@${name}`);
  const created = !(await exists(folder));
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const own = { ...await otherValues(provider, name, env), [variable]: folder };
  const session = environmentWith(provider, name, own, env);
  try {
    ui.say([{ title: t`Conectar la cuenta ${name} de ${agent.name} con su propia carpeta` },
      { list: [t`Comprueba que tu navegador ha entrado con la cuenta ${name}; si está en otra, cambia ahora.`, t`Inicia sesión cuando se abra. Sus ajustes y conversaciones irán en ${folder}, aparte de los que ya tienes.`] }]);
    await ui.ask(t("Pulsa Enter para empezar, o Ctrl+C para dejarlo. "));
    const code = await interactive(agent.command, agent.auth.login.split(" ").slice(1), { env: session });
    if (code !== 0 || (await observeSession(provider, { env: session })) !== true) throw failure("ACCOUNT-CANCELLED", t`${agent.name} no terminó de iniciar la sesión; la cuenta ${name} ${either(path && values[variable], "queda como estaba", "no se ha conectado")}`);
  } catch (error) {
    // Sólo se quita la carpeta que se acaba de crear para esto.
    if (created) await rm(folder, { recursive: true, force: true, maxRetries: 5 });
    throw error;
  }
  const same = [];
  if (provider === "claude") {
    const { organization } = await claudeIdentity(session);
    for (const other of [...(await namedAccounts(env)).filter((account) => account.provider === provider && account.credential === "folder" && account.name !== name).map((account) => account.name), DEFAULT_ACCOUNT]) {
      const { env: theirs } = await accountEnvironment(provider, other, environmentWith(provider, DEFAULT_ACCOUNT, {}, { ...env, [ACCOUNT_MARKS[provider]]: name }));
      if (organization && (await claudeIdentity(theirs)).organization === organization) same.push(`${provider}:${other}`);
    }
  }
  await writeAccountFile(path, own);
  await recordConnected(key, { checked_at: now.toISOString() }, { env, lift: true });
  return { account: key, status: "connected", credential: "folder", checked: true, folder,
    ...(same.length ? { warnings: [t`${key} ha entrado en la misma organización que ${same.join(", ")}: si no es lo que querías, cambia de cuenta en el navegador y repite`] } : {}),
    note: provider === "codex" ? t("Codex confía en los proyectos por carpeta: la primera vez que lo abras con esta cuenta, confía en el proyecto y aprueba los hooks de Nilo en /hooks.")
      : t("Claude Code empieza en esta carpeta sin tus ajustes ni tus conversaciones anteriores.") };
}

/**
 * `nilo account:connect NOMBRE [--provider claude|codex] [--folder]`: conecta una
 * cuenta o renueva la que ya está. Sin nombre, la guía (`#autonomy/account-guide`).
 * `identity` es quién tiene que estar en el navegador, si se sabe. Necesita al propietario delante de una
 * terminal, salvo `--token-created`, que sólo anota la fecha de un token que ya
 * está en su fichero.
 */
export async function connectAccount({ name, provider = "claude", folder = false, tokenCreated, identity = null, env = process.env, now = new Date(), ui = null, interactive = openInteractive, editor = openEditor } = {}) {
  assertOwner(env, t("conectar una cuenta"));
  if (!name) throw failure("ACCOUNT-NAME-REQUIRED", t("ponle a la cuenta un nombre corto, el que quieras: nilo account:connect NOMBRE"));
  const given = String(name).includes(":") ? parseAccount(name) : parseAccount(`${provider}:${name}`);
  if (given.name === DEFAULT_ACCOUNT) throw failure("ACCOUNT-NAME-RESERVED", t`${DEFAULT_ACCOUNT} es la sesión que tu CLI ya tiene iniciada: ponle otro nombre a ésta`);
  if (tokenCreated !== undefined) {
    if ((await accountFile(given.provider, given.name, env)).credential !== "token") throw failure("ACCOUNT-UNKNOWN", t`${given.key} no tiene un token guardado al que ponerle fecha: conéctala con nilo account:connect ${given.name}`);
    const date = assertTokenDate(tokenCreated);
    await recordConnected(given.key, { token_created_at: date }, { env, lift: false });
    return { account: given.key, status: "dated", credential: "token", expires_at: tokenExpiry(await readRegistry(env), given.key, now).expires_at };
  }
  const agent = EXTERNAL_AGENTS[given.provider];
  try { await resolveExecutable(agent.command, env); } catch { throw failure("ACCOUNT-CLI-MISSING", t`${agent.name} no está instalado, o esta terminal no encuentra ${agent.command}`); }
  if (!ui) {
    throw failure("ACCOUNT-TERMINAL", t("conectar una cuenta abre el navegador y necesita que lo hagas tú en una terminal, no un agente: ",
      p`nilo account:connect ${given.name}${given.provider === "claude" ? "" : ` --provider ${given.provider}`}${either(folder, " --folder", "")}`));
  }
  const overriding = given.provider === "claude" ? await overridingCredentials(null, env) : [];
  if (overriding.length) ui.say(overriding.map((text) => ({ status: "warn", text })));
  const connected = folder || given.provider !== "claude" ? await connectFolder({ provider: given.provider, name: given.name, env, ui, now, interactive })
    : await connectToken({ name: given.name, identity, env, ui, now, interactive, editor });
  const principal = principalOf(await readRegistry(env), given.provider) === given.name;
  return { ...connected, principal, ...(principal ? {} : { next: `nilo account:use ${given.name}${given.provider === "claude" ? "" : ` --provider ${given.provider}`}` }) };
}

/** Anota que `key` es la misma cuenta que la sesión de su CLI, y ninguna otra de ese proveedor (CU6, 1.7.4). */
export async function linkCliSession(key, env = process.env) {
  assertOwner(env, t("decir de quién es la sesión iniciada"));
  const { provider } = parseAccount(key);
  await changeRegistry(env, (registry) => ({ ...registry, accounts: Object.fromEntries(Object.entries({ ...(registry.accounts ?? {}), [key]: registry.accounts?.[key] ?? {} })
    .map(([other, { cli_session: linked, ...entry }]) => [other, other === key || (linked && parseAccount(other).provider !== provider) ? { ...entry, cli_session: true } : entry])) }));
}

/** Las cuentas con las que se puede trabajar ahora en esta máquina: las conectadas y la sesión de cada CLI que esté iniciada. */
export async function workingAccounts(env = process.env) {
  const sessions = await Promise.all(PROVIDER_IDS.map(async (provider) => {
    const { env: session } = await accountEnvironment(provider, DEFAULT_ACCOUNT, env);
    return (await observeSession(provider, { env: session }).catch(() => null)) === true ? `${provider}:${DEFAULT_ACCOUNT}` : null;
  }));
  return [...(await namedAccounts(env)).map((account) => account.key), ...sessions.filter(Boolean)];
}

/**
 * `nilo account:share NOMBRE… | --all | --off`: las cuentas entre las que Nilo
 * reparte los agentes (CU2, 1.7.4). Son de la máquina, no del proyecto, que se
 * comparte. `codex` o `claude` es la principal de ese proveedor. Sin nada, dice cómo está. Los roles que el proyecto dejó fijados no
 * se mueven: los nombra, con la orden que los suelta. Con `dryRun`, lo que quedaría y sus avisos, sin guardarlo.
 */
export async function shareAccounts({ names = [], all = false, off = false, project = null, dryRun = false, env = process.env } = {}) {
  if ([names.length > 0, all, off].filter(Boolean).length > 1) throw failure("ACCOUNT-SHARE-OPTIONS", t("di los nombres de las cuentas, --all o --off, sólo uno de los tres"));
  const changes = names.length > 0 || all || off;
  if (changes) assertOwner(env, t("repartir los agentes entre tus cuentas"));
  let registry = await readRegistry(env);
  if (changes) {
    const chosen = off ? [] : all ? await workingAccounts(env) : (await Promise.all(names.map((name) => (PROVIDER_IDS.includes(name) ? { key: `${name}:${principalOf(registry, name)}` } : findAccount(name, { env }))))).map((account) => account.key);
    if (!off && !chosen.length) throw failure("ACCOUNT-SHARE-EMPTY", t("no hay ninguna cuenta con la que trabajar en esta máquina: conecta una con nilo account:connect"));
    const accounts = [...new Set(chosen.map((key) => canonicalAccount(registry, key)))];
    const change = ({ share: _, ...current }) => (accounts.length ? { ...current, share: { accounts } } : current);
    registry = dryRun ? change(registry ?? { projects: [] }) : await changeRegistry(env, change);
  }
  const accounts = sharedAccounts(registry);
  const root = accounts.length ? await containingProject(project ?? ".").catch(() => null) : null;
  const fixed = root ? await fixedExecutors(root) : [];
  const several = (provider) => accounts.filter((key) => parseAccount(key).provider === provider).length > 1;
  // La sesión de la CLI y una cuenta conectada pueden ser la misma, y un token no dice de quién es: lo sabe el propietario.
  const doubtful = accounts.find((key) => parseAccount(key).name === DEFAULT_ACCOUNT && several(parseAccount(key).provider));
  const warnings = [...(several("claude") ? [t`Si una de tus cuentas de Claude se agota, Nilo sigue en las demás. ${CLAUDE_LIMITS_NOTICE} Se quita con nilo account:share --off`] : []),
    ...(several("codex") ? [t("Si una de tus cuentas de Codex se agota, Nilo no sigue en otra de Codex, porque las condiciones de OpenAI prohíben eludir sus límites: espera, o sigue en Claude si está en el reparto")] : []),
    ...(doubtful ? [t`${doubtful} es la sesión que tu CLI tiene iniciada. Si es la misma cuenta que otra de la lista, repite la orden nombrando sólo las demás: contaría dos veces`] : [])];
  return { status: accounts.length ? "shared" : "off", accounts, ...(changes ? { changed: !dryRun } : {}), ...(root ? { project: root } : {}), ...(fixed.length ? { fixed } : {}), ...(changes && warnings.length ? { warnings } : {}) };
}

/** `nilo account:remove NOMBRE [--dry-run]`: olvida una cuenta que nadie usa. Su carpeta, con sus conversaciones, no se borra. */
export async function removeAccount({ name, provider = null, dryRun = false, env = process.env } = {}) {
  assertOwner(env, t("quitar una cuenta"));
  const target = await findAccount(name, { provider, env });
  if (target.name === DEFAULT_ACCOUNT) throw failure("ACCOUNT-NAME-RESERVED", t`${target.key} es la sesión de la propia CLI: se cierra en ella`);
  const registry = await readRegistry(env);
  const users = accountProjects(registry).filter((entry) => entry.account === target.key).map((entry) => entry.root);
  if (principalAccount(registry, target.provider) === target.name || users.length) {
    throw failure("ACCOUNT-IN-USE", t`${target.key} ${users.length ? t`la usan ${users.join(", ")}` : t("es la principal")}: cambia antes a otra cuenta, y entonces quítala`);
  }
  const { path, values } = await accountFile(target.provider, target.name, env);
  const folder = values[ACCOUNT_CREDENTIALS[target.provider].folder] ?? null;
  if (!dryRun) {
    await rm(path, { force: true });
    if (registry?.accounts?.[target.key] || registry?.share) await changeRegistry(env, ({ share, ...current }) => {
      const left = (share?.accounts ?? []).filter((key) => key !== target.key);
      return { ...current, accounts: Object.fromEntries(Object.entries(current.accounts ?? {}).filter(([key]) => key !== target.key)), ...(left.length ? { share: { accounts: left } } : {}) };
    });
  }
  return { account: target.key, removed: !dryRun, file: path, ...(folder ? { folder, note: t("Su carpeta se queda: tiene su inicio de sesión y sus conversaciones. Bórrala tú si ya no la quieres.") }
    : { note: t`Nilo olvida el token, pero no lo anula: sigue valiendo hasta que cumpla sus ${TOKEN_LIFETIME_DAYS} días o lo revoques en tu cuenta de Claude.` }) };
}
