import { spawn } from "node:child_process";
import { join, relative, sep } from "node:path";
import { readJson } from "#core/json";
import { exists, resolveProject } from "#core/paths";
import { agentPaths } from "#agents/delegation-store";
import { externalConsentVerdict, readHumanGate } from "#work/human-gate";

/**
 * Los agentes de otro proveedor que el orchestrator puede encargar (E1, 21.2.0).
 *
 * Un subagente es siempre del proveedor de la sesión: lo crea el host con su
 * herramienta (`LAUNCH_SURFACES`). Un agente externo es otra cosa: la CLI de
 * otro proveedor instalada en la máquina, que Nilo arranca sin interacción para
 * una tarea concreta, con la cuenta del propietario en ese proveedor. Este
 * catálogo es la única fuente de cómo se invoca cada una:
 *
 * - `version`: los argumentos con los que se observa que está instalada.
 * - `access`: los argumentos fijos por acceso. `read` corre en la raíz sin
 *   escribir; `write` corre en el directorio de salida del run y sólo ahí debe
 *   dejar lo que produce. Nunca llevan texto del usuario: la tarea va por stdin
 *   (en Windows las CLIs de npm son shims `.cmd` que sólo arrancan con shell, y
 *   un texto libre en la línea de `cmd.exe` se interpretaría).
 * - `confinement`: si la CLI garantiza ese límite (`enforced`, su sandbox o su
 *   modo de permisos) o sólo se le instruye en la tarea (`instructed`).
 * - `lastMessage`: Codex escribe su último mensaje en un fichero (`-o`); las
 *   demás lo dan por stdout.
 * - `verified`: la versión de la CLI con cuya ayuda se contrastaron los
 *   argumentos, como `HOST_EVENTS`; `null` si no se pudo contrastar. Otra versión
 *   puede diferir.
 * - `strengths`: una línea para que el orchestrator elija a quién encargar qué.
 */
export const EXTERNAL_AGENTS = Object.freeze({
  claude: Object.freeze({ name: "Claude", command: "claude", version: Object.freeze(["--version"]), verified: "2.1.319",
    strengths: "modelos de Anthropic: razonamiento largo, código y revisión cuidadosa",
    access: Object.freeze({
      read: Object.freeze({ args: (paths) => ["-p", "--output-format", "text", "--permission-mode", "dontAsk"], confinement: "enforced" }),
      write: Object.freeze({ args: (paths) => ["-p", "--output-format", "text", "--permission-mode", "acceptEdits", "--add-dir", paths.root], confinement: "instructed" }),
    }), lastMessage: "stdout" }),
  codex: Object.freeze({ name: "Codex", command: "codex", version: Object.freeze(["--version"]), verified: "0.159.0",
    strengths: "modelos de OpenAI: generación y edición de imágenes, trabajo visual y una segunda opinión sobre código",
    access: Object.freeze({
      read: Object.freeze({ args: (paths) => ["exec", "--skip-git-repo-check", "--color", "never", "--sandbox", "read-only", "-o", paths.lastMessage, "-"], confinement: "enforced" }),
      write: Object.freeze({ args: (paths) => ["exec", "--skip-git-repo-check", "--color", "never", "--sandbox", "workspace-write", "-o", paths.lastMessage, "-"], confinement: "enforced" }),
    }), lastMessage: "file" }),
  gemini: Object.freeze({ name: "Gemini", command: "gemini", version: Object.freeze(["--version"]), verified: null,
    strengths: "modelos de Google: contexto muy largo, para leer muchos ficheros o documentos a la vez",
    access: Object.freeze({
      read: Object.freeze({ args: (paths) => ["--approval-mode", "default"], confinement: "instructed" }),
      write: Object.freeze({ args: (paths) => ["--approval-mode", "auto_edit", "--include-directories", paths.root], confinement: "instructed" }),
    }), lastMessage: "stdout" }),
});

export const EXTERNAL_PROVIDERS = Object.freeze(Object.keys(EXTERNAL_AGENTS));
export const EXTERNAL_ACCESS = Object.freeze(["read", "write"]);

export function externalAgent(provider) {
  const agent = Object.hasOwn(EXTERNAL_AGENTS, provider) ? EXTERNAL_AGENTS[provider] : null;
  if (!agent) throw new Error(`EXTERNAL-AGENT-UNKNOWN: ${provider} no es un agente externo de Nilo (${EXTERNAL_PROVIDERS.join(", ")})`);
  return agent;
}

/** Un argumento que Nilo genera: sin espacios ni nada que una shell interprete. */
const SAFE_ARGUMENT = /^[\w./:=-]+$/;

/** La ruta de `to` vista desde `from`, con `/`: relativa para no llevar a la línea de comandos la del proyecto. */
const relativePath = (from, to) => relative(from, to).split(sep).join("/") || ".";

/**
 * La invocación de un agente externo para un run: ejecutable, argumentos, cwd y
 * dónde queda su último mensaje. `runDirectory` es el del run; su `out/` es el
 * cwd de `write`. Las rutas que van en argumentos son relativas al cwd, así que
 * ni un proyecto con espacios en su ruta llega a la línea de comandos.
 */
export function externalInvocation(provider, access, { root, runDirectory }) {
  const agent = externalAgent(provider);
  if (!EXTERNAL_ACCESS.includes(access)) throw new Error(`EXTERNAL-ACCESS: el acceso es ${EXTERNAL_ACCESS.join(" o ")}`);
  const output = join(runDirectory, "out");
  const cwd = access === "write" ? output : root;
  const lastMessageFile = join(runDirectory, "last-message.md");
  const args = agent.access[access].args({ root: relativePath(cwd, root), lastMessage: relativePath(cwd, lastMessageFile) });
  const unsafe = args.find((value) => !SAFE_ARGUMENT.test(value));
  if (unsafe !== undefined) throw new Error(`EXTERNAL-ARGUMENT-UNSAFE: ${JSON.stringify(unsafe)} no puede ir en la línea de comandos de ${agent.command}`);
  return { command: agent.command, args, cwd, output, lastMessage: agent.lastMessage === "file" ? lastMessageFile : null,
    confinement: agent.access[access].confinement };
}

