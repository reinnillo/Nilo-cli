import { spawn } from "node:child_process";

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

/**
 * Ejecutor de un CLI: `run` espera su salida y `detached` lo deja corriendo
 * más allá del proceso que lo lanza. Un `.js`/`.mjs` se ejecuta con node, que
 * es como las pruebas sustituyen al CLI real.
 */
export function processRunner(bin, env = process.env) {
  const [command, prefix] = /\.m?js$/i.test(bin) ? [process.execPath, [bin]] : [bin, []];
  const run = (args, { cwd, timeoutMs = 30_000 } = {}) => new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    const child = spawn(command, [...prefix, ...args], { cwd, shell: false, windowsHide: true, env });
    const timer = setTimeout(() => { child.kill(); resolve({ code: null, stdout, stderr: `${stderr}\nsin respuesta en ${timeoutMs} ms` }); }, timeoutMs);
    timer.unref();
    child.stdout?.on("data", (chunk) => { stdout += chunk; });
    child.stderr?.on("data", (chunk) => { stderr += chunk; });
    child.on("error", (error) => { clearTimeout(timer); resolve({ code: null, stdout, stderr: error.message }); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
  // Para detener la propia sesión: el proceso tiene que sobrevivir al hook que lo lanza.
  const detached = (args, { cwd } = {}) => {
    const child = spawn(command, [...prefix, ...args], { cwd, shell: false, windowsHide: true, env, detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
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
    /** Abre una sesión en segundo plano: `{ ok, short }`, o `{ ok: false, missing, detail }`. */
    async launch({ cwd, name, mode, model = null, prompt }) {
      const launched = await runner.run(["--bg", "--permission-mode", mode, "-n", name, ...(model ? ["--model", model] : []), prompt],
        { cwd, timeoutMs: 60_000 });
      const short = stripAnsi(launched.stdout).match(/backgrounded\s*·\s*([0-9a-f]{8})/i)?.[1];
      if (launched.code === 0 && short) return { ok: true, short };
      return { ok: false, missing: launched.code === null && /ENOENT/i.test(launched.stderr), detail: failureDetail(launched) };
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

const HOSTS = Object.freeze({ claude: (deps) => claudeHost(deps.cli ?? claudeCli()) });

/** El adaptador de un proveedor; sin proveedor, Claude Code. `deps.cli` sustituye el CLI de Claude. */
export function hostCli(host = "claude", deps = {}) {
  const make = HOSTS[host ?? "claude"];
  if (!make) throw new Error(`RELAY-HOST-UNKNOWN: Nilo no sabe abrir sesiones de ${host}`);
  return make(deps);
}
