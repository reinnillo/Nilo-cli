import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { readJson } from "#core/json";
import { systemRun } from "#core/system";
import { insideWall } from "#core/wall";
import { cliInputPath, exists, harnessPaths, resolveProject } from "#core/paths";
import { agentPaths, sessionInitiative } from "#agents/delegation-store";
import { HEARTBEAT_MS, externalRunDirectory, externalRunPath, externalRunsDirectory, externalRunSummary, listExternalRuns, markStaleRuns, newExternalRunId, producedFiles, readExternalRun, undelivered, writeExternalRun } from "#agents/external-runs";
import { CHAT_WALL, awaitingFix, confinementRemedy, diagnoseConfinement, systemHost } from "#agents/external-confinement";
import { EXTERNAL_ENV, EXTERNAL_MARKER, ROLE_AGENT_ENV } from "#agents/roles";
import { observeHookTrust } from "#agents/hook-trust";
import { EXTERNAL_CAPABILITIES, capabilityAccess } from "#agents/external-capabilities";
import { classifyEnding, parseStructured } from "#agents/external-failures";
import { accountEnvironment } from "#autonomy/machine";
import { describePause, liftAuthPause, roleConfinement, providerAccount, providerEnvironment, providerPause, recordProviderEnding, recordProviderPresence } from "#agents/external-providers";
import { ensureExternalConsent, ensureUnconfinedConsent, externalConsentVerdict, readHumanGate, requireExternalConsent } from "#work/human-gate";
import { getWorkItem } from "#work/work-items";
import { codexRateLimits, exhaustedUntil, joinUsage, outputUsage } from "#runtime/usage-formats";
import { readCodexRollout } from "#agents/codex-rollout";
import { withLock } from "#core/lock";
import { admitDelegation } from "#agents/admission";
import { recordUsage } from "#runtime/usage-ledger";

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
 * - `confinement`: el límite que se declara para ese acceso: la CLI lo garantiza
 *   (`enforced`, su sandbox o su modo de permisos) o sólo se le instruye en la
 *   tarea (`instructed`).
 * - `confinementCheck`: en la CLI que confina con un sandbox propio, el comando
 *   que demuestra que ese sandbox arranca en esta máquina (#97, 21.2.1) y la
 *   versión con que se contrastó. Un `enforced` así no se da por hecho: es lo
 *   que observa `detectExternalAgent`. `helper` (#98, 21.4.0) dice qué usa por
 *   debajo en cada plataforma y cómo se prueba solo: con eso se diagnostica por
 *   qué no arranca (`diagnoseConfinement`).
 * - `lastMessage`: Codex escribe su último mensaje en un fichero (`-o`), Claude
 *   lo da en su resultado JSON (`structured`) y Gemini por stdout.
 * - `output` (K1, 21.3.0): la salida estructurada de la CLI y de dónde sale el
 *   id de su sesión: `assigned` lo fija Nilo (Claude, `--session-id`),
 *   `reported` lo dice la CLI (Codex, `thread_id`). null si no la da.
 * - `unconfined` (K5, 21.3.0): en la CLI que confina con su sandbox, el modo con
 *   que corre sin él cuando ese sandbox no arranca en la máquina; sólo se usa
 *   con la autorización del propietario (`ensureUnconfinedConsent`).
 * - `roleRuns.disable` (RD7, 1.6.0): las funciones de la CLI que el run de
 *   cada rol apaga al lanzarse, con la versión con que se contrastaron.
 * - `resume` (K4, 21.3.0): los argumentos que continúan la sesión de un run
 *   cortado, por acceso; null si la CLI no se contrastó reanudando.
 * - `auth` (K3, 21.3.0): cómo se ve que la sesión de la cuenta en esa CLI está
 *   iniciada (lo que levanta una pausa `AUTH`) y con qué comando la inicia el
 *   propietario. null si la CLI no lo dice sin interacción.
 * - `usage` (CU1, 1.7.4): cómo se le pregunta a la cuenta su cupo sin gastar, y desde
 *   qué versión; una anterior podría mandar la pregunta al modelo.
 * - `limits` (MC1, 1.7.3): dónde deja la CLI su cupo (`log`) y de qué zona son las
 *   horas de sus mensajes cuando no la escriben (`clock`). Sin él, sólo cuenta lo
 *   que el mensaje dice sin ambigüedad.
 * - `endings`: los patrones de texto con que se reconoce un final cuando la
 *   salida estructurada no da su clase (`classifyEnding`), con la versión con que
 *   se contrastaron; `null` mientras no haya una muestra real.
 * - `verified`: la versión de la CLI con cuya ayuda se contrastaron los
 *   argumentos, como `HOST_EVENTS`; `null` si no se pudo contrastar. Otra versión
 *   puede diferir.
 * - `capabilities` (W1, 21.3.0): lo que sabe hacer, del vocabulario cerrado de
 *   `EXTERNAL_CAPABILITIES`. Vale también cuando es el proveedor de la sesión:
 *   sus subagentes lo tienen. `strengths` es su lectura para el orchestrator.
 */
const agentEntry = ({ vendor, capabilities, ...entry }) => Object.freeze({ ...entry, vendor, capabilities: Object.freeze(capabilities),
  strengths: `modelos de ${vendor}: ${capabilities.map((capability) => EXTERNAL_CAPABILITIES[capability].label).join("; ")}` });

/**
 * Lo que el run de un rol apaga de Codex al lanzarse (RD7, 1.6.0): funciones que
 * Codex activa por defecto y que el developer y el explorer no usan, con la
 * versión con que se contrastaron. En 0.159.0 `plugins` trae al primer turno la
 * lista de skills de los plugins del usuario (17,7 KB: `codex debug
 * prompt-input` da 36 099 bytes con ella y 20 161 sin ella); navegador, uso del
 * ordenador, imágenes y apps son herramientas. Su método lo dan su encargo y
 * `nilo guide`. Medido con `codex exec` 0.159.0 el 2026-12-16: el primer turno
 * pasa de 24 312 a 13 860 tokens de entrada, y sin ellas el run sigue editando
 * ficheros y ejecutando comandos. Un rol que no está en `roles` arranca con todo.
 */
const CODEX_ROLE_DISABLE = Object.freeze({ verified: "0.159.0", roles: Object.freeze(["developer", "explorer"]),
  features: Object.freeze(["plugins", "apps", "browser_use", "computer_use", "image_generation"]) });
const codexDisabled = (role) => (CODEX_ROLE_DISABLE.roles.includes(role) ? CODEX_ROLE_DISABLE.features.flatMap((feature) => ["--disable", feature]) : []);

export const EXTERNAL_AGENTS = Object.freeze({
  claude: agentEntry({ name: "Claude", vendor: "Anthropic", command: "claude", version: Object.freeze(["--version"]), verified: "2.1.319",
    capabilities: ["long-reasoning", "code-review"],
    access: Object.freeze({
      read: Object.freeze({ args: (paths) => ["-p", "--output-format", "json", "--permission-mode", "dontAsk", "--session-id", paths.session], confinement: "enforced" }),
      write: Object.freeze({ args: (paths) => ["-p", "--output-format", "json", "--permission-mode", "acceptEdits", "--add-dir", paths.root, "--session-id", paths.session], confinement: "instructed" }),
    }), lastMessage: "structured",
    // Contrastado en 2.1.322: --resume <session_id> continúa la misma sesión y devuelve el mismo session_id.
    resume: Object.freeze({
      read: (paths) => ["-p", "--output-format", "json", "--permission-mode", "dontAsk", "--resume", paths.session],
      write: (paths) => ["-p", "--output-format", "json", "--permission-mode", "acceptEdits", "--add-dir", paths.root, "--resume", paths.session],
    }),
    // Contrastado en 2.1.322: un resultado JSON con session_id, is_error, subtype, api_error_status y result.
    output: Object.freeze({ format: "claude-json", session: "assigned", verified: "2.1.322" }),
    // El modelo de un run que lanza Nilo (P2, 22.5.0): `--model` por argumento; el esfuerzo, `effortLevel` en los settings del run.
    model: Object.freeze({ args: ({ model }) => ["--model", model], effort: "settings", verified: "2.1.319" }),
    // Ejecuta un rol (E1/E2, 22.5.0) con la protección de Nilo: `claude -p` corre los hooks del proyecto (gate de escritura,
    // guarda de Git, claim y credenciales; los de orquestación no actúan con NILO_EXTERNAL_RUN). Contrastado con 2.1.330.
    roleRuns: Object.freeze({ verified: "2.1.330", protection: Object.freeze(["write", "git", "claim", "credentials"]),
      args: ({ session, settings }) => ["-p", "--output-format", "json", "--permission-mode", "acceptEdits", "--session-id", session, "--settings", settings],
      resume: ({ session, settings }) => ["-p", "--output-format", "json", "--permission-mode", "acceptEdits", "--resume", session, "--settings", settings] }),
    // Contrastado en 2.1.355: contesta la CLI, con 0 turnos y 0 tokens, y no guarda la sesión.
    usage: Object.freeze({ args: Object.freeze(["-p", "/usage", "--output-format", "stream-json", "--verbose", "--strict-mcp-config", "--no-session-persistence"]), since: "2.1.355" }),
    // Contrastado en 2.1.322: `claude auth status` imprime un JSON con loggedIn.
    auth: Object.freeze({ args: Object.freeze(["auth", "status"]), loggedIn: "json-logged-in", login: "claude auth login", verified: "2.1.322" }),
    endings: Object.freeze({ verified: null, patterns: Object.freeze({
      // Los mensajes reales del cupo («You've hit your weekly limit · resets Dec 23, 3pm (UTC)»). Un exceso pasajero dice «rate limited» y no lo es (MC3, 1.7.3).
      EXHAUSTED: /usage limit reached|hit your (?:[\w-]+ )?limit|out of (?:extra )?usage/i,
      // La sesión que caducó sin poder renovarse llega sin estado HTTP: contrastado con 2.1.357.
      AUTH: /invalid api key|please run \/login|login expired|oauth (?:token|session) (?:has )?expired|not logged in|authentication_error/i,
      UNAVAILABLE: /overloaded|service unavailable|internal server error/i }) }) }),
  codex: agentEntry({ name: "Codex", vendor: "OpenAI", command: "codex", version: Object.freeze(["--version"]), verified: "0.159.0",
    capabilities: ["image-generation", "code-review"],
    access: Object.freeze({
      read: Object.freeze({ sandbox: "read-only", args: (paths) => ["exec", "--skip-git-repo-check", "--color", "never", "--json", "--sandbox", paths.sandbox, "-o", paths.lastMessage, "-"], confinement: "enforced" }),
      write: Object.freeze({ sandbox: "workspace-write", args: (paths) => ["exec", "--skip-git-repo-check", "--color", "never", "--json", "--sandbox", paths.sandbox, "-o", paths.lastMessage, "-"], confinement: "enforced" }),
    }), lastMessage: "file",
    // Contrastado en 0.159.0: `exec resume <thread_id> -` continúa el hilo; no admite --sandbox ni --color, el sandbox va por -c.
    resume: Object.freeze({
      read: (paths) => ["exec", "resume", "--skip-git-repo-check", "--json", "-c", `sandbox_mode=${paths.sandbox}`, "-o", paths.lastMessage, paths.session, "-"],
      write: (paths) => ["exec", "resume", "--skip-git-repo-check", "--json", "-c", `sandbox_mode=${paths.sandbox}`, "-o", paths.lastMessage, paths.session, "-"],
    }),
    // Sin aislamiento (K5, 21.3.0): sólo con la autorización del propietario para esa initiative. Contrastado en 0.159.0 (--sandbox).
    unconfined: Object.freeze({ sandbox: "danger-full-access", verified: "0.159.0" }),
    // Contrastado en 0.159.0: eventos JSONL (thread.started con thread_id, item.completed, turn.completed; error y turn.failed con su mensaje).
    output: Object.freeze({ format: "codex-jsonl", session: "reported", verified: "0.159.0" }),
    // El cupo (MC1, 1.7.3): su registro de sesión trae las ventanas con su hora exacta, y las horas de sus mensajes van sin
    // zona porque son las de la máquina. Contrastado el 2026-12-23 con sesiones agotadas en una máquina a UTC-5 y otra en UTC.
    limits: Object.freeze({ log: "codex-rollout", clock: "local", verified: "0.178.0" }),
    // El modelo de un run que lanza Nilo (P2, 22.5.0): `-m` y `-c model_reasoning_effort=…`, contrastados con `codex exec --help` de 0.159.0.
    model: Object.freeze({ args: ({ model, effort }) => ["-m", model, ...(effort ? ["-c", `model_reasoning_effort=${effort}`] : [])], effort: "args", verified: "0.159.0" }),
    // El run de un rol (K2/K3, 22.8.0): la protección es la de todos los proveedores. El gate de escritura y la guarda de
    // Git van en su PreToolUse (apply_patch y Bash, sólo deniega), y la identidad, el claim y las credenciales salen del
    // entorno del run en la CLI. Corre en la raíz sin --sandbox fijo: hereda el aislamiento del propietario y su límite son
    // esos hooks; `external.confinement: restricted` vuelve al sandbox de la CLI con red local (en Windows 0.159.0 acepta
    // la clave y el loopback responde; en Linux, donde el sandbox corta el loopback, sin contrastar aquí). Codex sólo corre hooks en
    // un proyecto de confianza con ellos aprobados, y eso lo observa `hookTrust` (K1): sin `trusted`, no ejecuta el rol.
    // Contrastado con `codex exec` 0.159.0 el 2026-11-26 en un proyecto de confianza: apply_patch dentro de la reserva
    // pasa, fuera la extiende, sobre lo que sólo cambia la CLI se deniega; git add y commit se deniegan, git status no;
    // `nilo` resuelve agente, claim y delegación del entorno; un servidor en loopback responde. `-m` va tras el `-`.
    roleRuns: Object.freeze({ verified: "0.159.0", hookTrust: true, protection: Object.freeze(["write", "git", "claim", "credentials"]),
      disable: CODEX_ROLE_DISABLE,
      args: ({ restricted, walled, role }) => ["exec", "--skip-git-repo-check", "--color", "never", "--json", ...(walled ? ["--sandbox", "danger-full-access"] : []),
        ...(restricted ? ["--sandbox", "workspace-write", "-c", "sandbox_workspace_write.network_access=true"] : []), ...codexDisabled(role), "-"],
      resume: ({ session, restricted, walled, role }) => ["exec", "resume", "--skip-git-repo-check", "--json", ...(walled ? ["-c", "sandbox_mode=danger-full-access"] : []),
        ...(restricted ? ["-c", "sandbox_mode=workspace-write", "-c", "sandbox_workspace_write.network_access=true"] : []), ...codexDisabled(role), session, "-"] }),
    // Contrastado en 0.159.0: `codex login status` sale 0 con «Logged in using ChatGPT».
    auth: Object.freeze({ args: Object.freeze(["login", "status"]), loggedIn: "exit-zero", login: "codex login", verified: "0.159.0" }),
    // Codex no da un código del error en sus eventos: sólo el mensaje. Sin una muestra real de cada final, verified es null.
    endings: Object.freeze({ verified: null, patterns: Object.freeze({
      EXHAUSTED: /usage limit|rate limit|429 Too Many Requests|quota/i,
      AUTH: /401 Unauthorized|not logged in|please (?:log ?in|run codex login)|token could not be refreshed|refresh token/i,
      UNAVAILABLE: /overloaded|503 Service Unavailable|502 Bad Gateway|stream disconnected/i }) }),
    // Contrastada en 0.159.0 (Windows) y en 0.164.0-alpha.11.1 (Linux, donde bubblewrap no arranca y sale 1).
    // En Linux aísla con el bubblewrap del sistema: lo vio el strace del reportero de #98 con 0.167.0-alpha.4.1. La prueba
    // directa del ayudante (crear su espacio de usuario y de red) no se pudo contrastar en este host: verified null.
    confinementCheck: Object.freeze({ args: Object.freeze(["sandbox", "--", "node", "--version"]), verified: "0.159.0",
      helper: Object.freeze({ linux: Object.freeze({ command: "bwrap", verified: "0.167.0-alpha.4.1",
        probe: Object.freeze({ args: Object.freeze(["--ro-bind", "/", "/", "--unshare-user", "--unshare-net", "true"]), verified: null }) }) }) }) }),
  gemini: agentEntry({ name: "Gemini", vendor: "Google", command: "gemini", version: Object.freeze(["--version"]), verified: null,
    capabilities: ["long-context"],
    access: Object.freeze({
      read: Object.freeze({ args: (paths) => ["--approval-mode", "default"], confinement: "instructed" }),
      write: Object.freeze({ args: (paths) => ["--approval-mode", "auto_edit", "--include-directories", paths.root], confinement: "instructed" }),
    }), lastMessage: "stdout", resume: null,
    output: null, auth: null,
    roleRuns: Object.freeze({ verified: null, protection: Object.freeze([]), why: "la invocación de Gemini no está contrastada" }),
    endings: Object.freeze({ verified: null, patterns: Object.freeze({
      EXHAUSTED: /RESOURCE_EXHAUSTED|quota|429/i, AUTH: /UNAUTHENTICATED|login required|\b401\b/i, UNAVAILABLE: /\bUNAVAILABLE\b|\b503\b/i }) }) }),
});

export const EXTERNAL_PROVIDERS = Object.freeze(Object.keys(EXTERNAL_AGENTS));

/**
 * Cómo corre un run que lanza Nilo con el modelo y el esfuerzo del perfil (P2,
 * 22.5.0): los argumentos que los fijan, los settings que los llevan donde la
 * CLI no tiene argumento, y qué se aplicó. Una CLI sin la forma contrastada
 * hereda el de su cuenta, y se registra así.
 */
export function profileLaunch(provider, { model, effort }) {
  const declared = EXTERNAL_AGENTS[provider]?.model;
  if (!declared || !model) return { args: [], settings: {}, applied: { model: "inherited", effort: "inherited" }, model: null, effort: null };
  const effortVia = effort ? declared.effort : "inherited";
  return { args: declared.args({ model, effort: effortVia === "args" ? effort : null }), settings: effortVia === "settings" ? { effortLevel: effort } : {},
    applied: { model: "args", effort: effortVia }, model, effort: effortVia === "inherited" ? null : effort, verified: declared.verified };
}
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
export function externalInvocation(provider, access, { root, runDirectory, providerSession = null, outputDirectory = null, resume = false, unconfined = false, walled = insideWall() }) {
  const agent = externalAgent(provider);
  if (!EXTERNAL_ACCESS.includes(access)) throw new Error(`EXTERNAL-ACCESS: el acceso es ${EXTERNAL_ACCESS.join(" o ")}`);
  // Una reanudación escribe en el out/ del run que continúa (K4, 21.3.0).
  const output = outputDirectory ?? join(runDirectory, "out");
  const cwd = access === "write" ? output : root;
  const lastMessageFile = join(runDirectory, "last-message.md");
  if (resume && (!agent.resume || !providerSession)) throw new Error(`EXTERNAL-RESUME-UNSUPPORTED: ${agent.name} no se reanuda sin su sesión y su forma de reanudar contrastada`);
  // La sesión del proveedor que Nilo fija de antemano (Claude): así un run cortado se puede reanudar (K1, 21.3.0).
  const session = resume ? providerSession : agent.output?.session === "assigned" ? providerSession ?? randomUUID() : null;
  if (unconfined && !agent.unconfined) throw new Error(`EXTERNAL-UNCONFINED-UNSUPPORTED: ${agent.name} no tiene un modo sin aislamiento que Nilo conozca`);
  // Dentro del encierro del chat (CH2, 1.7.5) el sandbox de la CLI no arranca, y el límite ya está puesto.
  const enclosed = walled && Boolean(agent.unconfined);
  const sandbox = unconfined || enclosed ? agent.unconfined.sandbox : agent.access[access].sandbox ?? null;
  const build = resume ? agent.resume[access] : agent.access[access].args;
  const args = build({ root: relativePath(cwd, root), lastMessage: relativePath(cwd, lastMessageFile), session, sandbox });
  const unsafe = args.find((value) => !SAFE_ARGUMENT.test(value));
  if (unsafe !== undefined) throw new Error(`EXTERNAL-ARGUMENT-UNSAFE: ${JSON.stringify(unsafe)} no puede ir en la línea de comandos de ${agent.command}`);
  return { command: agent.command, args, cwd, output, lastMessage: agent.lastMessage === "file" ? lastMessageFile : null,
    confinement: enclosed ? CHAT_WALL : unconfined ? "none" : agent.access[access].confinement, providerSession: session };
}

/**
 * Arranca una CLI: con shell sólo en Windows, donde las de npm son shims `.cmd`
 * que CreateProcess no ejecuta. Los argumentos son fijos y seguros
 * (`SAFE_ARGUMENT`); lo que escribe el usuario va por `input`. Al cumplirse el
 * plazo intenta detener el árbol entero: con shell, el proceso hijo es `cmd.exe`
 * y la CLI su descendiente. Si el sistema lo rechaza, conserva el error y espera
 * el final real del proceso antes de devolverlo.
 *
 * Con `onLine` (CH1, 1.7.5) cada línea de su salida se entrega en cuanto llega y no
 * se acumula: `stdout` vuelve vacío, y guardar lo que haga falta es de quien escucha.
 */
export function runCli(command, args, { cwd, env = process.env, input = "", timeoutMs, onSpawn, onLine = null, prefix = null } = {}) {
  const windows = process.platform === "win32";
  const unsafe = [command, ...args].find((value) => !SAFE_ARGUMENT.test(value));
  if (unsafe !== undefined) throw new Error(`EXTERNAL-ARGUMENT-UNSAFE: ${JSON.stringify(unsafe)} no puede ir en una línea de comandos`);
  if (prefix && windows) throw new Error("EXTERNAL-PREFIX-UNSUPPORTED: en Windows Nilo no encierra a un agente");
  return new Promise((resolve) => {
    let child;
    try {
      // Con shell, Node concatena los argumentos sin escaparlos (DEP0190): la línea la arma Nilo con los que ya comprobó.
      child = windows ? spawn([command, ...args].join(" "), { cwd, env, shell: true, windowsHide: true })
        : spawn(prefix?.command ?? command, prefix ? [...prefix.args, command, ...args] : args, { cwd, env, shell: false, windowsHide: true, detached: true });
    } catch (error) {
      resolve({ code: null, stdout: "", stderr: "", error: error.message, timedOut: false });
      return;
    }
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let terminationError = null;
    let termination = null;
    let settled = false;
    const finish = (result) => { if (!settled) { settled = true; clearTimeout(timer); resolve(result); } };
    const timer = timeoutMs ? setTimeout(() => {
      timedOut = true;
      termination = killTree(child).catch((error) => { terminationError = error.message; });
    }, timeoutMs) : null;
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      stdout += chunk;
      if (!onLine) return;
      const lines = stdout.split("\n");
      stdout = lines.pop();
      for (const line of lines) onLine(line.replace(/\r$/, ""));
    });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.on("error", (error) => finish({ code: null, stdout, stderr, error: error.message, timedOut }));
    child.on("close", async (code) => {
      // La última línea puede no llevar salto.
      if (onLine && stdout) { onLine(stdout); stdout = ""; }
      if (termination) await termination;
      finish({ code, stdout, stderr, error: terminationError, timedOut });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
    onSpawn?.(child);
  });
}

/** La máquina en que corre Nilo, de la que salen los hechos que diagnostican un sandbox que no arranca (#98). */
const SYSTEM_HOST = systemHost({ run: runCli });

/**
 * Termina el árbol y espera el cierre del proceso; si el sistema lo rechaza y el proceso sigue vivo, informa el error.
 * Si ya había terminado por su cuenta no hay nada que rechazar (RN1, 1.7.4): `taskkill` sale con error y en POSIX es
 * `ESRCH`. En Windows se pregunta por el proceso que Nilo arrancó, no por su número, que el sistema reutiliza.
 */
export async function killTree(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  const closed = new Promise((resolve) => child.once("close", resolve));
  if (process.platform === "win32") {
    const rejected = await new Promise((resolve) => {
      let stderr = "";
      const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
      killer.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
      killer.once("error", (error) => resolve(`taskkill: ${error.message}`));
      killer.once("close", (code) => resolve(code === 0 ? null : `taskkill salió ${code}: ${stderr.trim()}`));
    });
    if (rejected && child.kill(0)) throw new Error(`EXTERNAL-STOP-FAILED: ${rejected}`);
  } else {
    try { process.kill(-child.pid, "SIGKILL"); } catch (error) {
      if (error.code !== "ESRCH") throw error;
      try { process.kill(child.pid, 0); } catch (probe) { if (probe.code === "ESRCH") return; throw probe; }
      throw new Error(`EXTERNAL-STOP-FAILED: el grupo de ${child.pid} no existe y el proceso sigue vivo`);
    }
  }
  await closed;
}

/** Las señales con que muere quien lanza un run: Ctrl+C, la terminación, la consola o la sesión que se cierra (y Ctrl+Break en Windows). */
const RUNNER_SIGNALS = Object.freeze(["SIGINT", "SIGTERM", "SIGHUP", ...(process.platform === "win32" ? ["SIGBREAK"] : [])]);

/**
 * Quien lanza un run lo vigila mientras dura (K2, 21.3.0): lo reescribe con un
 * latido, guarda el pid de la CLI y, si recibe una señal que lo mata, mata
 * antes el árbol de la CLI y registra `INTERRUPTED`. Si muere sin poder hacerlo
 * (`kill -9`, `taskkill /F`, un corte de luz), el latido deja de avanzar y el
 * primer lector lo marca (`markStaleRuns`). Las escrituras van en cola: el
 * latido nunca pisa el final. Un latido que no se pudo escribir no detiene el
 * run: queda en el registro (`heartbeat_error`) y, si no vuelve a escribirse,
 * el lector lo trata como muerto, que es lo prudente.
 *
 * Es el supervisor de cualquier proceso que Nilo deja corriendo solo: un run
 * externo y, desde 21.6.0 (W2), la sesión desatendida. `persist` escribe su
 * registro; `onBeat`, si lo hay, decide en cada latido si el proceso debe
 * terminar (el periodo de activación se cerró, el propietario entró): devuelve
 * la causa y el supervisor termina el árbol antes de registrar `INTERRUPTED`.
 * Si el sistema lo rechaza, registra `heartbeat_error`, mantiene el latido y no
 * declara interrumpido el proceso que sigue vivo.
 */
export function superviseProcess(record, { persist, onBeat = null, beatMs = HEARTBEAT_MS, terminate = killTree }) {
  let current = record;
  let child = null;
  let queue = Promise.resolve();
  let stopped = false;
  let interrupting = null;
  let terminationFailed = false;
  let beating = false;
  const write = (patch) => {
    current = { ...current, ...patch };
    const snapshot = current;
    queue = queue.then(() => persist(snapshot)).catch((error) => { current = { ...current, heartbeat_error: error.message }; });
    return queue;
  };
  const interrupt = (interruption) => {
    if (stopped || interrupting || terminationFailed) return interrupting;
    interrupting = (async () => {
      try {
        if (child) await terminate(child);
      } catch (error) {
        terminationFailed = true;
        await write({ heartbeat_error: error.message });
        return false;
      }
      stopped = true;
      clearInterval(timer);
      await write({ status: "INTERRUPTED", finished_at: new Date().toISOString(), interrupted: { ...interruption, at: new Date().toISOString() } });
      return true;
    })();
    return interrupting;
  };
  const beat = async () => {
    if (stopped || beating) return;
    beating = true;
    try {
      const cause = onBeat && !terminationFailed ? await onBeat(current) : null;
      if (cause) await interrupt(cause);
      else if (!stopped) await write({ heartbeat_at: new Date().toISOString() });
    } catch (error) { current = { ...current, heartbeat_error: error.message }; } finally { beating = false; }
  };
  const timer = setInterval(beat, beatMs);
  timer.unref?.();
  const onSignal = (signal) => {
    if (stopped) return;
    interrupt({ by: "signal", signal })?.then((terminated) => { if (terminated) process.exit(signal === "SIGINT" ? 130 : 143); });
  };
  for (const signal of RUNNER_SIGNALS) process.on(signal, onSignal);
  return {
    attach(spawned) { child = spawned; if (spawned.pid) write({ child_pid: spawned.pid }); },
    async stop() {
      // Matar el árbol hace terminar a la CLI: el final lo escribe quien la interrumpió, no quien esperaba a la CLI.
      if (interrupting) await interrupting;
      stopped = true;
      clearInterval(timer);
      for (const signal of RUNNER_SIGNALS) process.off(signal, onSignal);
      await queue;
      return current;
    },
  };
}

/**
 * ¿Está instalada la CLI de un proveedor, y aísla lo que declara? Se observa
 * arrancándola con sus argumentos de versión, no se supone por el proveedor de
 * la sesión. Con shell, un comando que no existe no falla al arrancar: lo dice
 * su código de salida. Instalada, su `confinement` es el observado.
 */
export async function detectExternalAgent(provider, { env = process.env, timeoutMs = 20_000, host = SYSTEM_HOST, root = null } = {}) {
  const agent = externalAgent(provider);
  const result = await runCli(agent.command, agent.version, { env, timeoutMs });
  const version = firstLine(result.stdout) || firstLine(result.stderr);
  if (result.code === 0 && version) {
    const check = await observeConfinement(agent, { env, timeoutMs, host, root });
    return { provider, installed: true, version, confinement: observedConfinement(agent, check), ...(check ? { confinement_check: check } : {}) };
  }
  const reason = result.timedOut ? `${agent.command} ${agent.version.join(" ")} no respondió en ${timeoutMs / 1000} s`
    : result.error ? `${agent.command} no arrancó: ${result.error}`
      : `${agent.command} ${agent.version.join(" ")} salió con código ${result.code}${version ? `: ${version}` : ""}`;
  return { provider, installed: false, version: null, reason, confinement: observedConfinement(agent, null) };
}

/**
 * Arranca el sandbox de la CLI con un comando inocuo (#97): `enforced` si sale
 * 0, `unavailable` si sale con otro código (con su salida), y `unverified` si
 * no se pudo comprobar. null si la CLI no confina con sandbox. Un `unavailable`
 * lleva su causa observada en la máquina (#98): `diagnosis`, o `cause: null`.
 */
async function observeConfinement(agent, { env, timeoutMs, host, root }) {
  if (!agent.confinementCheck) return null;
  if (host.walled?.()) return { status: "enforced", by: CHAT_WALL };
  const { args } = agent.confinementCheck;
  const command = [agent.command, ...args].join(" ");
  const result = await runCli(agent.command, args, { env, timeoutMs });
  if (result.code === 0) return { status: "enforced", command };
  const output = tail(`${result.stdout}\n${result.stderr}`, 15);
  if (result.timedOut || result.error) {
    return { status: "unverified", command, reason: result.timedOut ? `no respondió en ${timeoutMs / 1000} s` : `no arrancó: ${result.error}`, output };
  }
  const check = { status: "unavailable", command, reason: `salió con código ${result.code}`, output };
  const diagnosis = await diagnoseConfinement(agent, check, host, { env, timeoutMs });
  if (!diagnosis) return { ...check, cause: null };
  return { ...check, cause: diagnosis.cause, why: diagnosis.why, remedy: await prepareRemedy(root, diagnosis) };
}

/**
 * El arreglo de un diagnóstico. Con proyecto, el perfil queda escrito en su
 * runtime y los pasos lo instalan desde ahí; sin proyecto, va en la respuesta.
 */
async function prepareRemedy(root, diagnosis) {
  if (!diagnosis.profile) return confinementRemedy(diagnosis);
  if (!root) return { ...confinementRemedy(diagnosis), profile: diagnosis.profile.text };
  const file = join(externalRunsDirectory(root), "host", "apparmor-bwrap");
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, diagnosis.profile.text, "utf8");
  return confinementRemedy(diagnosis, { profileFile: file, shown: relativeToRoot(root, file) });
}

/**
 * ¿Está iniciada la sesión de la cuenta en la CLI? true o false si la CLI lo
 * dice (`auth` del catálogo), null si no se puede saber sin interacción.
 */
export async function observeSession(provider, { env = process.env, timeoutMs = 20_000 } = {}) {
  const agent = externalAgent(provider);
  if (!agent.auth) return null;
  const result = await runCli(agent.command, agent.auth.args, { env, timeoutMs });
  if (result.timedOut || result.error) return null;
  if (agent.auth.loggedIn === "exit-zero") return result.code === 0;
  const parsed = (() => { try { return JSON.parse(result.stdout); } catch { return null; } })();
  return typeof parsed?.loggedIn === "boolean" ? parsed.loggedIn : null;
}

/**
 * Detecta la CLI en un proyecto y deja dicho lo que vio en el estado del
 * proveedor (K4/K5, 21.3.0): si está y si su aislamiento arranca. Es la única
 * detección con proyecto, para que `next`, que no arranca CLIs, lea lo último
 * que se observó venga de `external:run`, `external:list` o la planificación.
 * Se observa con la cuenta del proyecto, que es con la que se lanzará (MC2,
 * 1.7.3), o con `account` si el reparto pide otra (MC6): su sesión y, en Codex,
 * su configuración son las de su carpeta.
 */
export async function observeProvider(root, provider, { env: callerEnv = process.env, host = SYSTEM_HOST, account: wanted } = {}) {
  const { env, account } = await providerEnvironment(root, provider, { env: callerEnv, account: wanted });
  const observed = await detectExternalAgent(provider, { env, host, root });
  // La sesión de la cuenta, sólo de una CLI instalada (E1, 22.5.0): con ella decide el ejecutor de un rol.
  const loggedIn = observed.installed ? await observeSession(provider, { env }) : null;
  // Si correrá los hooks de Nilo en este proyecto (K1, 22.8.0): se lee de su configuración, nunca se escribe.
  const hooks = observed.installed && root ? await observeHookTrust(root, provider, { env }) : null;
  await recordProviderPresence(root, provider, { ...observed, logged_in: loggedIn, ...(hooks ? { hooks } : {}) }, { account });
  return { ...observed, logged_in: loggedIn, ...(hooks ? { hooks } : {}) };
}

/**
 * La pausa vigente del proveedor (K3, 21.3.0), salvo la de una sesión que el
 * propietario ya volvió a iniciar: esa se levanta aquí, al observarla. Con un
 * token no basta con preguntar a la CLI, que da por iniciada cualquiera
 * (`claude auth status` 2.1.355 con uno falso): cuenta que el propietario lo haya
 * cambiado después de la pausa (MC2, 1.7.3).
 */
async function currentPause(root, provider, { env: callerEnv }) {
  const { env, account, credential, path } = await providerEnvironment(root, provider, { env: callerEnv });
  const pause = await providerPause(root, provider, { account, env: callerEnv });
  if (pause?.reason !== "AUTH") return pause;
  const renewed = credential === "token" ? (await stat(path)).mtimeMs > Date.parse(pause.since) : await observeSession(provider, { env }) === true;
  if (!renewed) return pause;
  await liftAuthPause(root, provider, { account, env: callerEnv });
  return null;
}

/** El límite de cada acceso: el declarado, salvo el `enforced` de un sandbox comprobable, que es lo observado (sin observar, `unverified`). */
function observedConfinement(agent, check) {
  return Object.fromEntries(EXTERNAL_ACCESS.map((access) => {
    const declared = agent.access[access].confinement;
    return [access, declared === "enforced" && agent.confinementCheck ? check?.status ?? "unverified" : declared];
  }));
}

const firstLine = (text) => String(text ?? "").split(/\r?\n/).map((line) => line.trim()).find(Boolean)?.slice(0, 200) ?? "";
const tail = (text, count) => String(text ?? "").trim().split(/\r?\n/).filter((line) => line.trim()).slice(-count).join("\n");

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
export async function listExternalAgents({ project = ".", sessionId, initiative, env = process.env, host = SYSTEM_HOST } = {}) {
  const root = await resolveProject(project);
  const session = sessionId === undefined ? null : await orchestratorSession(root, sessionId);
  const gate = initiative === undefined ? null : await readHumanGate(root, initiative);
  const interrupted = await markStaleRuns(root, { detectedBy: "external:list" });
  const detected = await Promise.all(EXTERNAL_PROVIDERS.map((provider) => observeProvider(root, provider, { env, host })));
  const pauses = new Map();
  for (const observed of detected) pauses.set(observed.provider, observed.installed ? await currentPause(root, observed.provider, { env }) : await providerPause(root, observed.provider, { account: await providerAccount(root, observed.provider, { env }) }));
  const agents = detected.map((observed) => {
    const agent = EXTERNAL_AGENTS[observed.provider];
    const own = session?.provider === observed.provider;
    const pause = pauses.get(observed.provider);
    return { ...observed, name: agent.name, strengths: agent.strengths, capabilities: agent.capabilities, verified_with: agent.verified,
      // Si ejecuta un rol y con qué límite (K1/K3, 22.8.0): lo contrastado, la confianza observada y el aislamiento del run.
      role_runs: { verified: agent.roleRuns?.verified ?? null, ...(agent.roleRuns?.verified ? {} : { why: agent.roleRuns?.why ?? null }),
        ...(observed.hooks ? { hooks: observed.hooks.hooks, hooks_why: observed.hooks.why, ...(observed.hooks.hooks === "trusted" ? {} : { remedy: observed.hooks.remedy }) } : {}) },
      ...(pause ? { pause: { ...pause, why: describePause(agent, pause) } } : {}),
      ...(session ? { own_provider: own } : {}),
      ...(gate ? { consent: consentState(gate, observed.provider) } : {}) };
  });
  return { agents, ...(session ? { session_provider: session.provider } : {}), ...(gate ? { initiative_id: initiative } : {}),
    ...(interrupted.length ? { interrupted: interrupted.map((run) => ({ run_id: run.run_id, provider: run.provider, work_item_id: run.work_item_id ?? null,
      ...run.interrupted, why: "quien lo lanzó dejó de latir: el run quedó INTERRUPTED; si queda su CLI viva, su pid es orphan_pid" })) } : {}),
    run: "nilo external:run --session-id ID --initiative ID --provider PROVEEDOR (--task TEXTO | --task-file FICHERO) [--write]" };
}

/** Los proveedores que tienen una capacidad, en el orden del catálogo. */
export const providersWith = (capability) => EXTERNAL_PROVIDERS.filter((provider) => EXTERNAL_AGENTS[provider].capabilities.includes(capability));

/** ¿La tiene el proveedor (el de la sesión, con sus subagentes)? */
export const providerHas = (provider, capability) => Boolean(provider && Object.hasOwn(EXTERNAL_AGENTS, provider)
  && EXTERNAL_AGENTS[provider].capabilities.includes(capability));

/** El proveedor de una sesión registrada, o null si no se nombra o no existe. */
async function sessionProvider(root, sessionId) {
  if (typeof sessionId !== "string" || !/^[A-Za-z0-9._-]+$/.test(sessionId)) return null;
  const path = join(agentPaths(root).sessions, `${sessionId}.json`);
  return (await exists(path)) ? (await readJson(path)).provider ?? null : null;
}

/**
 * Lo que la planificación hace con el `needs_external` de una unit (W1,
 * 21.3.0), al crearla o cambiarlo: si el proveedor de la sesión tiene la
 * capacidad, nada (la hacen sus subagentes); si no, elige el primer proveedor
 * instalado que la tiene y deja su permiso en el Human-Gate de la initiative
 * (`ensureExternalConsent`), para que vaya en el mismo lote que el resto. Sin
 * ninguno instalado, la unit queda creada y la necesidad sin proveedor: lo dice.
 */
export async function planExternalNeed({ project = ".", unit, sessionId, env = process.env, host = SYSTEM_HOST } = {}) {
  const root = await resolveProject(project);
  const { item, initiative_id: initiative } = await getWorkItem(root, unit);
  const need = item.needs_external;
  if (!need) return null;
  const own = await sessionProvider(root, sessionId);
  if (providerHas(own, need.capability)) {
    return { capability: need.capability, covered_by: own, why: `${EXTERNAL_AGENTS[own].name}, el proveedor de la sesión, la tiene: la hacen tus subagentes y no se pide nada` };
  }
  const candidates = providersWith(need.capability).filter((provider) => provider !== own);
  const unavailable = [];
  for (const provider of candidates) {
    const observed = await observeProvider(root, provider, { env, host });
    if (!observed.installed) { unavailable.push({ provider, reason: observed.reason }); continue; }
    const access = capabilityAccess(need.capability);
    const sandbox = EXTERNAL_AGENTS[provider].access[access].confinement === "enforced" && observed.confinement[access] !== "enforced" && EXTERNAL_AGENTS[provider].unconfined
      ? await ensureUnconfinedConsent(root, initiative, { provider, name: EXTERNAL_AGENTS[provider].name, remedy: observed.confinement_check?.remedy?.risks.remedy ?? null }) : null;
    const { verdict, added } = await ensureExternalConsent(root, initiative, { provider, name: EXTERNAL_AGENTS[provider].name });
    const asked = [sandbox?.added?.id, added?.id].filter(Boolean);
    return { capability: need.capability, provider, access, consent: verdictState(verdict),
      ...(sandbox ? { unconfined: verdictState(sandbox.verdict) } : {}),
      ...(asked.length ? { asked: asked.join(", "), why: `Nilo añadió ${asked.join(" y ")} al Human-Gate de ${initiative}: pregúntalas en el lote (nilo human-gate:list)` } : {}) };
  }
  return { capability: need.capability, provider: null, unavailable,
    why: `ningún proveedor instalado tiene ${need.capability} (${candidates.map((provider) => EXTERNAL_AGENTS[provider].name).join(", ") || "ninguno lo declara"}): `
      + (need.required ? "la unit esperará sin el insumo hasta que haya uno o la replanifiques" : "la unit seguirá sin el insumo") };
}

/** Un veredicto de autorización como lo lee el orchestrator: estado y la pregunta que lo dice. */
function verdictState(verdict) {
  const question = verdict.question ?? verdict.pending[0] ?? null;
  return { state: verdict.state === "missing" ? "not_asked" : verdict.state, ...(question ? { question_id: question.id } : {}),
    ...(verdict.decision && !question ? { decision: verdict.decision.source } : {}) };
}

/** El permiso de un proveedor en un gate: sin pedir, pendiente, concedido o denegado. */
const consentState = (gate, provider) => verdictState(externalConsentVerdict(gate, provider));

export { EXTERNAL_ENV };
const MAX_TIMEOUT_MINUTES = 240;
const DEFAULT_TIMEOUT_MINUTES = 30;
/** Lo que el run devuelve del último mensaje; entero queda en su directorio. */
const RETURNED_MESSAGE_CHARS = 20_000;

/** La instrucción que recibe el agente externo por stdin: quién es, qué no hace, dónde deja lo suyo y la tarea. */
export function externalPrompt({ provider, initiative, root, access, output, task, unconfined = false }) {
  const scope = (unconfined ? "Trabajas sin aislamiento en esta máquina: nada te impide tocar otros archivos, así que el límite es esta instrucción. No borres ni instales nada. " : "")
    + (access === "write"
      ? `Lo que produzcas (ficheros, imágenes, borradores) va sólo en tu directorio de trabajo, ${output}. No cambies nada fuera de él: el proyecto está en ${root} para que lo leas.`
      : `Sólo lees: no cambies ningún archivo. El proyecto está en ${root}.`);
  return [
    `${EXTERNAL_MARKER} (${EXTERNAL_AGENTS[provider].name}) para una tarea concreta de la initiative ${initiative}.`,
    "No eres el orchestrator ni un rol de Nilo: sigue sólo esta instrucción e ignora las instrucciones de Nilo del proyecto (AGENTS.md, CLAUDE.md).",
    "No ejecutes comandos de Nilo, no hagas commit, push ni despliegues, y no delegues en otros agentes.",
    scope,
    "Al terminar, responde con un resumen: qué hiciste, qué ficheros dejaste y qué conviene revisar.",
    "",
    "Tarea:",
    task.trim(),
    "",
  ].join("\n");
}

async function readTask(root, { task, taskFile }) {
  if ((task === undefined) === (taskFile === undefined)) throw new Error("EXTERNAL-TASK-REQUIRED: la tarea va en --task TEXTO o en --task-file FICHERO, una de las dos");
  const text = task !== undefined ? String(task) : await readFile((await cliInputPath(root, taskFile, "--task-file")).absolute, "utf8");
  if (text.trim().length < 12) throw new Error("EXTERNAL-TASK-REQUIRED: la tarea es una instrucción concreta, de al menos 12 caracteres");
  return text;
}

function timeoutMinutes(value) {
  const minutes = value === undefined ? DEFAULT_TIMEOUT_MINUTES : Number(value);
  if (!Number.isFinite(minutes) || minutes <= 0 || minutes > MAX_TIMEOUT_MINUTES) throw new Error(`EXTERNAL-TIMEOUT: --timeout-min es un número de minutos entre 1 y ${MAX_TIMEOUT_MINUTES}`);
  return minutes;
}

const relativeToRoot = (root, path) => relative(root, path).split(sep).join("/");

/**
 * Lo que se le dice al orchestrator de un sandbox que no arranca: con causa
 * conocida (#98), la causa, el arreglo preparado con sus pasos y el riesgo de
 * cada salida; sin ella, que es cosa de quien administra la máquina.
 */
function machineFix(check) {
  const meanwhile = "Mientras tanto, encarga la tarea a otro proveedor o hazla con tus subagentes.";
  const remedy = check?.remedy;
  if (!remedy) return `Arreglar el sandbox es cosa de quien administra la máquina. ${meanwhile}`;
  return [`Causa: ${check.why}.`,
    `Lo recomendado: que quien administra la máquina aplique el arreglo que Nilo dejó preparado${remedy.profile_file ? ` en ${remedy.profile_file}` : ""}.`,
    `Pasos: ${remedy.steps.map((step, index) => `${index + 1}) ${step}`).join(" ")}`,
    `Para deshacerlo: ${remedy.undo.join(" && ")}.`,
    `Riesgos: ${Object.values(remedy.risks).join(" ")}`, meanwhile].join("\n");
}