/**
 * Arranca una CLI: con shell sólo en Windows, donde las de npm son shims `.cmd`
 * que CreateProcess no ejecuta. Los argumentos son fijos y seguros
 * (`SAFE_ARGUMENT`); lo que escribe el usuario va por `input`. Al cumplirse el
 * plazo mata el árbol entero: con shell, el proceso hijo es `cmd.exe` y la CLI
 * su descendiente.
 */
export function runCli(command, args, { cwd, env = process.env, input = "", timeoutMs, onSpawn } = {}) {
  const windows = process.platform === "win32";
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, { cwd, env, shell: windows, windowsHide: true, detached: !windows });
    } catch (error) {
      resolve({ code: null, stdout: "", stderr: "", error: error.message, timedOut: false });
      return;
    }
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const finish = (result) => { if (!settled) { settled = true; clearTimeout(timer); resolve(result); } };
    const timer = timeoutMs ? setTimeout(() => { timedOut = true; killTree(child); }, timeoutMs) : null;
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.on("error", (error) => finish({ code: null, stdout, stderr, error: error.message, timedOut }));
    child.on("close", (code) => finish({ code, stdout, stderr, error: null, timedOut }));
    child.stdin.on("error", () => {});
    child.stdin.end(input);
    onSpawn?.(child);
  });
}

function killTree(child) {
  if (!child.pid) return;
  if (process.platform === "win32") {
    spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).on("error", () => child.kill());
    return;
  }
  try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
}

/**
 * ¿Está instalada la CLI de un proveedor? Se observa arrancándola con sus
 * argumentos de versión, no se supone por el proveedor de la sesión. Con shell,
 * un comando que no existe no falla al arrancar: lo dice su código de salida.
 */
export async function detectExternalAgent(provider, { env = process.env, timeoutMs = 20_000 } = {}) {
  const agent = externalAgent(provider);
  const result = await runCli(agent.command, agent.version, { env, timeoutMs });
  const version = firstLine(result.stdout) || firstLine(result.stderr);
  if (result.code === 0 && version) return { provider, installed: true, version };
  const reason = result.timedOut ? `${agent.command} ${agent.version.join(" ")} no respondió en ${timeoutMs / 1000} s`
    : result.error ? `${agent.command} no arrancó: ${result.error}`
      : `${agent.command} ${agent.version.join(" ")} salió con código ${result.code}${version ? `: ${version}` : ""}`;
  return { provider, installed: false, version: null, reason };
}

const firstLine = (text) => String(text ?? "").split(/\r?\n/).map((line) => line.trim()).find(Boolean)?.slice(0, 200) ?? "";

/** La sesión del orchestrator que pide, o un error con el motivo. */
export async function orchestratorSession(root, sessionId) {
  if (typeof sessionId !== "string" || !/^[A-Za-z0-9._-]+$/.test(sessionId)) throw new Error("EXTERNAL-SESSION-REQUIRED: --session-id de la sesión del orchestrator");
  const path = join(agentPaths(root).sessions, `${sessionId}.json`);
  if (!(await exists(path))) throw new Error(`EXTERNAL-SESSION-REQUIRED: no hay sesión ${sessionId}; usa la que abrió el hook de SessionStart`);
  const session = await readJson(path);
  if (session.default_role !== "orchestrator") throw new Error("EXTERNAL-SESSION-REQUIRED: sólo la sesión del orchestrator encarga agentes externos");
  return session;
}

/**
 * `nilo external:list`: cada agente externo con lo que se observa de él
 * (instalado y versión), sus fortalezas y el límite de cada acceso. Con la
 * sesión, cuál es su propio proveedor (sus agentes son subagentes, no externos);
 * con una initiative, el estado del permiso del propietario para cada uno.
 */
export async function listExternalAgents({ project = ".", sessionId, initiative, env = process.env } = {}) {
  const root = await resolveProject(project);
  const session = sessionId === undefined ? null : await orchestratorSession(root, sessionId);
  const gate = initiative === undefined ? null : await readHumanGate(root, initiative);
  const detected = await Promise.all(EXTERNAL_PROVIDERS.map((provider) => detectExternalAgent(provider, { env })));
  const agents = detected.map((observed) => {
    const agent = EXTERNAL_AGENTS[observed.provider];
    const own = session?.provider === observed.provider;
    return { ...observed, name: agent.name, strengths: agent.strengths, verified_with: agent.verified,
      confinement: Object.fromEntries(EXTERNAL_ACCESS.map((access) => [access, agent.access[access].confinement])),
      ...(session ? { own_provider: own } : {}),
      ...(gate ? { consent: consentState(gate, observed.provider) } : {}) };
  });
  return { agents, ...(session ? { session_provider: session.provider } : {}), ...(gate ? { initiative_id: initiative } : {}),
    run: "nilo external:run --session-id ID --initiative ID --provider PROVEEDOR (--task TEXTO | --task-file FICHERO) [--write]" };
}

/** El permiso de un proveedor en un gate: sin pedir, pendiente, concedido o denegado. */
function consentState(gate, provider) {
  const verdict = externalConsentVerdict(gate, provider);
  const question = verdict.question ?? verdict.pending[0] ?? null;
  return { state: verdict.state === "missing" ? "not_asked" : verdict.state, ...(question ? { question_id: question.id } : {}) };
}
