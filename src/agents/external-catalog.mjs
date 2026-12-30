import { EXTERNAL_CAPABILITIES } from "#agents/external-capabilities";
import { walledPermissions } from "#chat/walled-rules";
import { t } from "#core/texts";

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
 * - `roleRuns.settings` (ME1, 1.8.2): los ajustes con que corre todo rol; Claude lleva apagada su memoria
 *   automática, porque la del proyecto ya va en el encargo. `walled` (EN7, 1.8.4): los que se añaden dentro del encierro
 *   del chat, donde el límite es el muro y nadie puede aprobar nada; Codex lo recibe en sus argumentos.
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
  strengths: t`modelos de ${vendor}: ${capabilities.map((capability) => EXTERNAL_CAPABILITIES[capability].label).join("; ")}` });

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
      settings: Object.freeze({ autoMemoryEnabled: false }), walled: Object.freeze({ permissions: walledPermissions() }),
      args: ({ session, settings }) => ["-p", "--output-format", "json", "--permission-mode", "acceptEdits", "--session-id", session, "--settings", settings],
      resume: ({ session, settings }) => ["-p", "--output-format", "json", "--permission-mode", "acceptEdits", "--resume", session, "--settings", settings] }),
    // Una pregunta suelta de Nilo, sin proyecto ni sesión que guardar (ME7, 1.8.2).
    question: Object.freeze({ args: ({ model }) => ["-p", "--output-format", "json", "--permission-mode", "dontAsk", "--strict-mcp-config", "--no-session-persistence", ...model] }),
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
    // Una pregunta suelta de Nilo, sin proyecto y sin poder escribir (ME7, 1.8.2).
    question: Object.freeze({ args: ({ model }) => ["exec", "--skip-git-repo-check", "--color", "never", "--json", "--sandbox", "read-only", ...model, "-"] }),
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
    roleRuns: Object.freeze({ verified: null, protection: Object.freeze([]), why: t("la invocación de Gemini no está contrastada") }),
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

/** Los proveedores que tienen una capacidad, en el orden del catálogo. */
export const providersWith = (capability) => EXTERNAL_PROVIDERS.filter((provider) => EXTERNAL_AGENTS[provider].capabilities.includes(capability));

/** ¿La tiene el proveedor (el de la sesión, con sus subagentes)? */
export const providerHas = (provider, capability) => Boolean(provider && Object.hasOwn(EXTERNAL_AGENTS, provider)
  && EXTERNAL_AGENTS[provider].capabilities.includes(capability));

/** Los finales de un run que se cortó a medio trabajo: los que se reanudan desde la sesión del proveedor (K4, 21.3.0). */
export const CUT_ENDINGS = Object.freeze(["INTERRUPTED", "TIMED_OUT", "EXHAUSTED", "AUTH", "UNAVAILABLE"]);

export function externalAgent(provider) {
  const agent = Object.hasOwn(EXTERNAL_AGENTS, provider) ? EXTERNAL_AGENTS[provider] : null;
  if (!agent) throw new Error(t`EXTERNAL-AGENT-UNKNOWN: ${provider} no es un agente externo de Nilo (${EXTERNAL_PROVIDERS.join(", ")})`);
  return agent;
}