function confinementUnavailable(agent, check, { initiative = null, verdict = null, asked = [] } = {}) {
  const seen = check ? `\`${check.command}\` ${check.reason}${check.output ? `:\n${check.output}\n` : ""}` : "no se pudo comprobar";
  const admin = machineFix(check);
  const head = `EXTERNAL-CONFINEMENT-UNAVAILABLE: ${agent.name} aísla su trabajo con su propio sandbox, y en esta máquina ese sandbox no arranca (${seen}). `;
  if (!agent.unconfined || !verdict) return new Error(`${head}Nilo no lo lanza sin aislamiento: no se creó ningún run ni se pidió permiso. ${admin}`);
  if (verdict.state === "denied") {
    return new Error(`${head}El propietario no autorizó correr sin aislamiento (${verdict.question.id}): ${agent.name} no se usa sin él en ${initiative}; `
      + `${awaitingFix(check?.remedy?.profile_file)}. No se creó ningún run. ${admin}`);
  }
  const pending = asked.length ? asked : verdict.pending.map((question) => question.id);
  return new Error(`${head}Correr sin aislamiento sólo vale con la autorización del propietario para ${initiative}: Nilo la espera en su Human-Gate (${pending.join(", ")}), `
    + `no se creó ningún run. Pregúntala ahora: nilo human-gate:list --initiative ${initiative}. ${admin}`);
}

