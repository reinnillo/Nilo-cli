import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, extname, join } from "node:path";
import { sessionName } from "#agents/relay-state";

/**
 * Adaptador del CLI del proveedor para abrir, encontrar y nombrar sesiones
 * (R3, 12.0.0).
 *
 * El despertar (`#agents/wake`) decide cuándo abrir una sesión en otro servicio
 * del ecosistema; cómo se abre y cómo se sabe si sigue viva es del proveedor, y
 * vive sólo aquí. Hasta 14.x lo usaba también el relevo, con Codex (`codex
 * exec`) además de Claude Code; sin relevo (C2, 15.0.0) queda Claude Code, que
 * es el único con el que se despierta.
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

/** Ejecutor de un CLI: `run` espera su salida. */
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
  return { run };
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
    /**
     * Abre una sesión en segundo plano con el nombre de `session` (N1, 12.2.0):
     * `{ ok, short, name }`, o `{ ok: false, missing, detail, name }`.
     */
    async launch({ cwd, session, mode, prompt }) {
      const name = sessionName(session);
      const launched = await runner.run(["--bg", "--permission-mode", mode, "-n", name, prompt],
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
  };
}

/** El adaptador de un proveedor: sólo Claude Code. `deps.cli` sustituye su CLI. */
export function hostCli(host = "claude", deps = {}) {
  if ((host ?? "claude") !== "claude") throw new Error(`HOST-UNKNOWN: Nilo no sabe abrir sesiones de ${host}`);
  return claudeHost(deps.cli ?? claudeCli());
}
