import { spawn, spawnSync } from "node:child_process";
import { existsSync, openSync, closeSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { delimiter, extname, join } from "node:path";
import { harnessPaths } from "#core/paths";
import { sessionName } from "#agents/relay-state";

/**
 * Adaptador del CLI del proveedor para abrir, encontrar, detener y nombrar
 * sesiones (R3, 12.0.0).
 *
 * El relevo (`#agents/relay`) y el despertar (`#agents/wake`) deciden cuándo
 * abrir una sesión nueva; cómo se abre, cómo se sabe si sigue viva, cómo se
 * detiene y qué comando la retoma es del proveedor, y vive sólo aquí. Una
 * entrada de la cadena guarda su `host`; sin él es `claude`, que es lo único
 * que escribían las versiones anteriores.
 */

export const stripAnsi = (text) => String(text ?? "").replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");

/** El final legible de una salida que falló, o su código. */
const failureDetail = (result) => stripAnsi(result.stderr || result.stdout).trim().split("\n").slice(-2).join(" ") || `código ${result.code}`;

/** Un argumento entre comillas para `cmd.exe /s /c`. */
const cmdQuote = (value) => `"${String(value).replace(/"/g, "\"\"")}"`;

/**
 * Cómo se lanza un CLI con sus argumentos. Un `.js`/`.mjs` se ejecuta con node,
 * que es como las pruebas sustituyen al CLI real. En Windows, un nombre sin
 * ruta se busca en el PATH: un `.exe` se lanza tal cual, y un shim de npm
 * (`codex.cmd`) sólo arranca a través de `cmd.exe`, con cada argumento entre
 * comillas.
 */
export function invocation(bin, args, env = process.env) {
  if (/\.m?js$/i.test(bin)) return { command: process.execPath, args: [bin, ...args], verbatim: false };
  if (process.platform !== "win32" || extname(bin)) {
    return /\.(?:cmd|bat)$/i.test(bin) ? shim(bin, args, env) : { command: bin, args, verbatim: false };
  }
  const extensions = String(env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  for (const directory of String(env.PATH ?? env.Path ?? "").split(delimiter).filter(Boolean)) {
    for (const extension of extensions) {
      const candidate = join(directory, `${bin}${extension.toLowerCase()}`);
      if (!existsSync(candidate)) continue;
      return /\.(?:cmd|bat)$/i.test(extension) ? shim(candidate, args, env) : { command: candidate, args, verbatim: false };
    }
  }
  return { command: bin, args, verbatim: false };
}

function shim(path, args, env) {
  return { command: env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", `"${[path, ...args].map(cmdQuote).join(" ")}"`], verbatim: true };
}

/**
 * Ejecutor de un CLI: `run` espera su salida y `detached` lo deja corriendo
 * más allá del proceso que lo lanza.
 */
export function processRunner(bin, env = process.env) {
  const run = (args, { cwd, timeoutMs = 30_000 } = {}) => new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    const call = invocation(bin, args, env);
    const child = spawn(call.command, call.args, { cwd, shell: false, windowsHide: true, env, windowsVerbatimArguments: call.verbatim });
    const timer = setTimeout(() => { child.kill(); resolve({ code: null, stdout, stderr: `${stderr}\nsin respuesta en ${timeoutMs} ms` }); }, timeoutMs);
    timer.unref();
    child.stdout?.on("data", (chunk) => { stdout += chunk; });
    child.stderr?.on("data", (chunk) => { stderr += chunk; });
    child.on("error", (error) => { clearTimeout(timer); resolve({ code: null, stdout, stderr: error.message }); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
  // Para detener la propia sesión: el proceso tiene que sobrevivir al hook que lo lanza.
  const detached = (args, { cwd, stdio = "ignore" } = {}) => {
    const call = invocation(bin, args, env);
    const child = spawn(call.command, call.args, { cwd, shell: false, windowsHide: true, env, detached: true, stdio, windowsVerbatimArguments: call.verbatim });
    child.on("error", () => {});
    child.unref();
    return child;
  };
  return { run, detached };
}

/**
 * El CLI de Claude Code. `NILO_CLAUDE_BIN` lo sustituye (un ejecutable o un
 * script de node); las pruebas nunca abren sesiones reales.
 */
export function claudeCli(env = process.env) {
  return processRunner(env.NILO_CLAUDE_BIN || "claude", env);
}

/**
 * El modo de permisos de la sesión nueva es el de la que la abre, nunca uno más
 * alto. `default` es el modo interactivo con aprobación manual; un modo que no
 * está aquí no se puede reproducir y no se abre ninguna sesión.
 */
const CLAUDE_MODES = Object.freeze({ default: "manual", manual: "manual", acceptEdits: "acceptEdits",
  auto: "auto", bypassPermissions: "bypassPermissions", dontAsk: "dontAsk", plan: "plan" });

/** Las sesiones vivas según Claude Code, o `null` si no se pudo saber. */
async function claudeSessions(runner, cwd) {
  const listed = await runner.run(["agents", "--json"], { cwd });
  if (listed.code !== 0) return null;
  try {
    const sessions = JSON.parse(stripAnsi(listed.stdout));
    return Array.isArray(sessions) ? sessions : null;
  } catch { return null; }
}

function claudeHost(runner) {
  return {
    host: "claude",
    launcher: "claude --bg",
    gone: "Claude Code ya no lista la sesión",
    modeFor: (permissionMode) => CLAUDE_MODES[permissionMode] ?? null,
    /** El modelo de la sesión nueva: el de la medida, con `[1m]` si la ventana es de 1M. */
    modelFor(measured) {
      const model = measured?.model;
      if (!model) return null;
      return measured.window >= 1_000_000 && !/\[1m\]$/i.test(model) ? `${model}[1m]` : model;
    },
    /**
     * Abre una sesión en segundo plano con el nombre de `session` (N1, 12.2.0):
     * `{ ok, short, name }`, o `{ ok: false, missing, detail, name }`.
     */
    async launch({ cwd, session, mode, model = null, prompt }) {
      const name = sessionName(session);
      const launched = await runner.run(["--bg", "--permission-mode", mode, "-n", name, ...(model ? ["--model", model] : []), prompt],
        { cwd, timeoutMs: 60_000 });
      const short = stripAnsi(launched.stdout).match(/backgrounded\s*·\s*([0-9a-f]{8})/i)?.[1];
      if (launched.code === 0 && short) return { ok: true, short, name };
      return { ok: false, missing: launched.code === null && /ENOENT/i.test(launched.stderr), detail: failureDetail(launched), name };
    },
    /**
     * Una sola consulta al proveedor y, con ella, si cada entrada sigue viva.
     * Si no se puede saber, cuenta como viva: nunca dos sesiones en el mismo sitio.
     */
    async probe(cwd) {
      const sessions = await claudeSessions(runner, cwd);
      return (entry) => {
        if (!sessions) return { known: false, alive: true, session: null };
        const session = sessions.find((candidate) => String(candidate.sessionId ?? "").startsWith(entry.short_id)) ?? null;
        return { known: true, alive: Boolean(session), session };
      };
    },
    async stop(cwd, entry) {
      const stopped = await runner.run(["stop", entry.short_id], { cwd });
      return { ok: stopped.code === 0, detail: stopped.code === 0 ? null : failureDetail(stopped), command: `claude stop ${entry.short_id}` };
    },
    /** Detiene la sesión que ejecuta el hook: el proceso tiene que sobrevivirle. */
    stopDetached(cwd, entry) { runner.detached(["stop", entry.short_id], { cwd }); },
    resumeHint: (entry) => `claude attach ${entry.short_id}`,
    /** Cómo empieza el propietario una conversación nueva, que es como retoma el trabajo aquí. */
    freshChat: "/clear",
  };
}

/**
 * El modo de permisos de Codex para la sesión nueva (X3, 12.0.0). `codex exec`
 * no tiene aprobaciones: lo que la relevada aprobaba a mano o editaba sin
 * preguntar queda en el sandbox de escritura del proyecto, nunca más alto; el
 * modo plan, en sólo lectura; y sólo una sesión sin sandbox releva sin sandbox.
 */
const CODEX_MODES = Object.freeze({ default: "workspace-write", acceptEdits: "workspace-write", dontAsk: "workspace-write",
  plan: "read-only", bypassPermissions: "bypass" });
const CODEX_MODE_ARGS = Object.freeze({ "workspace-write": ["-s", "workspace-write"], "read-only": ["-s", "read-only"],
  bypass: ["--dangerously-bypass-approvals-and-sandbox"] });

/** Cuánto se espera a que `codex exec` diga el id de su sesión. */
const CODEX_START_MS = 30_000;

const processAlive = (pid) => {
  if (!Number.isInteger(pid)) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === "EPERM"; }
};

/** Termina el proceso de una sesión de Codex y lo que lanzó. */
function killTree(pid, { detached = false } = {}) {
  if (process.platform === "win32") {
    const args = ["/PID", String(pid), "/T", "/F"];
    if (detached) { spawn("taskkill", args, { detached: true, stdio: "ignore", windowsHide: true }).on("error", () => {}).unref(); return { ok: true }; }
    const killed = spawnSync("taskkill", args, { windowsHide: true, encoding: "utf8" });
    return { ok: killed.status === 0 || !processAlive(pid), detail: (killed.stderr || killed.stdout || "").trim() || null };
  }
  try { process.kill(-pid, "SIGTERM"); } catch { try { process.kill(pid, "SIGTERM"); } catch (error) { return { ok: !processAlive(pid), detail: error.message }; } }
  return { ok: true, detail: null };
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

function codexHost(env) {
  const bin = env.NILO_CODEX_BIN || "codex";
  const runner = processRunner(bin, env);
  return {
    host: "codex",
    launcher: "codex exec",
    gone: "el proceso de la sesión de Codex ya terminó",
    modeFor: (permissionMode) => CODEX_MODES[permissionMode] ?? null,
    modelFor: (measured) => measured?.model ?? null,
    /**
     * Abre `codex exec --json` desacoplado, con su salida en el runtime del
     * proyecto con el nombre de `session` (N1, 12.2.0), y lee el id de la sesión de
     * su evento `thread.started`.
     */
    async launch({ cwd, session, mode, model = null, prompt }) {
      const name = sessionName(session);
      const directory = join(harnessPaths(cwd).runtime, "relay");
      const output = join(directory, `codex-${name}.jsonl`);
      const log = join(directory, `codex-${name}.log`);
      await mkdir(directory, { recursive: true });
      const out = openSync(output, "w");
      const err = openSync(log, "w");
      let failure = null;
      let exited = null;
      let child;
      try {
        child = runner.detached(["exec", "--json", "-C", cwd, ...CODEX_MODE_ARGS[mode], ...(model ? ["-m", model] : []), prompt],
          { cwd, stdio: ["ignore", out, err] });
        child.on("error", (error) => { failure = error; });
        child.on("exit", (code) => { exited = code; });
      } finally { closeSync(out); closeSync(err); }
      for (let waited = 0; waited < CODEX_START_MS; waited += 200) {
        await sleep(200);
        if (failure) return { ok: false, missing: failure.code === "ENOENT", detail: failure.message, name };
        const started = (await readFile(output, "utf8").catch(() => "")).split("\n").map((line) => {
          try { return JSON.parse(line); } catch { return null; }
        }).find((event) => event?.type === "thread.started" && event.thread_id);
        if (started) return { ok: true, id: started.thread_id, short: String(started.thread_id).slice(0, 8), pid: child.pid, name };
        if (exited !== null) {
          const detail = (await readFile(log, "utf8").catch(() => "")).trim().split("\n").slice(-2).join(" ") || `código ${exited}`;
          return { ok: false, missing: false, detail, name };
        }
      }
      killTree(child.pid);
      return { ok: false, missing: false, detail: `no dijo el id de su sesión en ${CODEX_START_MS / 1000} s`, name };
    },
    /** Una sesión de `codex exec` está viva mientras viva su proceso. */
    async probe() {
      return (entry) => ({ known: true, alive: processAlive(entry.pid), session: null });
    },
    async stop(_cwd, entry) {
      const command = process.platform === "win32" ? `taskkill /PID ${entry.pid} /T /F` : `kill ${entry.pid}`;
      if (!processAlive(entry.pid)) return { ok: true, detail: null, command };
      const killed = killTree(entry.pid);
      return { ok: killed.ok, detail: killed.ok ? null : killed.detail ?? "sigue vivo", command };
    },
    stopDetached(_cwd, entry) { if (processAlive(entry.pid)) killTree(entry.pid, { detached: true }); },
    resumeHint: (entry) => `codex resume ${entry.session_id ?? entry.short_id}`,
    freshChat: "/new",
  };
}

const HOSTS = Object.freeze({
  claude: (deps) => claudeHost(deps.cli ?? claudeCli()),
  codex: (deps) => codexHost(deps.env ?? process.env),
});

/**
 * El adaptador de un proveedor; sin proveedor, Claude Code. `deps.cli` sustituye
 * el CLI de Claude, y `NILO_CODEX_BIN` (en `deps.env` o el entorno) el de Codex.
 */

export function hostCli(host = "claude", deps = {}) {
  const make = HOSTS[host ?? "claude"];
  if (!make) throw new Error(`RELAY-HOST-UNKNOWN: Nilo no sabe abrir sesiones de ${host}`);
  return make(deps);
}