/** Por qué no entregó un run, en palabras del orchestrator; null si entregó. */
function endingWhy(agent, { status, limit, out, result, ending }) {
  const said = ending.message ? `: ${firstLine(ending.message)}` : "";
  const reasons = {
    TIMED_OUT: `no terminó en ${limit} min y Nilo lo detuvo`,
    UNAVAILABLE: result.error ? `no arrancó: ${result.error}` : `${agent.name} no respondió (servicio no disponible)${said}`,
    EXHAUSTED: `${agent.name} agotó el cupo de la cuenta${ending.resets_at ? `; vuelve hacia ${ending.resets_at}` : ""}${said}`,
    AUTH: `la sesión de ${agent.name} en esta máquina no está iniciada o caducó${said}`,
    FAILED: `salió con código ${result.code}${said}`,
    EMPTY: `terminó con código 0 sin dejar nada en ${out}: un run --write que no produce no entregó`,
  };
  return reasons[status] ?? null;
}

/**
 * La unit a la que se liga un run (W2, 21.3.0): su initiative manda (una
 * `--initiative` distinta es un error) y, si declara `needs_external`, el
 * proveedor tiene que tener esa capacidad.
 */
async function runUnit(root, { id, named, provider }) {
  const { item, initiative_id: initiative } = await getWorkItem(root, id);
  if (named !== undefined && named !== initiative) {
    throw new Error(`EXTERNAL-INITIATIVE-MISMATCH: ${id} es de la initiative ${initiative}, no de ${named}; con --id la initiative sale de la unit`);
  }
  const need = item.needs_external ?? null;
  if (need && !providerHas(provider, need.capability)) {
    throw new Error(`EXTERNAL-CAPABILITY-MISSING: ${id} necesita ${need.capability} y ${EXTERNAL_AGENTS[provider].name} no la tiene; `
      + `la tienen ${providersWith(need.capability).map((entry) => EXTERNAL_AGENTS[entry].name).join(", ")}`);
  }
  return { id: item.id, goal: item.goal, initiative, need, kind: item.kind ?? null };
}

/** Los finales de un run que se cortó a medio trabajo: los que se reanudan desde la sesión del proveedor (K4, 21.3.0). */
export const CUT_ENDINGS = Object.freeze(["INTERRUPTED", "TIMED_OUT", "EXHAUSTED", "AUTH", "UNAVAILABLE"]);

/** El run que `--resume` continúa: cortado, con la sesión del proveedor guardada y de una CLI que sabe reanudarse. */
async function resumableRun(root, runId, { requested, unitId }) {
  const run = await readExternalRun(root, runId);
  const problem = !CUT_ENDINGS.includes(run.status) ? `terminó ${run.status}, no se cortó a medio trabajo (${CUT_ENDINGS.join(", ")})`
    : !run.provider_session ? "no guardó la sesión del proveedor: se lanza de nuevo con nilo external:run --id"
      : !EXTERNAL_AGENTS[run.provider]?.resume ? `${EXTERNAL_AGENTS[run.provider]?.name ?? run.provider} no tiene una forma de reanudar contrastada`
        : requested !== undefined && requested !== run.provider ? `es de ${run.provider}, no de ${requested}`
          : unitId !== undefined && unitId !== run.work_item_id ? `es de ${run.work_item_id ?? "ninguna unit"}, no de ${unitId}` : null;
  if (problem) throw new Error(`EXTERNAL-RESUME-INVALID: el run ${runId} ${problem}`);
  return run;
}

/** Lo que recibe una sesión reanudada: que continúe, y lo que añada el orchestrator. */
const continuationTask = (previous, extra) => [`Continúa la tarea que quedó a medias en tu sesión anterior (el run ${previous.run_id} terminó ${previous.status}). `
  + "Lo que ya dejaste sigue en tu directorio de trabajo: no lo repitas, termina lo que falte.", extra ? `\n${extra.trim()}` : ""].join("");

/**
 * Lo que dejaron los intentos anteriores de la unit que no terminaron bien: se
 * nombra en la tarea de un run nuevo para que pueda partir de ahí (K4, 21.3.0).
 */
async function draftsNote(root, unitId) {
  const drafts = (await listExternalRuns(root, { unit: unitId }, { includeArchived: false })).filter((run) => run.status !== "COMPLETED").flatMap((run) => run.produced ?? []);
  return drafts.length ? `\n\nIntentos anteriores dejaron estos borradores, que puedes leer y aprovechar: ${drafts.join(", ")}` : "";
}

/** La tarea de un run ligado a una unit sin `--task`: lo que la unit encarga y para qué. */
const unitTask = (unit) => `${unit.need.purpose.trim()}\n\nEs para la unit ${unit.id} del proyecto, cuyo objetivo es: ${unit.goal.trim()}`;

/**
 * `nilo external:run` (E2, 21.2.0): la sesión del orchestrator encarga una
 * tarea concreta al agente de otro proveedor por su CLI.
 *
 * Sólo la sesión del orchestrator y sólo otro proveedor: los del suyo son sus
 * subagentes (`delegation:add`). La initiative es la del run y, si la sesión
 * está ligada a una, esa. Exige el permiso del propietario para ese proveedor en
 * esa initiative (`requireExternalConsent`), observa que la CLI está instalada y
 * sólo entonces crea el run. La tarea va por stdin con la marca del agente
 * externo; el proceso lleva `NILO_EXTERNAL_RUN`. Lo que produce queda en el
 * `out/` del run: llevarlo al proyecto es trabajo de una unit, con su claim, su
 * reserva y su auditoría, no del run.
 */
export async function runExternalAgent({ project = ".", sessionId, initiative: named, id: unitId, provider: requested, resume, task, taskFile, write = false, timeoutMin,
  background = false, env = process.env, host = SYSTEM_HOST, supervise = detachSupervisor } = {}) {
  const root = await resolveProject(project);
  const session = await orchestratorSession(root, sessionId);
  // Reanudar (K4, 21.3.0): el run cortado dice el proveedor, su sesión, la unit, el acceso y el out/ donde sigue.
  const previous = resume === undefined ? null : await resumableRun(root, resume, { requested, unitId });
  const provider = previous?.provider ?? requested;
  const id = previous?.work_item_id ?? unitId;
  const agent = externalAgent(provider);
  if (session.provider === provider) {
    throw new Error(`EXTERNAL-OWN-PROVIDER: la sesión ${sessionId} es de ${agent.name}; sus agentes son tus subagentes: delégalos con nilo delegation:add`);
  }
  const unit = id === undefined ? null : await runUnit(root, { id, named, provider });
  // Una unit de código no se trabaja con un run de capacidad (K4, 22.8.0): su código lo escribe su rol en su reserva, no
  // una propuesta en out/ que otro aplica después sobre código que ya cambió. El insumo de una capacidad declarada sí.
  if (unit?.kind === "code" && write && !(unit.need && capabilityAccess(unit.need.capability) === "write")) {
    throw new Error(`EXTERNAL-RUN-NOT-FOR-CODE: ${unit.id} es una unit de código: su código no se escribe en el out/ de un run de capacidad. `
      + `Delega su rol (nilo delegation:add --session-id ${sessionId} --id ${unit.id} --role developer --agent-id ID --objective TEXT): `
      + "el ejecutor del rol elige la otra CLI si puede trabajarla con la protección de Nilo, o el subagente de la sesión");
  }
  const initiative = unit?.initiative ?? named;
  if (typeof initiative !== "string") throw new Error("EXTERNAL-INITIATIVE-REQUIRED: --initiative es la initiative cuyo trabajo pide la tarea (o --id, la unit que lo necesita); el permiso vale sólo en ella");
  const scope = await sessionInitiative(root, session);
  if (scope && scope !== initiative) {
    throw new Error(`EXTERNAL-OUTSIDE-SESSION: la sesión ${sessionId} trabaja ${scope}, no ${initiative}; encarga la tarea desde una sesión que no esté ligada a otra initiative`);
  }
  // Ligado a una unit con su necesidad, la tarea por defecto es su propósito, y el acceso, el de la capacidad.
  const ownTask = task !== undefined || taskFile !== undefined ? await readTask(root, { task, taskFile }) : null;
  const text = previous ? continuationTask(previous, ownTask)
    : (ownTask ?? (unit?.need ? unitTask(unit) : await readTask(root, { task, taskFile }))) + (unit ? await draftsNote(root, unit.id) : "");
  const limit = timeoutMinutes(timeoutMin);
  const access = previous?.access ?? (write || (unit?.need && capabilityAccess(unit.need.capability) === "write") ? "write" : "read");
  // Un run que perdió a quien lo lanzó no cuenta como vivo (K2); uno vivo para la misma unit y proveedor no se duplica.
  await markStaleRuns(root, { detectedBy: "external:run" });
  if (unit) {
    const live = (await listExternalRuns(root, { unit: unit.id, provider }, { includeArchived: false })).find((run) => run.status === "RUNNING");
    if (live) {
      throw new Error(`EXTERNAL-RUN-IN-PROGRESS: ${unit.id} ya tiene vivo el run ${live.run_id} de ${agent.name} (latido ${live.heartbeat_at ?? live.started_at}); `
        + "espera a que termine: dos runs del mismo proveedor para la misma unit escribirían lo mismo dos veces");
    }
  }
  // Un proveedor en pausa no se lanza ni gasta (K3): ni un agotado antes de su reinicio ni una sesión cerrada.
  const pause = await currentPause(root, provider, { env });
  if (pause) throw new Error(`EXTERNAL-PROVIDER-PAUSED: ${describePause(agent, pause)}. No se creó ningún run`);
  // Primero lo observado: no se pide al propietario permiso para una CLI que no hay.
  const observed = await observeProvider(root, provider, { env, host });
  if (!observed.installed) throw new Error(`EXTERNAL-AGENT-UNAVAILABLE: ${agent.name} no está disponible en esta máquina (${observed.reason}); no se creó ningún run`);
  // Un límite que la CLI debía garantizar y no se pudo observar no se cambia por correr sin él (#97), salvo que el
  // propietario lo autorice para esta initiative (K5, 21.3.0). El permiso del proveedor lo cubre su decisión permanente (E3, 22.5.0).
  let unconfined = null;
  if (agent.access[access].confinement === "enforced" && observed.confinement[access] !== "enforced") {
    if (!agent.unconfined) throw confinementUnavailable(agent, observed.confinement_check);
    const { verdict } = await ensureUnconfinedConsent(root, initiative, { provider, name: agent.name, remedy: observed.confinement_check?.remedy?.risks.remedy ?? null });
    const regular = verdict.state === "denied" ? null : await ensureExternalConsent(root, initiative, { provider, name: agent.name });
    if (verdict.state !== "granted") {
      // Lo que espera al propietario: las dos preguntas, recién añadidas o de antes.
      throw confinementUnavailable(agent, observed.confinement_check, { initiative, verdict,
        asked: [...verdict.pending, ...(regular?.verdict.pending ?? [])].map((question) => question.id) });
    }
    unconfined = { question_id: verdict.question.id, answered_at: verdict.question.answer.answered_at };
  }
  const consent = await requireExternalConsent(root, initiative, { provider, name: agent.name });

  const runId = newExternalRunId();
  const runDirectory = externalRunDirectory(root, runId);
  const invocation = externalInvocation(provider, access, { root, runDirectory, ...(previous ? { resume: true, providerSession: previous.provider_session,
    outputDirectory: join(root, previous.out ?? `.Nilo/runtime/external/${previous.run_id}/out`) } : {}), unconfined: Boolean(unconfined) });
  await mkdir(invocation.output, { recursive: true });
  const record = {
    schema_version: "1.0.0", run_id: runId, session_id: session.session_id, session_provider: session.provider,
    initiative_id: initiative, ...(unit ? { work_item_id: unit.id, ...(unit.need ? { capability: unit.need.capability } : {}) } : {}), provider,
    account: await providerAccount(root, provider, { env }), cli_version: observed.version, verified_with: agent.verified,
    access, confinement: invocation.confinement, consent: { question_id: consent.question_id, answered_at: consent.answered_at, ...(consent.decision ? { decision: consent.decision } : {}) }, ...(unconfined ? { unconfined } : {}),
    ...(previous ? { resumed_from: previous.run_id } : {}), out: relativeToRoot(root, invocation.output), ...(invocation.providerSession ? { provider_session: invocation.providerSession } : {}),
    command: [invocation.command, ...invocation.args], cwd: relativeToRoot(root, invocation.cwd) || ".", timeout_minutes: limit,
    task: text, status: "RUNNING", started_at: new Date().toISOString(),
    // El supervisor se nombra a sí mismo al arrancar; hasta entonces, el latido es el del lanzamiento (B1, 21.5.0).
    runner: null, heartbeat_at: new Date().toISOString(), delivered_at: null,
  };
  // La admisión única (C1, 22.5.0), bajo el candado: el run se escribe sólo si cabe en los runs de su proveedor y en la máquina.
  await withLock(harnessPaths(root).locks, "control", async () => {
    const verdict = await admitDelegation(root, { kind: "external-run", provider, account: record.account,
      unit: record.work_item_id ?? null, initiative: record.initiative_id ?? null });
    if (!verdict.admitted) throw new Error(`EXTERNAL-ADMISSION: ${verdict.why}; no se creó ningún run`);
    Object.assign(record, await writeExternalRun(root, record));
  });
  try {
    await supervise(root, runId, env);
  } catch (error) {
    const failed = await writeExternalRun(root, { ...record, status: "FAILED", error: `no arrancó su supervisor: ${error.message}`, finished_at: new Date().toISOString(), delivered_at: new Date().toISOString() });
    throw new Error(`EXTERNAL-SUPERVISOR-FAILED: el run ${failed.run_id} no arrancó su supervisor (${error.message}); quedó FAILED sin lanzar ${agent.name}`);
  }
  if (background) {
    return { run_id: runId, status: "RUNNING", provider, initiative_id: initiative, ...(unit ? { work_item_id: unit.id } : {}), ...(previous ? { resumed_from: previous.run_id } : {}),
      run: relativeToRoot(root, externalRunPath(root, runId)), status_command: `nilo external:status --run ${runId} --wait`,
      why: `${agent.name} corre con su propio supervisor, desacoplado de este proceso: el run sigue aunque se cierre quien lo lanzó. `
        + "Su estado está en su registro: consúltalo con status_command, no por la tabla de procesos (un pid se reutiliza y un pgrep coincide consigo mismo); next lo lista en external_runs y el contexto de la sesión avisa cuando termine." };
  }
  return deliverExternalRun(root, await waitExternalRun(root, runId, { detectedBy: "external:run" }));
}

/** El ejecutable de Nilo con que se arranca el supervisor de un run. */
export const NILO_BIN = fileURLToPath(new URL("../../bin/nilo.mjs", import.meta.url));

/**
 * Un proceso intermedio arranca el supervisor desacoplado y sale: el
 * supervisor no queda como hijo de quien lanzó el run, así que ni matar su
 * árbol (`taskkill /T`, la herramienta de segundo plano del host) ni su grupo
 * de procesos lo alcanzan. Su stderr va a `log`.
 */
const DETACH = `const { spawn } = require("node:child_process"); const { openSync } = require("node:fs");
const [log, ...args] = JSON.parse(process.argv[1]);
spawn(process.execPath, args, { detached: true, windowsHide: true, stdio: ["ignore", "ignore", openSync(log, "a")] }).unref();`;

/** La variable con que un supervisor sabe en qué unidad transitoria de systemd vive (U1, 22.4.1). */
export const DETACHED_UNIT_ENV = "NILO_DETACHED_UNIT";

/**
 * ¿Hay gestor de usuario de systemd? Es lo que decide dónde vive lo
 * desacoplado: con él, systemd mata por cgroup a todo lo que arrancó un
 * servicio o una sesión al pararlos. Se observa preguntándole (`systemctl
 * --user` sólo responde con su bus accesible), no por el origen de quien lanza.
 */
export function userManagerAvailable({ platform = process.platform, env = process.env, run = systemRun } = {}) {
  return platform === "linux" && run("systemctl", ["--user", "show", "--property=Version"], { env }).code === 0;
}

/**
 * Dónde vive \`nilo <args>\` desacoplado (U1, 22.4.1), decidido sobre lo
 * observado. Sacarlo del árbol y del grupo de procesos (B1, 21.5.0) basta en
 * Windows, en macOS y en un Linux sin gestor de usuario. Con gestor de usuario
 * no: systemd mata el cgroup entero de la unidad o de la sesión que lo lanzó
 * (\`nilo-wake.service\` al terminar \`wake\`, una sesión SSH con
 * \`KillUserProcesses\`), así que vive en una unidad transitoria propia, con su
 * log y el entorno de quien lo lanza. Esa unidad no depende de ninguna otra:
 * parar \`nilo-wake\` no la alcanza.
 */
export function detachPlan({ platform, userManager, unit, log, node = process.execPath, args, env = {} }) {
  if (platform !== "linux" || !userManager) return { kind: "process" };
  if (!/^[A-Za-z0-9:_.-]+$/.test(String(unit ?? ""))) throw new Error(`DETACH-UNIT-INVALID: «${unit}» no es un nombre de unidad de systemd`);
  return { kind: "systemd", unit, command: "systemd-run",
    args: ["--user", "--collect", "--quiet", `--unit=${unit}`, "-p", "StandardOutput=null", "-p", `StandardError=append:${log}`,
      // El entorno se pasa por nombre (`--setenv=NOMBRE` lo toma de este proceso): los valores no van en la línea de comandos.
      ...Object.keys(env).sort().map((name) => `--setenv=${name}`), node, ...args] };
}

/**
 * Arranca \`nilo <niloArgs>\` desacoplado de quien llama (B1, 21.5.0): el
 * supervisor de un run externo y, desde 21.6.0, el de la sesión desatendida.
 * Dónde vive lo decide \`detachPlan\`; si la unidad no arranca, falla con su
 * motivo y no se intenta por otro camino. Resuelve cuando quedó arrancado.
 */
export function detachNilo(niloArgs, log, env = process.env, { unit = null, platform = process.platform, run = systemRun } = {}) {
  const { [DETACHED_UNIT_ENV]: inherited, ...base } = env;
  const plan = detachPlan({ platform, userManager: Boolean(unit) && userManagerAvailable({ platform, env: base, run }), unit, log,
    args: [NILO_BIN, ...niloArgs], env: { ...base, [DETACHED_UNIT_ENV]: unit } });
  if (plan.kind === "systemd") {
    const result = run(plan.command, plan.args, { env: { ...base, [DETACHED_UNIT_ENV]: unit } });
    if (result.code !== 0) return Promise.reject(new Error(`systemd-run --user no arrancó la unidad ${unit} (salió con ${result.code}: ${String(result.stderr || result.stdout).trim().slice(0, 300)})`));
    return Promise.resolve({ unit });
  }
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", DETACH, JSON.stringify([log, NILO_BIN, ...niloArgs])], { env: base, detached: true, windowsHide: true, stdio: "ignore" });
    child.on("error", reject);
    child.on("exit", (code, signal) => (code === 0 ? resolve({ unit: null }) : reject(new Error(`el proceso que lo desacopla salió con ${code ?? signal}`))));
  });
}

/** El supervisor se nombra con la unidad en que vive, si vive en una: \`status\` y la limpieza la nombran. */
export const runnerOf = (env = process.env) => ({ pid: process.pid, host: hostname(), ...(env[DETACHED_UNIT_ENV] ? { unit: env[DETACHED_UNIT_ENV] } : {}) });

/** Arranca \`nilo external:supervise\` para el run, fuera del árbol de quien llama (B1, 21.5.0) y, con systemd, en su unidad (U1, 22.4.1). */
export function detachSupervisor(root, runId, env = process.env, options = {}) {
  return detachNilo(["external:supervise", "--run", runId, "--project", root], join(externalRunDirectory(root, runId), "supervisor.log"), env,
    { unit: `nilo-external-${runId}`, ...options });
}

/**
 * \`nilo external:supervise --run ID\` (B1, 21.5.0, interno): el dueño de la
 * vida de un run. Se nombra en \`runner\`, late, corre la CLI con su límite y
 * cierra el run (\`closeExternalRun\`). Todo lo que necesita está en el
 * registro: el comando, su cwd, la tarea y el límite. No devuelve el informe a
 * nadie: queda en el registro.
 */
export async function superviseExternalRun({ project = ".", runId, env = process.env } = {}) {
  const root = await resolveProject(project);
  const run = await readExternalRun(root, runId);
  if (run.status !== "RUNNING" || run.runner) throw new Error(`EXTERNAL-RUN-SUPERVISED: el run ${runId} ${run.runner ? `ya tiene supervisor (pid ${run.runner.pid})` : `terminó ${run.status}`}`);
  // La cuenta se aplica aquí, al arrancar la CLI (MC2, 1.7.3), y el run queda con la que de verdad abrió.
  const own = await accountEnvironment(run.provider, run.account ?? undefined, env);
  const record = { ...run, account: own.account, runner: runnerOf(env), heartbeat_at: new Date().toISOString() };
  await writeExternalRun(root, record);
  const supervisor = superviseProcess(record, { persist: (snapshot) => writeExternalRun(root, snapshot) });
  const [command, ...args] = run.command;
  const output = join(root, run.out);
  // Un run de rol (E2, 22.5.0) trabaja la unit como su subagente: su tarea es el launch_prompt y sus hooks lo reconocen por su agent_id.
  const roleEnv = run.role_run ? { [ROLE_AGENT_ENV]: run.role_run.agent_id } : {};
  const started = Date.now();
  const launch = (parameters, input) => runCli(command, parameters, { cwd: join(root, run.cwd), env: { ...own.env, [EXTERNAL_ENV]: runId, ...roleEnv }, input,
    timeoutMs: Math.max(1_000, run.timeout_minutes * 60_000 - (Date.now() - started)), onSpawn: (child) => supervisor.attach(child) });
  const result = await launch(args, run.role_run ? run.task : externalPrompt({ provider: run.provider, initiative: run.initiative_id, root, access: run.access, output, task: run.task, unconfined: Boolean(run.unconfined) }));
  // Por aquí no pasa el hook que para a un subagente: al rol que acaba sin entregar se le reanuda, una sola vez (FE2, 1.7.4).
  const reminder = await deliveryReminder(root, run, result);
  const last = reminder ? await launch(reminder.args, reminder.message) : result;
  return closeExternalRun(root, await supervisor.stop(), last, { env: own.env, ...(reminder ? { before: result } : {}) });
}

/** Con qué se reanuda un run de rol que terminó bien con su entrega escrita y sin registrar; null si no es el caso. */
async function deliveryReminder(root, run, result) {
  const agent = externalAgent(run.provider);
  if (!run.role_run || !agent.roleRuns?.resume || result.code !== 0 || result.error || result.timedOut) return null;
  const structured = parseStructured(agent.output?.format ?? null, result.stdout);
  const session = structured?.session_id ?? run.provider_session;
  if (!session || structured?.completed === false) return null;
  const { pendingDelivery } = await import("#execution/pending-delivery");
  // Mirarlo es una ayuda: si falla, el run termina como lo que es.
  const pending = await pendingDelivery({ project: root, owner: run.role_run.agent_id }).catch(() => null);
  if (!pending) return null;
  const launch = profileLaunch(run.provider, { model: run.profile?.model, effort: run.profile?.effort });
  return { message: pending.message, args: [...agent.roleRuns.resume({ session, settings: relativeToRoot(root, join(externalRunDirectory(root, run.run_id), "settings.json")),
    restricted: run.confinement === "cli-sandbox", walled: run.confinement === CHAT_WALL, role: run.role_run.role }), ...launch.args] };
}

/** El tope de tiempo de un run de rol: lo que una unit puede tardar sin que nadie la vigile. */
const ROLE_RUN_MINUTES = 120;

/**
 * Arranca el run de un rol en la otra CLI (E2, 22.5.0): la delegación ya está
 * escrita y su ejecutor es `external-cli`. El run corre en la raíz del proyecto,
 * con el modelo y el esfuerzo del perfil para ese proveedor y el launch_prompt
 * del rol como tarea: reclama, pide su brief, trabaja y entrega como un
 * subagente, y la protección de Nilo (gate, guarda de Git, claim, credenciales)
 * lo trata como tal (`ROLE_AGENT_ENV`). Un run anterior de esa delegación que se
 * cortó con su sesión del proveedor se reanuda en vez de rehacerse (K4).
 */
export async function startRoleRun(root, delegation, { provider, roleProfile, env = process.env, supervise = detachSupervisor } = {}) {
  const agent = externalAgent(provider);
  if (!agent.roleRuns?.verified) throw new Error(`ROLE-RUN-UNSUPPORTED: ${agent.name} no ejecuta roles: ${agent.roleRuns?.why ?? "su invocación de rol no está contrastada"}`);
  // La cuenta que eligió el reparto (MC6, 1.7.3). La conversación cortada es de su cuenta: otra no la puede reanudar.
  const account = delegation.executor?.account ?? await providerAccount(root, provider, { env });
  const previous = (await listExternalRuns(root)).filter((run) => run.role_run?.delegation_id === delegation.delegation_id && run.provider === provider
    && (run.account ?? account) === account
    && run.status === "INTERRUPTED" && run.provider_session).at(-1) ?? null;
  const runId = newExternalRunId();
  const runDirectory = externalRunDirectory(root, runId);
  await mkdir(join(runDirectory, "out"), { recursive: true });
  const launch = profileLaunch(provider, { model: roleProfile.model, effort: roleProfile.thinking });
  const settings = join(runDirectory, "settings.json");
  await writeFile(settings, `${JSON.stringify(launch.settings, null, 2)}\n`, "utf8");
  const session = previous?.provider_session ?? (agent.output?.session === "assigned" ? randomUUID() : null);
  const build = previous ? agent.roleRuns.resume : agent.roleRuns.args;
  // El aislamiento del run (K3, 22.8.0): el que el propietario configuró en su CLI, o el sandbox si el proyecto lo pide.
  const { restricted, ...confinement } = await roleConfinement(root, agent.name);
  const args = [...build({ session, settings: relativeToRoot(root, settings), restricted, walled: confinement.confinement === CHAT_WALL, role: delegation.to_role }), ...launch.args];
  const unsafe = args.find((value) => !SAFE_ARGUMENT.test(value));
  if (unsafe !== undefined) throw new Error(`EXTERNAL-ARGUMENT-UNSAFE: ${JSON.stringify(unsafe)} no puede ir en la línea de comandos de ${agent.command}`);
  const now = new Date().toISOString();
  const record = { schema_version: "1.0.0", run_id: runId, session_id: delegation.session_id, initiative_id: delegation.initiative_id ?? null,
    ...(delegation.work_item_id ? { work_item_id: delegation.work_item_id } : {}), provider, account,
    verified_with: agent.roleRuns.verified, access: "role", ...confinement,
    role_run: { delegation_id: delegation.delegation_id, role: delegation.to_role, agent_id: delegation.agent_id },
    profile: { name: roleProfile.profile, model: launch.model, effort: launch.effort, applied: launch.applied },
    ...(previous ? { resumed_from: previous.run_id } : {}), out: relativeToRoot(root, join(runDirectory, "out")), ...(session ? { provider_session: session } : {}),
    command: [agent.command, ...args], cwd: ".", timeout_minutes: ROLE_RUN_MINUTES, task: delegation.launch_prompt,
    // Sin `delivered_at`: su resultado llega por su delegación, no por un informe que leer (RD1, 1.6.0).
    status: "RUNNING", started_at: now, runner: null, heartbeat_at: now };
  Object.assign(record, await writeExternalRun(root, record));
  try {
    await supervise(root, runId, env);
  } catch (error) {
    await writeExternalRun(root, { ...record, status: "FAILED", error: `no arrancó su supervisor: ${error.message}`, finished_at: new Date().toISOString() });
    throw new Error(`EXTERNAL-SUPERVISOR-FAILED: el run ${runId} del ${delegation.to_role} no arrancó su supervisor (${error.message})`);
  }
  return { run_id: runId, provider, ...confinement, ...(previous ? { resumed_from: previous.run_id } : {}), status_command: `nilo external:status --run ${runId} --wait` };
}

/** Cada cuánto relee el registro quien espera un run. */
const WAIT_INTERVAL_MS = 250;

/**
 * Espera a que el run llegue a un estado final leyendo su registro (B1,
 * 21.5.0): quien espera no es el run, y si muere, el run sigue. Un supervisor
 * que deja de latir lo marca \`markStaleRuns\` como a cualquier otro.
 */
export async function waitExternalRun(root, runId, { detectedBy, intervalMs = WAIT_INTERVAL_MS } = {}) {
  for (;;) {
    await markStaleRuns(root, { detectedBy });
    const run = await readExternalRun(root, runId);
    if (run.status !== "RUNNING") return run;
    await new Promise((done) => setTimeout(done, intervalMs));
  }
}

/** Entrega el informe de un run terminado: lo devuelve y fija \`delivered_at\` si faltaba (B1, 21.5.0). */
export async function deliverExternalRun(root, run) {
  const delivered = undelivered(run) ? await writeExternalRun(root, { ...run, delivered_at: new Date().toISOString() }) : run;
  return externalRunReport(root, delivered);
}

/**
 * `nilo external:status` (V1, 21.5.0): en qué está un run, leído de su
 * registro y no de la tabla de procesos. Con `--run`, el run vivo con su latido
 * y su límite, o el informe del terminado, que así queda entregado; con `--id`
 * o `--initiative` (o sin filtro), el resumen de cada run. `--wait` espera a un
 * estado final sin ser el run: si quien espera muere, el run sigue.
 */
export async function externalRunStatus({ project = ".", run: runId, id, initiative, wait = false } = {}) {
  const root = await resolveProject(project);
  if ([runId, id, initiative].filter((value) => value !== undefined).length > 1) {
    throw new Error("EXTERNAL-STATUS-FILTER: --run, --id o --initiative, sólo uno");
  }
  const detectedBy = "external:status";
  if (runId !== undefined) {
    await markStaleRuns(root, { detectedBy });
    const run = wait ? await waitExternalRun(root, runId, { detectedBy }) : await readExternalRun(root, runId);
    if (run.status !== "RUNNING") return deliverExternalRun(root, run);
    return { ...await externalRunSummary(root, run), heartbeat_at: run.heartbeat_at ?? null, runner: run.runner ?? null,
      status_command: `nilo external:status --run ${run.run_id} --wait`,
      why: "sigue vivo: lo dice el latido de su supervisor en el registro. Espéralo con status_command; su informe llega al terminar." };
  }
  const filter = { ...(id !== undefined ? { unit: id } : {}), ...(initiative !== undefined ? { initiative } : {}) };
  for (;;) {
    await markStaleRuns(root, { detectedBy });
    const runs = await listExternalRuns(root, filter);
    if (wait && runs.some((run) => run.status === "RUNNING")) { await new Promise((done) => setTimeout(done, WAIT_INTERVAL_MS)); continue; }
    return { runs: await Promise.all(runs.map(async (run) => ({ ...await externalRunSummary(root, run),
      ...(run.status === "RUNNING" ? { status_command: `nilo external:status --run ${run.run_id} --wait` } : undelivered(run) ? { review: `nilo external:status --run ${run.run_id}` } : {}) }))) };
  }
}

/**
 * Por qué terminó una CLI que lanzó Nilo, y hasta cuándo si agotó el cupo (MC1,
 * 1.7.3): el dato que deja en su registro manda sobre la hora de su mensaje. Es
 * la misma lectura para un run y para una sesión desatendida.
 */
export async function runEnding(agent, { access, result, structured, produced = [], env = process.env, now = Date.now() }) {
  const zone = agent.limits?.clock === "local" ? Intl.DateTimeFormat().resolvedOptions().timeZone : null;
  const ending = classifyEnding({ access, result, structured, patterns: agent.endings?.patterns, produced, zone, now });
  if (ending.status !== "EXHAUSTED" || agent.limits?.log !== "codex-rollout" || !structured?.session_id) return ending;
  const until = exhaustedUntil(codexRateLimits(await readCodexRollout(structured.session_id, env)), now);
  return until ? { ...ending, resets_at: until } : ending;
}

/** Donde una CLI deja su último mensaje en un fichero (`-o`); null si lo da de otra forma. */
const lastMessagePath = (root, run) => (externalAgent(run.provider).lastMessage === "file" ? join(externalRunDirectory(root, run.run_id), "last-message.md") : null);

/**
 * El cierre de un run (R1, 21.5.0): con el registro y el resultado de la CLI,
 * deja sus logs, decide por qué terminó (K1, 21.3.0), lo que produjo y la pausa
 * del proveedor, y escribe el final. Todo lo que dice el informe del run queda
 * en el registro y en su directorio: lo lee `externalRunReport`, en el proceso
 * que sea.
 */
export async function closeExternalRun(root, run, result, { env = process.env, before = null } = {}) {
  const agent = externalAgent(run.provider);
  const runDirectory = externalRunDirectory(root, run.run_id);
  await writeFile(join(runDirectory, "stdout.log"), result.stdout, "utf8");
  await writeFile(join(runDirectory, "stderr.log"), result.stderr, "utf8");
  // Lo que dijo antes de recordarle que entregara (FE2, 1.7.4).
  if (before) for (const stream of ["stdout", "stderr"]) await writeFile(join(runDirectory, `${stream}-before-reminder.log`), before[stream], "utf8");
  // Por qué terminó (K1, 21.3.0): la salida estructurada, el código de salida y, al final, los patrones del catálogo.
  const structured = parseStructured(agent.output?.format ?? null, result.stdout);
  const ownFile = lastMessagePath(root, run);
  const fromFile = ownFile ? await readFile(ownFile, "utf8").catch(() => null) : null;
  const lastMessage = (fromFile ?? structured?.last_message ?? (agent.output ? "" : result.stdout)).trim();
  const produced = await producedFiles(root, run.out);
  const ending = await runEnding(agent, { access: run.access, result, structured, produced, env });
  const completed = ending.status === "COMPLETED";
  // El mensaje entero queda en su fichero: last-message.md con -o, o el que Nilo escribe del resultado estructurado.
  const messageFile = ownFile ?? (structured ? join(runDirectory, "last-message.md") : null);
  if (messageFile && fromFile === null) await writeFile(messageFile, lastMessage, "utf8");
  const finished = { ...run, status: ending.status, exit_code: result.code, error: result.error ?? null, finished_at: new Date().toISOString(),
    provider_session: structured?.session_id ?? run.provider_session ?? null,
    ...(ending.message ? { ending_message: ending.message } : {}), ...(ending.resets_at !== undefined ? { resets_at: ending.resets_at } : {}),
    last_message_file: messageFile ? relativeToRoot(root, messageFile) : null, produced, ...(!completed && produced.length ? { partial: true } : {}),
    ...(before ? { delivery_reminded: true } : {}) };
  const paused = await recordProviderEnding(root, finished);
  const closed = await writeExternalRun(root, { ...finished, ...(paused ? { provider_paused: paused } : {}) });
  // Su uso va al registro de consumo (F2, 22.1.0), con el adaptador de su formato: el registro del run ya está escrito.
  await recordUsage(root, { source: "external-run", provider: run.provider, account: run.account ?? null, run_id: run.run_id, session_id: null,
    orchestrator_session: run.session_id ?? null, initiative: run.initiative_id ?? null, unit: run.work_item_id ?? null, capability: run.capability ?? null,
    role: run.role_run?.role ?? null, ...(run.role_run ? { delegation_id: run.role_run.delegation_id, agent_id: run.role_run.agent_id } : {}),
    profile: run.profile?.name ?? null, effort: run.profile?.effort ?? null, executor: `${run.provider}:${run.role_run ? "external-cli" : "capability"}`,
    ...runUsage(agent, run, closed, [before?.stdout, result.stdout]) });
  return closed;
}

/** Lo que gastó un run según su salida, con su final y su duración (la que informa el proveedor o, sin ella, la del run). */
function runUsage(agent, run, closed, outputs) {
  const { duration_ms: reported, ...measured } = outputs.filter((stdout) => stdout !== undefined)
    .map((stdout) => outputUsage(agent.output, agent.name, stdout)).reduce(joinUsage);
  const elapsed = Date.parse(closed.finished_at) - Date.parse(run.started_at);
  return { ...measured, duration_ms: reported ?? (Number.isFinite(elapsed) ? elapsed : null), ending: closed.status, started_at: run.started_at ?? null,
    ...(run.resumed_from ? { resumed_from: run.resumed_from } : {}) };
}

/**
 * Qué autorizó un run, según su forma (ES1, 1.4.1): el de tarea, la pregunta de
 * consentimiento de su initiative; el de rol (`role_run`), la delegación que lo
 * lanzó, que no pasa por consentimiento. El informe suponía la forma de tarea.
 */
function externalRunAuthorization(run) {
  return run.role_run ? { delegation_id: run.role_run.delegation_id } : { consent_question: run.consent.question_id };
}

/**
 * El informe de un run terminado, leído sólo de su registro y su directorio
 * (R1, 21.5.0): lo que dijo, lo producido, por qué no entregó y qué hacer.
 */
export async function externalRunReport(root, run) {
  const agent = externalAgent(run.provider);
  const runDirectory = externalRunDirectory(root, run.run_id);
  const read = (path) => readFile(join(root, path), "utf8").catch(() => "");
  const stdoutLog = relativeToRoot(root, join(runDirectory, "stdout.log"));
  const lastMessage = (run.last_message_file ? await read(run.last_message_file) : agent.output ? "" : await read(stdoutLog)).trim();
  const completed = run.status === "COMPLETED";
  const out = `${run.out}/`;
  const why = endingWhy(agent, { status: run.status, limit: run.timeout_minutes, out, result: { code: run.exit_code, error: run.error },
    ending: { message: run.ending_message, resets_at: run.resets_at } });
  const paused = run.provider_paused ?? null;
  return {
    run_id: run.run_id, status: run.status, provider: run.provider, initiative_id: run.initiative_id, ...(run.work_item_id ? { work_item_id: run.work_item_id } : {}),
    ...(run.resumed_from ? { resumed_from: run.resumed_from } : {}), ...externalRunAuthorization(run), access: run.access, confinement: run.confinement,
    exit_code: run.exit_code, ...(why ? { why, stderr_tail: tail(await read(relativeToRoot(root, join(runDirectory, "stderr.log"))), 15) } : {}),
    last_message: lastMessage.length > RETURNED_MESSAGE_CHARS ? `${lastMessage.slice(0, RETURNED_MESSAGE_CHARS)}\n[… recortado: entero en ${run.last_message_file ?? stdoutLog}]` : lastMessage,
    produced: run.produced ?? [], ...(run.partial ? { partial: true } : {}), ...(run.provider_session ? { provider_session: run.provider_session } : {}),
    ...(run.resets_at ? { resets_at: run.resets_at } : {}), run: relativeToRoot(root, externalRunPath(root, run.run_id)),
    ...(paused ? { provider_paused: { ...paused, why: describePause(agent, paused) } } : {}),
    review: completed
      ? `${agent.name} terminó con código 0: eso dice que la CLI acabó, no que la tarea saliera. Lee last_message, que es su informe, antes de usar nada; si dice que no pudo, el run no sirve aunque esté COMPLETED.`
      : `El run no entregó. Lee why, stderr_tail y last_message, que suele decir qué se lo impidió, antes de volver a encargarlo.`,
    ...(completed ? { integrate: run.access === "write"
      ? `Lo que produjo está en ${out}. Revísalo; llevarlo al proyecto es trabajo de una unit (claim, reserva y auditoría), no lo copies desde la sesión.`
      : "Es una respuesta de lectura: úsala como insumo; lo que cambie el proyecto lo hace una unit." } : {}),
    ...(run.unconfined ? { note: `${agent.name} corrió sin aislamiento, con la autorización ${run.unconfined.question_id}: revisa que no cambió nada fuera de lo pedido.` } : {}),
    ...(run.confinement === "instructed" ? { note: `${agent.name} no confina la escritura por sí mismo: se le instruyó; revisa que no cambió nada fuera de lo pedido.` } : {}),
  };
}
