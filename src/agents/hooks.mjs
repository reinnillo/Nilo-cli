import { mkdir, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import { p, t } from "#core/texts";
import { DELICATE_FILTER, SECRET_READ_RULES } from "#governance/delicate-actions";
import { PROTECTION_COMMANDS, changingProtection } from "#governance/host-protection";
import { dirname, join, relative } from "node:path";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { cliEntry } from "#core/cli-entry";
import { readJson, writeJsonAtomic } from "#core/json";
import { mergeGitignore } from "#core/files";
import { withLock } from "#core/lock";
import { VERSION } from "#core/version";
import { CODEX_RULES, codexRules, currentCodexRules } from "#agents/codex-rules";
import { CODEX_SETTINGS, codexSettingValues, codexWrites, hasNiloSettings, withCodexSettings } from "#agents/codex-config";
import { DELEGATE_ROLE_IDS, EXTERNAL_ENV, RETIRED_ROLE_IDS, ROLE_AGENT_ENV, providerRoleProfile } from "#agents/roles";
import { nativeProfilePath, nativeProfilesPlan, removeNativeProfiles, syncNativeProfiles } from "#agents/native-profiles";
import { MEMORY_DIRECTORY, MEMORY_INDEX, markMovedMemory } from "#knowledge/memory";
import { HOOKS_FROM_ENV, originalAlive, relocatedFrom, thisMachine } from "#agents/relocation";
import { memorySettings, pointsToProjectMemory } from "#agents/native-memory";
import { projectModelProfile } from "#agents/model-profile";
import { REMOTE_SHELL_DENY } from "#autonomy/machine";
import { SHELL_MATCHER, shellRules } from "#agents/shell-tools";


/**
 * Reanclaje del agente por construcción, en vez de por memoria.
 *
 * El orchestrator perdía el hilo en sesiones largas y sobre todo al compactar:
 * el estado del proyecto vivía en su contexto, y el contexto se degrada. Leer
 * más documentación no lo arregla, porque el problema no es que falten reglas
 * sino saber en qué punto del flujo está.
 *
 * Estos hooks hacen que el proveedor recalcule `nilo next` y lo reinyecte al
 * abrir sesión —lo que incluye después de un `/clear`— y en cada turno. Así el
 * agente deja de depender de lo que recuerde.
 *
 * Desde 6.0.0 la integración está activa por defecto: `init` la instala y
 * `upgrade` la activa, en la configuración local de esta máquina
 * (`.claude/settings.local.json`), y `nilo agents:integration --remove` la
 * quita. Lo ajeno de `.claude` se conserva siempre.
 */

// El marcador tiene que reconocer la ruta tal como quedó escrita, y en Windows
// eso lleva `\`. Compararla con `/` hacía que un segundo sync no reconociera su
// propio hook y acumulara una copia por ejecución.
const GH_ORDER = "(?:^|[\\s;&|(])gh\\s";
const CONCERNS = `\\bgit\\b[^;&|]*\\b(?:commit|push)\\b|${GH_ORDER}|${DELICATE_FILTER}`;
/** Y en el run de un agente, también el Git que muta y quitarse sus protecciones. */
const AGENT_CONCERNS = `\\bgit\\b|${CONCERNS}|\\b(${PROTECTION_COMMANDS.join("|")})\\b`;
/** Una orden de Nilo: el binario o la ruta a su programa. */
const NILO_ORDER = "\\bnilo(?:\\.mjs|\\.cmd)?\\b";
/** Lo que toda sesión de Nilo tiene negado: trabajar sobre otra máquina (X1, 22.0.0) y abrir claves de producción (PX1, 1.8.0). */
export const NILO_DENY = Object.freeze([...REMOTE_SHELL_DENY, ...SECRET_READ_RULES]);
/** La que pusieron versiones anteriores y ya cubre `*.key` (SE1, 1.8.5): se quita con las de Nilo. */
const RETIRED_DENY = "Read(**/sesion.key)";
const MARKER = /[\\/]hooks[\\/](?:claude-(?:context-hook|write-gate|git-guard|index-hook|relay-hook|autonomy-hook|subagent-hook|claim-hook|memory-hook|request-hook|page-hook|session-hook|credential-hook|usage-hook|failure-hook)|codex-(?:relay|autonomy|session|usage|after|permission|subagent)-hook|codex-tool-gate|context-gate)\.mjs/i;

/**
 * Qué se reancla y qué se vigila.
 *
 * `SessionStart` cubre también el `/clear` y la conversación recién compactada, y
 * `PreCompact` pide que el resumen guarde lo que Nilo no tiene. `PreToolUse` sobre las
 * herramientas de escritura consulta el write_set en el momento del edit, no
 * después. El matcher de PreCompact acepta "manual"/"auto": sin matcher aplica a
 * los dos, que es lo que se quiere.
 *
 * Es el único modelo de los hooks de Nilo: cada entrada dice qué proveedores la
 * instalan, y el escritor de cada proveedor arma su documento desde aquí.
 */
const CLAUDE = Object.freeze(["claude"]);
const CODEX = Object.freeze(["codex"]);
const BOTH = Object.freeze(["claude", "codex"]);
const HOOKS = Object.freeze([
  // La sesión del orchestrator (S1, 14.0.0): la abre el hook con su session_id, sin session:start.
  { event: "SessionStart", handler: "session", providers: CLAUDE },
  { event: "SessionStart", handler: "codexSession", providers: CODEX },
  // El estado, en los dos (HK1, 1.8.6): hasta 1.8.5 Codex abría con su sesión y la memoria, y pedía el paso a mano.
  { event: "SessionStart", handler: "context", providers: BOTH },
  { event: "UserPromptSubmit", handler: "context", providers: BOTH },
  { event: "PreCompact", handler: "context", providers: CLAUDE },
  { event: "PreToolUse", handler: "write", matcher: "Edit|Write|NotebookEdit", providers: CLAUDE },
  // La misma protección en Codex (K2, 22.8.0): sus ediciones (apply_patch) por el gate de reservas y su shell por la guarda
  // de Git, con la política de `#agents/tool-policy`. Donde Codex lo admite, el mismo hook completa las credenciales y le
  // deja la pregunta de una orden delicada a Codex (CD2, 1.8.6): un solo proceso por orden.
  { event: "PreToolUse", handler: "codexTool", matcher: "apply_patch|Bash", providers: CODEX },
  // Lo que el propietario ya contestó no se le pregunta otra vez (CD2, 1.8.6). Nunca contesta por él.
  { event: "PermissionRequest", handler: "codexPermission", matcher: "Bash", providers: CODEX },
  // Credenciales resueltas (S2, 14.0.0): completa las de un comando de Nilo desde el claim del agent_id.
  // La shell es Bash o, en Windows sin Git Bash, PowerShell (1.3.0): cada guarda ve las dos.
  { event: "PreToolUse", handler: "credentials", matcher: SHELL_MATCHER, providers: CLAUDE },
  // Identidad Git (G3): antes de git commit, git push y gh.
  { event: "PreToolUse", handler: "git", matcher: SHELL_MATCHER, providers: CLAUDE },
  // Reservas (9.0.0): el claim que un subagente toma con `nilo claim` se liga a su agent_id. En Codex (RS1, 1.3.0) lo hace el
  // único hook de después de cada herramienta (HK3, 1.8.6): cada proceso más lo espera el agente en cada orden.
  { event: "PostToolUse", handler: "claim", matcher: SHELL_MATCHER, providers: CLAUDE },
  // La nota que Claude guarda con sus herramientas en la memoria del proyecto (ME1, 1.8.2): el gate la comprobó antes; aquí
  // Nilo la hace suya y rehace el índice.
  { event: "PostToolUse", handler: "memory", matcher: "Edit|Write", providers: CLAUDE },
  // El manual llega solo al ejecutar una orden o tocar un fichero (ME5, 1.8.2). Lo que dan estos dos eventos entra con el
  // resultado de la herramienta; en Codex va tras ella porque hasta 0.159 su PreToolUse sólo sabía denegar.
  { event: "PreToolUse", handler: "page", matcher: `${SHELL_MATCHER}|Edit|Write|NotebookEdit|Read`, providers: CLAUDE },
  // Y, si el encierro de Codex frenó a git, cómo pedir permiso (CD3, 1.8.6).
  { event: "PostToolUse", handler: "codexAfter", matcher: "apply_patch|Bash", providers: CODEX },
  // Cuando un subagente devuelve (S2, 9.0.0): el estado que cambió mientras trabajaba
  // llega al orchestrator a mitad del turno. Es el único evento que inyecta en la
  // sesión padre al volver un subagente: el contexto de SubagentStop va al subagente.
  { event: "PostToolUse", handler: "context", matcher: "Agent|Task", providers: CLAUDE },
  // Autonomía (A2): presencia del propietario y la decisión de seguir al terminar
  // cada turno. Sin relevo desde 15.0.0 (C2): el mismo hook en los dos proveedores.
  { event: "UserPromptSubmit", handler: "autonomy", providers: CLAUDE },
  { event: "Stop", handler: "autonomy", providers: CLAUDE },
  { event: "UserPromptSubmit", handler: "codexAutonomy", providers: CODEX },
  { event: "Stop", handler: "codexAutonomy", providers: CODEX },
  // Quien termina suelta el mando (U4, 22.4.1): wake no espera a que caduque.
  { event: "SessionEnd", handler: "autonomy", providers: CLAUDE },
  { event: "SessionEnd", handler: "codexAutonomy", providers: CODEX },
  // Consumo de la sesión principal (F1, 22.1.0): al terminar cada turno, su medición va al registro de consumo.
  { event: "Stop", handler: "usage", providers: CLAUDE },
  { event: "Stop", handler: "codexUsage", providers: CODEX },
  // El turno que termina en error (MC3, 1.7.3): si es el cupo, se anota en su cuenta. Codex no tiene este evento: lo dice su registro al terminar el turno (usage).
  { event: "StopFailure", handler: "failure", providers: CLAUDE },
  // Subagentes (S1, SL1): cada uno se registra vivo al arrancar, deja sus métricas
  // al terminar y sale del registro. Abrir, reanudar o compactar la sesión conserva
  // el registro (C3, 21.0.0): la falta de un evento no prueba que un agente terminó.
  { event: "SubagentStart", handler: "subagent", providers: CLAUDE },
  { event: "SubagentStop", handler: "subagent", providers: CLAUDE },
  { event: "SessionStart", handler: "subagent", providers: CLAUDE },
  // Los que Codex abre por su cuenta (HK2, 1.8.6): el aviso trae el id de verdad y, al terminar, su registro.
  { event: "SubagentStart", handler: "codexSubagent", providers: CODEX },
  { event: "SubagentStop", handler: "codexSubagent", providers: CODEX },
]);

/** Los hooks que instala un proveedor, en el orden del modelo. */
export const hooksFor = (provider) => HOOKS.filter((entry) => entry.providers.includes(provider));

/**
 * Los eventos de hook que cada host define (C4, 21.0.0): la única tabla contra la
 * que se comprueba el modelo de arriba, para no instalar un evento que el host no
 * conoce ni suponer que Codex tiene los de Claude. Los de Codex se contrastaron
 * con el binario de Codex CLI `verified`; otra versión puede diferir. Que el host
 * defina un evento no dice que Nilo lo use: lo que no instala no es garantía.
 *
 * `max_timeout` (CX1, 1.7.1) es lo máximo, en segundos, que el host deja a los hooks
 * de un evento: por encima lo recorta y avisa al abrir. Un evento que no está no
 * tiene máximo conocido.
 */
export const HOST_EVENTS = Object.freeze({
  claude: Object.freeze({ verified: null, source: t("documentación de hooks de Claude Code"),
    events: Object.freeze(["SessionStart", "UserPromptSubmit", "PreToolUse", "PermissionRequest", "PostToolUse", "PreCompact",
      "SubagentStart", "SubagentStop", "Stop", "StopFailure", "SessionEnd", "Notification"]) }),
  codex: Object.freeze({ verified: "0.159.0", source: t("eventos y validaciones del binario de Codex CLI 0.159.0 (Windows)"),
    events: Object.freeze(["SessionStart", "UserPromptSubmit", "PreToolUse", "PermissionRequest", "PostToolUse", "PreCompact", "PostCompact",
      "SubagentStart", "SubagentStop", "Stop", "SessionEnd", "Interrupt"]),
    max_timeout: Object.freeze({ verified: "0.180.0", source: t("SESSION_END_MAX_TIMEOUT_SEC del código de Codex CLI 0.180.0"),
      seconds: Object.freeze({ SessionEnd: 3, Interrupt: 3 }) }) }),
});

/**
 * Las garantías que dependen de un hook (C3 y C4, 21.0.0). Salen del mismo modelo
 * de hooks: un proveedor sin el hook no tiene la garantía, y no se presenta como
 * si la tuviera. Tenerlo instalado tampoco prueba que el host lo ejecute
 * (confianza, aprobación, versión). Cada garantía nombra los handlers que la dan.
 */
const HOOK_GUARANTEES = Object.freeze({
  session: { handlers: ["session", "codexSession"], description: t("sesión del orchestrator abierta con el session_id del host") },
  context: { handlers: ["context"], description: t("reanclaje de next al abrir, tras compactar y en cada turno; en Claude Code, también al volver un subagente") },
  autonomy: { handlers: ["autonomy", "codexAutonomy"], description: t("presencia del propietario, decisión de seguir al terminar el turno y el mando que se suelta al cerrar la sesión") },
  subagent: { handlers: ["subagent", "codexSubagent"], description: t("registro de subagentes vivos y sus métricas") },
  usage: { handlers: ["usage", "codexUsage"], description: t("consumo de la sesión principal en el registro de consumo, al terminar cada turno") },
  limit: { handlers: ["failure", "codexUsage"], description: t("cupo agotado de la sesión anotado en su cuenta, con la hora a la que vuelve") },
  claim: { handlers: ["claim", "codexAfter"], description: t("claim ligado al agent_id del subagente que lo toma") },
  memory: { handlers: ["memory"], description: t("la nota que el agente guarda con sus herramientas pasa a la memoria del proyecto") },
  manual: { handlers: ["page", "codexAfter"], description: t("páginas del manual que llegan solas al ejecutar una orden o tocar un fichero") },
  credentials: { handlers: ["credentials", "codexTool"], description: t("credenciales completadas desde el claim de quien llama") },
  write: { handlers: ["write", "codexTool"], description: t("write gate de reservas (sólo deniega; permitir lo decide el host)") },
  git: { handlers: ["git", "codexTool"], description: t("identidad Git antes de commit, push y gh, y en el run de un rol, Git que muta") },
});

export function providerGuarantees(provider) {
  const installed = hooksFor(provider);
  const handlers = new Set(installed.map((entry) => entry.handler));
  const entries = Object.entries(HOOK_GUARANTEES).map(([guarantee, { handlers: given, description }]) => ({ guarantee, description,
    hooked: given.some((handler) => handlers.has(handler)) }));
  const used = new Set(installed.map((entry) => entry.event));
  const host = HOST_EVENTS[provider];
  return { hook_installed: entries.filter((entry) => entry.hooked).map(({ guarantee, description }) => ({ guarantee, description })),
    unsupported: entries.filter((entry) => !entry.hooked).map(({ guarantee, description }) => ({ guarantee, description })),
    host_events: { verified: host?.verified ?? null, source: host?.source ?? null,
      used: [...used], unused: (host?.events ?? []).filter((event) => !used.has(event)) },
    note: t("un hook instalado no prueba que el host lo ejecute; sin hook la garantía no existe en este proveedor") };
}

/**
 * Lo que el hook de contexto espera a `next` (S2, 9.0.0). Pasado el plazo lo
 * corta y avisa de la causa, en vez de no inyectar nada. Lo mide
 * `next-budget.test.mjs` con 200 units en paralelo. El hook tiene unos segundos
 * más para arrancar, leer la entrada y escribir la respuesta.
 */
export const NEXT_TIME_BUDGET_MS = 10_000;

/** Lo que el hook de contexto espera al abrir a que conste la sesión, que abre otro hook a la vez (HK1, 1.8.6). */
const SESSION_WAIT_MS = 8_000;

/**
 * Cada handler con su plantilla. `orchestration` marca los que hacen de la sesión
 * el orchestrator (abrir su sesión, reanclarla en `next`, decidir si sigue,
 * contar sus subagentes): no actúan en el proceso de un agente de otro proveedor
 * que Nilo invocó (`EXTERNAL_ENV`, E3, 21.2.0), que arranca en el proyecto y los
 * cargaría. Los de protección (write gate, git guard, claim, credenciales) sí.
 */
export const HANDLERS = Object.freeze({
  context: { file: "claude-context-hook.mjs", template: "claude-context-hook.mjs", timeout: Math.ceil((NEXT_TIME_BUDGET_MS + SESSION_WAIT_MS) / 1000) + 5, orchestration: true },
  write: { file: "claude-write-gate.mjs", template: "claude-write-gate.mjs" },
  // La misma decisión que en Codex (PX2, 1.8.0): `match` y `matchAgent` sólo evitan arrancar la CLI en lo que no le concierne,
  // y en el run de un agente le concierne también el Git que muta y quitarse sus protecciones.
  git: { file: "claude-git-guard.mjs", template: "claude-cli-hook.mjs", command: "tool:gate", args: ["--host", "claude"], timeout: 30,
    match: CONCERNS, matchAgent: AGENT_CONCERNS },
  claim: { file: "claude-claim-hook.mjs", template: "claude-claim-hook.mjs", timeout: 30 },
  memory: { file: "claude-memory-hook.mjs", template: "claude-cli-hook.mjs", command: "memory:hook", match: "(^|[\\\\/])\\.Nilo[\\\\/]memory[\\\\/][^\\\\/]+\\.md$", timeout: 30 },
  // Corre en cada herramienta: decide en su propio proceso, sin arrancar la CLI.
  page: { file: "claude-page-hook.mjs", template: "claude-page-hook.mjs", module: "memory-touch", call: "touchHook", timeout: 10 },
  codexPermission: { file: "codex-permission-hook.mjs", template: "claude-page-hook.mjs", module: "codex-permission", call: "permissionRequest", timeout: 10 },
  codexAfter: { file: "codex-after-hook.mjs", template: "claude-page-hook.mjs", module: "codex-after", call: "afterTool", timeout: 30 },
  // Stop calcula next: el margen del reanclaje.
  autonomy: { file: "claude-autonomy-hook.mjs", template: "claude-cli-hook.mjs", command: "autonomy:hook", timeout: Math.ceil(NEXT_TIME_BUDGET_MS / 1000) + 5, orchestration: true },
  codexAutonomy: { file: "codex-autonomy-hook.mjs", template: "claude-cli-hook.mjs", command: "autonomy:hook", timeout: Math.ceil(NEXT_TIME_BUDGET_MS / 1000) + 5, orchestration: true },
  // Corre en cada Bash: el filtro (`match`) evita arrancar la CLI si el comando no es de Nilo.
  credentials: { file: "claude-credential-hook.mjs", template: "claude-cli-hook.mjs", command: "credentials:hook", match: "(^|\\s)nilo\\s", timeout: 15 },
  session: { file: "claude-session-hook.mjs", template: "claude-cli-hook.mjs", command: "session:hook", args: ["--host", "claude"], timeout: 30, orchestration: true },
  codexSession: { file: "codex-session-hook.mjs", template: "claude-cli-hook.mjs", command: "session:hook", args: ["--host", "codex"], timeout: 30, orchestration: true },
  subagent: { file: "claude-subagent-hook.mjs", template: "claude-cli-hook.mjs", command: "metrics:subagent:hook", timeout: 30, orchestration: true },
  codexSubagent: { file: "codex-subagent-hook.mjs", template: "claude-cli-hook.mjs", command: "metrics:subagent:hook", args: ["--host", "codex"], timeout: 30, orchestration: true },
  usage: { file: "claude-usage-hook.mjs", template: "claude-cli-hook.mjs", command: "metrics:session:hook", args: ["--host", "claude"], timeout: 30, orchestration: true },
  codexUsage: { file: "codex-usage-hook.mjs", template: "claude-cli-hook.mjs", command: "metrics:session:hook", args: ["--host", "codex"], timeout: 30, orchestration: true },
  failure: { file: "claude-failure-hook.mjs", template: "claude-cli-hook.mjs", command: "session:failure:hook", args: ["--host", "claude"], timeout: 30, orchestration: true },
  // Protección (K2, 22.8.0): actúa también, y sobre todo, en el run de un rol.
  codexTool: { file: "codex-tool-gate.mjs", template: "claude-cli-hook.mjs", command: "tool:gate", args: ["--host", "codex"], timeout: 30,
    // El filtro de Claude (HK3, 1.8.6) y las órdenes de Nilo, que aquí completa el mismo hook. Un parche se mira siempre.
    match: `${NILO_ORDER}|${CONCERNS}`, matchAgent: `${NILO_ORDER}|${AGENT_CONCERNS}` },
  // No es un hook: la statusline recibe la ventana y el uso reales del modelo,
  // que ningún hook recibe, y los deja para `next`.
  statusline: { file: "claude-statusline.mjs", template: "claude-statusline.mjs" },
});

/**
 * Permisos: todos los comandos de Nilo, con una sola regla (P1, 8.0.0).
 *
 * Hasta 7.1.2 se autorizaba una lista del flujo y otra quedaba preguntando al
 * propietario comando a comando. Ninguna confirmación decide si el código está
 * bien —eso lo prueban el runner, las pruebas y un auditor independiente— y
 * cada una paraba el flujo hasta que el propietario volviera. Cada comando sigue
 * comprobando claim, delegación, alcance y aislamiento, y falla cerrado si algo
 * falta; lo que de verdad es suyo se le pregunta por adelantado en un Human-Gate.
 * Una regla de prefijo cubre también los comandos que la CLI añada después, así
 * que no hay lista que se desincronice.
 */
export const NILO_RULE = "Bash(nilo:*)";
/** La misma regla en cada herramienta de shell (1.3.0): en Windows sin Git Bash los comandos van por PowerShell. */
export const NILO_RULES = Object.freeze(shellRules("nilo"));

/** Las reglas por comando que escribieron versiones anteriores: eran de Nilo y la regla única las sustituye. */
const LEGACY_COMMAND_RULE = /^Bash\(nilo [a-z0-9:_-]+?(?::\*)?\)$/;

const isNiloRule = (rule) => NILO_RULES.includes(rule) || LEGACY_COMMAND_RULE.test(rule);

/** Bloqueos seguidos del hook Stop que Claude Code admite en un proyecto de Nilo. */
export const STOP_HOOK_BLOCK_CAP = 40;

/** Sólo las entradas que Nilo se atribuye; el resto de la configuración es ajeno. */
function isNiloHook(entry) {
  return (entry?.hooks ?? []).some((hook) => [hook?.command, ...(Array.isArray(hook?.args) ? hook.args : [])]
    .some((part) => typeof part === "string" && MARKER.test(part)));
}

const STATUSLINE_MARKER = /[\\/]hooks[\\/]claude-statusline\.mjs/i;
/** Cada cuántos segundos se repinta la statusline aunque no haya eventos. */
export const STATUSLINE_REFRESH_SECONDS = 5;

const isNiloStatusline = (statusLine) => typeof statusLine?.command === "string" && STATUSLINE_MARKER.test(statusLine.command);

/**
 * El env que Nilo fija en la sesión y sus subagentes. Errores estructurados
 * (E1) y salida compacta (X3) para los agentes, y el tope de bloqueos del hook
 * Stop, que hace seguir a la sesión mientras el trabajo avance (A2): el de
 * Claude Code (8 seguidos) cortaría una unit a medias.
 */
function integrationEnv() {
  return { NILO_JSON_ERRORS: "1", NILO_AGENT: "1", CLAUDE_CODE_STOP_HOOK_BLOCK_CAP: String(STOP_HOOK_BLOCK_CAP), NILO_PROVIDER: "claude" };
}

/**
 * El modelo de la sesión principal (M2, 14.0.0). El orchestrator *es* la sesión
 * principal, así que su modelo era el que tuviera el propietario configurado: la
 * matriz declaraba uno que nadie aplicaba. Sale del perfil del orchestrator, la
 * misma fuente que el resto de roles: el perfil del proyecto (P2, 22.5.0).
 * `effortLevel` no admite `max`, y la validación del perfil no lo deja pedir.
 */
export function sessionModelSettings({ definition, profile: name, overrides, assigned } = {}) {
  const modelProfile = definition ?? name;
  const profile = providerRoleProfile("claude", "orchestrator", { ...(modelProfile ? { profile: modelProfile } : {}), overrides, assigned });
  return { model: profile.model, effortLevel: profile.thinking };
}

/**
 * Lo que Nilo escribe hoy en la configuración local de Claude Code, por clave
 * plana: las de primer nivel con su nombre y las de `env` como `env.<clave>`.
 */
const ENV_PREFIX = "env.";
const claudeWrites = (root, modelProfile) => ({ ...sessionModelSettings(modelProfile), ...memorySettings(root),
  ...Object.fromEntries(Object.entries(integrationEnv()).map(([key, value]) => [`${ENV_PREFIX}${key}`, value])) });

const claudeValues = (document, keys) => Object.fromEntries(keys.map((key) => [key,
  key.startsWith(ENV_PREFIX) ? document?.env?.[key.slice(ENV_PREFIX.length)] : document?.[key]]));

/** Una copia del documento con cada clave plana puesta a su valor, o quitada si es `undefined`. */
function withClaudeValues(document, values) {
  const next = { ...document, ...(document.env ? { env: { ...document.env } } : {}) };
  for (const [key, value] of Object.entries(values)) {
    const [target, name] = key.startsWith(ENV_PREFIX) ? [next.env ??= {}, key.slice(ENV_PREFIX.length)] : [next, key];
    if (value === undefined) delete target[name]; else target[name] = value;
  }
  if (next.env && !Object.keys(next.env).length) delete next.env;
  return next;
}

/**
 * De quién es cada clave que Nilo gestiona (A1, 22.4.1): es de Nilo si su valor
 * actual es el que Nilo registró al escribirla; si no, es del propietario. Es la
 * única regla, para Claude Code y para Codex, en `apply` y en `remove`.
 *
 * Hasta 22.4.0 se decidía por igualdad con lo que Nilo escribiría *hoy*: cuando
 * ese valor cambiaba (un upgrade que cambia la matriz, mover el proyecto) lo que
 * Nilo había escrito pasaba por del propietario, se guardaba y `--remove` lo
 * «reponía».
 */
export function settingsOwnership(current, written = {}) {
  const nilo = [];
  const owner = {};
  for (const [key, value] of Object.entries(current)) {
    if (value === undefined) continue;
    if (Object.hasOwn(written, key) && written[key] === value) nilo.push(key); else owner[key] = value;
  }
  return { nilo, owner };
}

/**
 * Lo que `apply` pone en las claves gestionadas y lo que queda guardado para
 * `--remove`. Lo del propietario que Nilo reemplaza se guarda; lo que Nilo
 * escribió antes, no. Una clave que Nilo escribió y ya no escribe se quita y
 * recupera lo que el propietario tenía.
 */
function appliedSettings({ current, written, writes, saved }) {
  const { nilo, owner } = settingsOwnership(current, written);
  const previous = { ...saved };
  const values = {};
  for (const key of nilo) if (!Object.hasOwn(writes, key)) { values[key] = previous[key]; delete previous[key]; }
  for (const [key, value] of Object.entries(owner)) if (Object.hasOwn(writes, key)) previous[key] = value;
  return { values: { ...values, ...writes }, previous };
}

/** Lo que `--remove` deja en las claves gestionadas: lo de Nilo sale y vuelve lo del propietario; lo suyo de después se queda. */
function removedSettings({ current, written, saved }) {
  return Object.fromEntries(settingsOwnership(current, written).nilo.map((key) => [key, saved?.[key]]));
}

const managedKeys = (...maps) => [...new Set(maps.flatMap((map) => Object.keys(map ?? {})))];

/**
 * Lo del propietario guardado para `--remove`, por proveedor. Hasta 22.4.0 el
 * fichero llevaba sólo las claves de primer nivel de Claude Code: se leen como
 * tales.
 */
function savedSettings(document) {
  if (!document) return { claude: {}, codex: {} };
  if (document.claude || document.codex) return { claude: { ...(document.claude ?? {}) }, codex: { ...(document.codex ?? {}) } };
  const { saved_at: _saved, ...claude } = document;
  return { claude, codex: {} };
}

/**
 * El registro con lo que Nilo escribió (A1, 22.4.1). Un registro anterior a
 * 22.4.1 no lo lleva: la migración lo siembra una vez con la regla de entonces
 * (es de Nilo la clave cuyo valor es el que escribe la versión instalada), y la
 * primera escritura de la integración —la que hace `upgrade`— lo deja guardado.
 * Después esa regla no se usa: manda lo registrado.
 */
export function seededIntegrationRecord(record, { local, codexConfig, root, modelProfile }) {
  if (!record || record.written) return record;
  const claude = claudeWrites(root, modelProfile);
  const codex = codexWrites();
  const current = { claude: claudeValues(local, Object.keys(claude)), codex: codexSettingValues(codexConfig ?? "", Object.keys(codex)) };
  const kept = (writes, values) => Object.fromEntries(Object.entries(writes).filter(([key, value]) => values[key] === value));
  return { ...record, written: { claude: kept(claude, current.claude), codex: kept(codex, current.codex) } };
}

/** El plazo de un handler que no declara el suyo, en segundos. */
const DEFAULT_HOOK_TIMEOUT = 15;

/**
 * El plazo de un hook: el de su handler, sin pasar del máximo que su host deja a ese
 * evento (CX1, 1.7.1). Es justo el máximo y no menos: Codex calcula con el plazo ya
 * recortado la huella que se aprueba en /hooks, y así esa aprobación sigue valiendo.
 */
const hookTimeout = (provider, event, handler) =>
  Math.min(HANDLERS[handler].timeout ?? DEFAULT_HOOK_TIMEOUT, HOST_EVENTS[provider].max_timeout?.seconds[event] ?? Infinity);

const powershellLiteral = (value) => `'${value.replaceAll("'", "''")}'`;
const posixLiteral = (value) => `'${value.replaceAll("'", "'\\''")}'`;

/**
 * Un hook del modelo (`HOOKS`) en la forma de su proveedor: lo que escribe el sync y lo
 * que el estado de la integración espera encontrar. Claude Code (1.3.0): exec form, el Node y el
 * handler como argumentos sin shell de por medio. En Windows sin Git Bash, Claude Code
 * corre los hooks en PowerShell, que no acepta `"node.exe" "hook.mjs"`; sin shell no
 * hay sintaxis que dependa de cuál haya. Codex no tiene exec form: una línea POSIX y su
 * variante de PowerShell.
 */
function hookEntry(provider, { event, handler, matcher }, handlerPath, runtime = process.execPath) {
  const timeout = hookTimeout(provider, event, handler);
  const hook = provider === "codex"
    ? { type: "command", command: `${posixLiteral(runtime)} ${posixLiteral(handlerPath)}`, commandWindows: `& ${powershellLiteral(runtime)} ${powershellLiteral(handlerPath)}`, timeout }
    : { type: "command", command: runtime, args: [handlerPath], timeout };
  return matcher ? { matcher, hooks: [hook] } : { hooks: [hook] };
}

/**
 * La statusline no admite exec form y Claude Code la corre en Git Bash o, sin él, en
 * PowerShell: en Windows la línea tiene que valer en las dos. Un ejecutable sin comillas
 * con barras normales y la ruta entre comillas simples lo hacen; si la ruta del Node
 * lleva espacios (la de su instalador), el `node` del PATH, que ese instalador añade.
 */
export function statuslineCommand(file, { platform = process.platform, runtime = process.execPath } = {}) {
  if (platform !== "win32") return `"${runtime}" "${file}"`;
  const bare = /^[A-Za-z]:[\\/][\w\\/.-]*$/.test(runtime) ? runtime.replaceAll("\\", "/") : "node";
  return `${bare} ${file.includes("'") ? `"${file}"` : `'${file}'`}`;
}

function matchingHookSlots(document, event, expected) {
  const entries = document?.hooks?.[event];
  if (!Array.isArray(entries)) return [];
  return entries.flatMap((entry, i) => entry?.matcher !== expected.matcher || !Array.isArray(entry.hooks) ? []
    : entry.hooks.flatMap((hook, j) => hook?.type === expected.hooks[0].type && hook.timeout === expected.hooks[0].timeout
      && hook.command === expected.hooks[0].command && hook.commandWindows === expected.hooks[0].commandWindows
      && JSON.stringify(hook.args) === JSON.stringify(expected.hooks[0].args) ? [{ entry: i, hook: j }] : []));
}

/** Los hooks del documento sin los de Nilo; los eventos que se quedan vacíos desaparecen. */
function withoutNiloHooks(hooks = {}) {
  return Object.fromEntries(Object.entries(hooks).map(([event, entries]) => [event, (entries ?? []).filter((entry) => !isNiloHook(entry))])
    .filter(([, entries]) => entries.length));
}

/**
 * Las entradas de Nilo que se reconocen por su forma fuera de un documento de
 * configuración: hooks, reglas y statusline suyos. Lo ajeno se conserva tal
 * cual. Las claves con valor (modelo, esfuerzo, memoria, env) no se reconocen
 * por su forma: las decide el registro (`settingsOwnership`).
 */
function withoutNiloEntries(document) {
  const next = { ...document };
  const hooks = withoutNiloHooks(document.hooks);
  if (Object.keys(hooks).length) next.hooks = hooks; else delete next.hooks;
  if (document.permissions) {
    const allow = (document.permissions.allow ?? []).filter((rule) => !isNiloRule(rule));
    const deny = (document.permissions.deny ?? []).filter((rule) => !NILO_DENY.includes(rule) && rule !== RETIRED_DENY);
    next.permissions = { ...document.permissions, allow, deny };
    if (!allow.length) delete next.permissions.allow;
    if (!deny.length) delete next.permissions.deny;
    if (!Object.keys(next.permissions).length) delete next.permissions;
  }
  if (isNiloStatusline(document.statusLine)) delete next.statusLine;
  // El servidor MCP se retiró en 17.0.0 (M4): su habilitación, si quedó, sale.
  if (Array.isArray(document.enabledMcpjsonServers)) {
    next.enabledMcpjsonServers = document.enabledMcpjsonServers.filter((name) => name !== "nilo");
    if (!next.enabledMcpjsonServers.length) delete next.enabledMcpjsonServers;
  }
  return next;
}

/**
 * El servidor MCP de Nilo se retiró en 17.0.0 (M4): la memoria nativa sustituye
 * al índice que servía. La entrada `nilo` que registraron versiones anteriores
 * en `.mcp.json` sale; los servidores del propietario se conservan tal cual, y
 * un `.mcp.json` que sólo tenía el de Nilo se borra. `null` si no hay nada que
 * quitar.
 */
function mcpWithoutNilo(document) {
  if (!document?.mcpServers?.nilo) return null;
  const { nilo: _nilo, ...servers } = document.mcpServers;
  const rest = { ...document, mcpServers: servers };
  if (!Object.keys(servers).length) delete rest.mcpServers;
  return { document: Object.keys(rest).length ? rest : null };
}

/**
 * La configuración compartida (`.claude/settings.json`) no es de Nilo desde
 * 6.0.0 y nunca llevó su modelo ni su memoria. Lo que versiones anteriores a
 * 6.0.0 dejaron ahí (hooks, reglas, env) sale como limpieza de esas versiones:
 * su env no está en ningún registro, así que se reconoce por su valor, sólo
 * aquí y sólo para el env que entonces escribían.
 */
const LEGACY_SHARED_ENV = Object.freeze({ NILO_JSON_ERRORS: "1", NILO_AGENT: "1", CLAUDE_CODE_STOP_HOOK_BLOCK_CAP: "40" });
function withoutLegacySharedEntries(document) {
  const next = withoutNiloEntries(document);
  if (next.env) {
    next.env = Object.fromEntries(Object.entries(next.env).filter(([key, value]) => LEGACY_SHARED_ENV[key] !== value));
    if (!Object.keys(next.env).length) delete next.env;
  }
  return next;
}

async function writeMcpWithoutNilo(path, cleaned) {
  if (cleaned.document) await writeJsonAtomic(path, cleaned.document); else await rm(path, { force: true });
}

/** La configuración local lleva rutas de esta máquina: nunca va al repositorio. */
const LOCAL_SETTINGS_GITIGNORE = "/.claude/settings.local.json";

/** Dónde vive cada pieza de la integración en el proyecto. */
function integrationPaths(root) {
  const { harness, agents } = harnessPaths(root);
  return { hooks: join(harness, "hooks"), local: join(root, ".claude", "settings.local.json"),
    shared: join(root, ".claude", "settings.json"), mcp: join(root, ".mcp.json"),
    codexHooks: join(root, ".codex", "hooks.json"), codexConfig: join(root, ".codex", "config.toml"), codexRules: join(root, ...CODEX_RULES.split("/")),
    record: join(agents, "integration.json"), previousStatusline: join(agents, "statusline-previous.json"),
    previousSession: join(agents, "session-model-previous.json") };
}

/** Ficheros que el sync consulta o puede modificar; quien revisa un plan debe incluirlos. */
export async function agentIntegrationFiles(project) {
  const root = await resolveProject(project);
  const paths = integrationPaths(root);
  const handlers = await renderHandlers(root);
  return [...new Set([
    paths.local, paths.shared, paths.mcp, paths.codexHooks, paths.codexConfig, paths.codexRules, paths.record,
    paths.previousStatusline, paths.previousSession,
    ...Object.values(handlers).map((entry) => entry.path),
    ...DELEGATE_ROLE_IDS.map((role) => nativeProfilePath(root, role)),
  ])];
}

/** Los hooks de Codex llevan rutas de esta máquina, como la configuración local de Claude Code. */
const CODEX_HOOKS_GITIGNORE = "/.codex/hooks.json";
/** Y sus reglas dejan pasar a Nilo en esta máquina: quien clone el proyecto decide en la suya. */
const CODEX_RULES_GITIGNORE = `/${CODEX_RULES}`;

/** Lo que Codex exige antes de cargar los hooks de un proyecto: es una frontera de seguridad del propietario. */
export const CODEX_TRUST = t("Codex sólo carga estos hooks en un proyecto de confianza y después de aprobarlos una vez en /hooks; ",
  "hasta entonces la sesión no sigue sola sin el propietario.");

const readText = async (path) => ((await exists(path)) ? readFile(path, "utf8") : null);

/** Los hooks de un proveedor en la forma de su documento: por evento, con su matcher, sus handlers y su plazo. */
function hookDocument(base, provider, handlers) {
  const hooks = { ...(base ?? {}) };
  const events = hooksFor(provider);
  for (const event of new Set(events.map((entry) => entry.event))) {
    hooks[event] = [...(hooks[event] ?? []), ...events.filter((entry) => entry.event === event)
      .map((entry) => hookEntry(provider, entry, handlers[entry.handler].path))];
  }
  return hooks;
}

const readOptional = async (path) => ((await exists(path)) ? readJson(path) : null);

/**
 * De qué proyecto es la sesión que corre un handler: el de su carpeta, `<proyecto>/.Nilo/hooks`, y no el del cwd, que sigue a
 * cada `cd` del agente (P2, 12.2.0). Salvo que la sesión se abriera en una copia del proyecto cuyos ajustes aún citan éste
 * (ME4, 1.8.2): entonces es el de la copia, que lleva su propio registro de la integración (un worktree de git, no).
 */
const SESSION_ROOT = `((own, open) => (open && open !== own && existsSync(\`\${open}/.Nilo/runtime/agents/integration.json\`) ? open : own))(
  dirname(dirname(dirname(fileURLToPath(import.meta.url)))), process.env.CLAUDE_PROJECT_DIR ?? input.workspace?.project_dir)`;

/**
 * Cada handler tal como lo escribe `agents:hooks:sync`: su ruta en `.Nilo/hooks`
 * y su contenido, desde su plantilla y el CLI de esta máquina. Es el único
 * generador: el sync lo escribe y el estado de la integración compara lo
 * instalado con él (I3, 21.1.0).
 */
async function renderHandlers(root) {
  const { hooks } = integrationPaths(root);
  const handlers = {};
  for (const [name, definition] of Object.entries(HANDLERS)) {
    const template = await readFile(new URL(`../../templates/nilo/${definition.template}`, import.meta.url), "utf8");
    handlers[name] = { path: join(hooks, definition.file),
      content: template.replaceAll("{{NILO_ROOT}}", () => SESSION_ROOT).replaceAll("{{NILO_CLI}}", cliEntry()).replaceAll("{{NILO_COMMAND}}", definition.command ?? "").replaceAll("{{NILO_MODULE}}", definition.module ?? "").replaceAll("{{NILO_CALL}}", definition.call ?? "").replaceAll("{{NILO_ARGS}}", JSON.stringify(definition.args ?? [])).replaceAll("{{NILO_MATCH}}", () => definition.match ?? "").replaceAll("{{NILO_MATCH_AGENT}}", () => definition.matchAgent ?? definition.match ?? "")
        .replaceAll("{{NEXT_TIME_BUDGET_MS}}", String(NEXT_TIME_BUDGET_MS)).replaceAll("{{SESSION_WAIT_MS}}", String(SESSION_WAIT_MS))
        .replaceAll("{{NILO_ORCHESTRATION}}", String(definition.orchestration === true)).replaceAll("{{NILO_EXTERNAL_ENV}}", EXTERNAL_ENV).replaceAll("{{NILO_ROLE_AGENT_ENV}}", ROLE_AGENT_ENV).replaceAll("{{NILO_HOOKS_FROM}}", HOOKS_FROM_ENV) };
  }
  return handlers;
}

/** El registro de la integración escrita: qué versión y qué CLI la escribieron. */
export async function readAgentIntegration(project = ".") {
  const root = await resolveProject(project);
  return readOptional(integrationPaths(root).record);
}

/**
 * Los hooks de Nilo que hay en el documento que Codex aprueba, cada uno con sus posiciones y con la línea que Codex enseña de él
 * en esta plataforma. `present` es que está el que protege.
 */
export async function installedCodexHooks(root) {
  const paths = integrationPaths(root);
  let document;
  try { document = JSON.parse(await readFile(paths.codexHooks, "utf8")); }
  catch (error) {
    if (error.code === "ENOENT") return { status: "missing", hooks: [] };
    if (error instanceof SyntaxError) return { status: "invalid", hooks: [] };
    return { status: "unknown", hooks: [], why: error.message };
  }
  let record;
  try { record = await readJson(paths.record); }
  catch (error) { return { status: "unknown", hooks: [], why: error.message }; }
  if (typeof record.runtime !== "string" || !record.runtime) return { status: "unknown", hooks: [], why: t("falta el Node registrado para los hooks") };
  const hooks = hooksFor("codex").map((definition) => {
    const expected = hookEntry("codex", definition, join(paths.hooks, HANDLERS[definition.handler].file), record.runtime);
    const [hook] = expected.hooks;
    return { event: definition.event, protects: definition.handler === "codexTool", command: process.platform === "win32" ? hook.commandWindows : hook.command,
      slots: matchingHookSlots(document, definition.event, expected) };
  }).filter((hook) => hook.slots.length);
  return { status: hooks.some((hook) => hook.protects) ? "present" : "missing", hooks };
}

/**
 * ¿Está la integración escrita y al día? Falta si no hay registro o si la
 * configuración local ya no lleva los hooks de Nilo; está desfasada si la
 * escribió otra versión o si el CLI que citan sus handlers ya no está donde
 * estaba. En los dos casos, el comando que la arregla.
 */
export async function agentIntegrationStatus(project = ".") {
  const root = await resolveProject(project);
  const paths = integrationPaths(root);
  const fix = "nilo agents:integration --apply";
  let record;
  let local;
  try {
    record = await readOptional(paths.record);
    local = await readOptional(paths.local);
  } catch (error) {
    return { status: "stale", detail: t`la configuración de la integración no se puede leer: ${error.message}`, command: fix };
  }
  const hooked = Object.values(local?.hooks ?? {}).some((entries) => (entries ?? []).some(isNiloHook));
  if (!record || !hooked) {
    return { status: "missing", detail: t("la integración de agente (hooks, statusline, memoria) no está instalada en .claude/settings.local.json"), command: fix };
  }
  const moved = await relocatedFrom(root, record, local);
  if (moved) return { status: "stale", code: "PROJECT-MOVED", detail: t`el proyecto se mudó: sus conexiones con Claude y Codex son las de ${moved.from}`, command: fix };
  // La memoria del proyecto (M1, 17.0.0; ME1, 1.8.2): una ruta de esta máquina que deja de valer si la instalación se mueve.
  if (!(await pointsToProjectMemory(root, local.autoMemoryDirectory))) {
    return { status: "stale", detail: t`la memoria de Claude Code no apunta a ${MEMORY_DIRECTORY}: guardaría en una carpeta suya que Nilo no ve`, command: fix };
  }
  // Codex (X2, 12.0.0): sus hooks y su configuración son parte de la misma integración.
  let codexHooks;
  let codexConfig;
  try {
    codexHooks = await readOptional(paths.codexHooks);
    codexConfig = await readText(paths.codexConfig);
  } catch (error) {
    return { status: "stale", detail: t`la configuración de Codex no se puede leer: ${error.message}`, command: fix };
  }
  if (!Object.values(codexHooks?.hooks ?? {}).some((entries) => (entries ?? []).some(isNiloHook)) || !hasNiloSettings(codexConfig ?? "")) {
    return { status: "missing", detail: t("la integración de Codex (.codex/hooks.json y .codex/config.toml) no está instalada"), command: fix };
  }
  if (typeof record.runtime !== "string" || !record.runtime || !(await exists(record.runtime))) {
    return { status: "stale", detail: t("no está registrado o ya no existe el Node con el que se instalaron los hooks"), command: fix };
  }
  for (const entry of hooksFor("codex")) {
    const expected = hookEntry("codex", entry, join(paths.hooks, HANDLERS[entry.handler].file), record.runtime);
    const present = matchingHookSlots(codexHooks, entry.event, expected).length > 0;
    if (!present) return { status: "stale", detail: t`el hook ${entry.event} de Codex falta o tiene un comando o un plazo desactualizado`, command: fix };
  }
  if (!currentCodexRules(await readText(paths.codexRules))) return { status: "stale", detail: t`las reglas de Codex (${CODEX_RULES}) faltan o no son las de esta versión`, command: fix };
  // Los de Claude Code igual (1.3.0): uno escrito como línea de shell no corre en PowerShell.
  for (const entry of hooksFor("claude")) {
    const expected = hookEntry("claude", entry, join(paths.hooks, HANDLERS[entry.handler].file), record.runtime);
    if (!matchingHookSlots(local, entry.event, expected).length) return { status: "stale", detail: t`el hook ${entry.event} de Claude Code falta o tiene un comando o un plazo desactualizado`, command: fix };
  }
  if (record.version !== VERSION) {
    return { status: "stale", detail: t`la integración la escribió Nilo ${record.version}; el CLI es ${VERSION}`, command: fix };
  }
  if (record.cli !== cliEntry() || !(await exists(record.cli))) {
    return { status: "stale", detail: t`los handlers citan un CLI que ya no está ahí (${record.cli})`, command: fix };
  }
  // Los hooks instalados son los que genera esta versión (I3, 21.1.0): uno que falta
  // o difiere ya no hace lo que Nilo cree que hace (el gate, el reanclaje, la autonomía).
  const drifted = [];
  for (const entry of Object.values(await renderHandlers(root))) {
    if ((await readText(entry.path)) !== entry.content) drifted.push(relative(root, entry.path).replaceAll("\\", "/"));
  }
  if (drifted.length) {
    return { status: "stale", code: "AGENT-HOOKS-DRIFT", detail: t(p`${drifted.join(", ")} no es lo que genera Nilo ${VERSION} (falta o cambió después de escribirse, `,
      "por una edición o por otra versión): nilo agents:hooks:sync --apply los repone"), command: "nilo agents:hooks:sync --apply" };
  }
  // Los perfiles nativos (M3, 14.0.0) son parte de la integración: sin ellos el lanzamiento no tiene tipo que nombrar.
  let profiles;
  try { profiles = await nativeProfilesPlan(root); } catch (error) {
    return { status: "stale", detail: t`los perfiles nativos no se pueden leer: ${error.message}`, command: fix };
  }
  if (profiles.write.length) {
    return { status: "stale", detail: t`faltan o están desfasados los perfiles nativos ${profiles.write.map((entry) => `nilo-${entry.role}`).join(", ")} en .claude/agents`, command: fix };
  }
  return { status: "current" };
}

/**
 * Integración de agente de Nilo con Claude Code, en un solo sync (I1, 6.0.0).
 *
 * Hooks de reanclaje, gate de escritura y autonomía; los perfiles nativos
 * de subagente (`.claude/agents/nilo-<rol>.md`); el modelo y el
 * esfuerzo de la sesión principal (los del orchestrator); la memoria de Claude
 * Code apuntada a la del proyecto, `.Nilo/memory/` (ME1, 1.8.2); la statusline que mide el contexto real; todos
 * los comandos de Nilo autorizados; y el env de los agentes. Todo lleva rutas de
 * esta máquina, así que va a `.claude/settings.local.json`, que no se comparte,
 * y no a `.claude/settings.json`: de ahí se sacan las entradas de Nilo que
 * dejaron versiones anteriores y se conserva lo ajeno.
 *
 * Una statusline que el propietario ya tenía en la configuración local se
 * reemplaza y se guarda para restaurarla con `--remove`.
 */
export async function syncAgentIntegration({ project = ".", apply = false } = {}) {
  const root = await resolveProject(project);
  const paths = integrationPaths(root);

  const handlers = await renderHandlers(root);

  const local = (await readOptional(paths.local)) ?? {};
  const shared = await readOptional(paths.shared);
  const codexText = (await readText(paths.codexConfig)) ?? "";
  // De quién es cada clave con valor lo dice el registro de lo que Nilo escribió (A1, 22.4.1).
  const modelProfile = await projectModelProfile(root);
  const record = seededIntegrationRecord(await readOptional(paths.record), { local, codexConfig: codexText, root, modelProfile });
  const relocated = await relocatedFrom(root, record, local);
  const written = { claude: record?.written?.claude ?? {}, codex: record?.written?.codex ?? {} };
  const writes = { claude: claudeWrites(root, modelProfile), codex: codexWrites() };
  const saved = savedSettings(await readOptional(paths.previousSession));
  const claudeKeys = managedKeys(writes.claude, written.claude);
  const codexKeys = managedKeys(writes.codex, written.codex);
  const claudeApplied = appliedSettings({ current: claudeValues(local, claudeKeys), written: written.claude, writes: writes.claude, saved: saved.claude });
  const codexApplied = appliedSettings({ current: codexSettingValues(codexText, codexKeys), written: written.codex, writes: writes.codex, saved: saved.codex });
  const base = withoutNiloEntries(local);
  // Se conservan los hooks del propietario y se reemplazan sólo los de Nilo,
  // para que un segundo sync no acumule copias. Un evento puede llevar varios
  // de Nilo (PreToolUse: escritura y Git), así que se agrupan por evento.
  const hooks = hookDocument(base.hooks, "claude", handlers);
  const events = hooksFor("claude");
  // Codex (X2, 12.0.0): el mismo modelo en `.codex/hooks.json`, y sus dos claves en `.codex/config.toml`.
  const codexCurrent = (await readOptional(paths.codexHooks)) ?? {};
  const codexEvents = hooksFor("codex");
  const codexHooks = { ...codexCurrent, hooks: hookDocument(withoutNiloHooks(codexCurrent.hooks), "codex", handlers) };
  const codexConfig = withCodexSettings(codexText, codexApplied.values);
  const preservedAllow = base.permissions?.allow ?? [];
  const savedStatusline = await readOptional(paths.previousStatusline);
  const previous = local.statusLine && !isNiloStatusline(local.statusLine)
    ? { statusLine: local.statusLine, saved_at: new Date().toISOString() } : savedStatusline;
  // Lo del propietario que Nilo reemplaza (modelo, memoria, env, claves de Codex) se guarda para `--remove`, como la statusline.
  const previousSettings = { claude: claudeApplied.previous, codex: codexApplied.previous };
  const savedChanged = JSON.stringify(previousSettings) !== JSON.stringify(saved);
  const replaced = (keys) => keys.some((key) => previousSettings.claude[key] !== undefined);
  const next = withClaudeValues({ ...base, hooks,
    // Ninguna sesión trabaja sobre otra máquina por ssh (X1, 22.0.0); los subagentes heredan estas reglas.
    permissions: { ...(base.permissions ?? {}), allow: [...preservedAllow, ...NILO_RULES], deny: [...(base.permissions?.deny ?? []), ...NILO_DENY] },
    // refreshInterval (s): la línea sigue a los subagentes en background mientras la
    // sesión principal espera; sin él sólo se repinta con cada evento.
    statusLine: { type: "command", command: statuslineCommand(handlers.statusline.path), padding: 0, refreshInterval: STATUSLINE_REFRESH_SECONDS } }, claudeApplied.values);
  const cleanedShared = shared ? withoutLegacySharedEntries(shared) : null;
  const mcp = mcpWithoutNilo(await readOptional(paths.mcp));
  const profiles = await syncNativeProfiles(root);

  const result = { status: apply ? "configured" : "preview", provider: "claude", version: VERSION,
    events: events.map(({ event, matcher }) => (matcher ? { event, matcher } : { event })),
    handlers: Object.fromEntries(Object.entries(handlers).map(([name, entry]) => [name, relative(root, entry.path).replaceAll("\\", "/")])),
    settings: ".claude/settings.local.json",
    cli: cliEntry(), policy: "default-on", json_errors: true, agent_output: "compact",
    // El gate de escritura nunca pregunta: permite, o deniega con el comando
    // que lo resuelve (P3). El perfil del propietario se deniega siempre.
    // Nunca autoaprueba (C4, 21.0.0): lo que no deniega lo decide el host.
    write_gate: "deny-with-remedy|host-decides; deny-owner-profile",
    // Ningún comando de Nilo pide permiso; lo que es del propietario va al Human-Gate.
    permissions: { rule: NILO_RULE, rules: [...NILO_RULES], deny: [...NILO_DENY] },
    preserved_hooks: Object.fromEntries(events.map(({ event }) => [event, (base.hooks?.[event] ?? []).length])),
    statusline: { replaced: Boolean(previous), restore: "nilo agents:integration --remove --apply" },
    session: { ...sessionModelSettings(modelProfile), profile: modelProfile.profile, replaced: replaced(Object.keys(sessionModelSettings(modelProfile))) },
    memory: { directory: MEMORY_DIRECTORY, index: `${MEMORY_DIRECTORY}/${MEMORY_INDEX}`, replaced: replaced(Object.keys(memorySettings(root))) },
    codex: { hooks: ".codex/hooks.json", config: ".codex/config.toml", rules: CODEX_RULES,
      events: codexEvents.map(({ event, matcher }) => (matcher ? { event, matcher } : { event })),
      preserved_hooks: Object.fromEntries(codexEvents.map(({ event }) => [event, withoutNiloHooks(codexCurrent.hooks)[event]?.length ?? 0])),
      settings: CODEX_SETTINGS.map(({ table, key, value }) => `[${table}] ${key} = ${value}`), trust: CODEX_TRUST },
    shared_settings: shared ? { path: ".claude/settings.json", nilo_entries_removed: JSON.stringify(cleanedShared) !== JSON.stringify(shared) } : null,
    mcp_server_removed: Boolean(mcp),
    native_profiles: profiles, ...(relocated ? { moved: relocated } : {}) };
  if (!apply) return result;
  // Lo que dejó de valer con la mudanza queda dicho en el registro hasta que una sesión abra con los hooks de aquí (ME4, 1.8.2).
  if (relocated) result.moved = { ...relocated, at: new Date().toISOString(), notes: (await markMovedMemory(root, relocated)).length, ...(originalAlive(relocated) ? { original: true } : {}) };
  const pending = result.moved ?? record?.moved;
  await changingProtection(root, async () => {
    if (mcp) await writeMcpWithoutNilo(paths.mcp, mcp);
    await syncNativeProfiles(root, { apply: true });
    await mkdir(paths.hooks, { recursive: true });
    for (const entry of Object.values(handlers)) await writeFile(entry.path, entry.content, "utf8");
    await mkdir(dirname(paths.local), { recursive: true });
    await writeJsonAtomic(paths.local, next);
    await mkdir(memorySettings(root).autoMemoryDirectory, { recursive: true });
    await mkdir(dirname(paths.codexHooks), { recursive: true });
    await writeJsonAtomic(paths.codexHooks, codexHooks);
    if (codexConfig.changed) await writeFile(paths.codexConfig, codexConfig.text, "utf8");
    await mkdir(dirname(paths.codexRules), { recursive: true });
    // Sólo si cambian: su fecha dice qué conversaciones nacieron con ellas (`codexAsks`).
    if ((await readText(paths.codexRules)) !== codexRules()) await writeFile(paths.codexRules, codexRules(), "utf8");
    if (cleanedShared && result.shared_settings.nilo_entries_removed) {
      if (Object.keys(cleanedShared).length) await writeJsonAtomic(paths.shared, cleanedShared);
      else await rm(paths.shared, { force: true });
    }
    await mkdir(dirname(paths.record), { recursive: true });
    if (previous && previous !== savedStatusline) await writeJsonAtomic(paths.previousStatusline, previous);
    if (savedChanged) {
      if (Object.keys(previousSettings.claude).length || Object.keys(previousSettings.codex).length) {
        await writeJsonAtomic(paths.previousSession, { ...previousSettings, saved_at: new Date().toISOString() });
      } else await rm(paths.previousSession, { force: true });
    }
    // Lleva rutas de esta máquina: nunca va al repositorio.
    await mergeGitignore(root, [LOCAL_SETTINGS_GITIGNORE, CODEX_HOOKS_GITIGNORE, CODEX_RULES_GITIGNORE]);
    await writeJsonAtomic(paths.record, { version: VERSION, cli: cliEntry(), runtime: process.execPath, root, machine: await thisMachine(), settings: result.settings, written: writes, written_at: new Date().toISOString(), ...(pending ? { moved: pending } : {}) });
  });
  return result;
}

/**
 * Lo primero de cada orden de Nilo en un proyecto (ME4, 1.8.2): si se mudó, rehace la integración antes de leer o escribir nada
 * más. Sólo toca lo que escribió Nilo. Devuelve lo que pasó, o `null` si sigue en su sitio o nunca se integró.
 */
export async function reconnectMovedProject(root) {
  const paths = integrationPaths(root);
  const read = () => Promise.all([paths.record, paths.local].map((path) => readOptional(path).catch(() => null)));
  if (!await relocatedFrom(root, ...await read())) return null;
  // Al abrir una sesión corren varios hooks a la vez: uno lo rehace y los demás lo encuentran hecho.
  return withLock(harnessPaths(root).locks, "integration", async () => {
    const [record, local] = await read();
    if (!await relocatedFrom(root, record, local)) return record?.moved ?? null;
    return (await syncAgentIntegration({ project: root, apply: true })).moved;
  });
}

/** Una sesión abrió ya con los hooks de aquí: la mudanza deja de contarse. */
export async function settleRelocation(root) {
  const { record: path } = integrationPaths(root);
  const { moved, ...record } = await readJson(path);
  if (moved) await writeJsonAtomic(path, record);
}

/**
 * `nilo agents:integration --remove`: quita todo lo de Nilo de la configuración
 * local y de `.mcp.json`, y devuelve la statusline que había antes.
 */
export async function removeAgentIntegration({ project = ".", apply = false } = {}) {
  const root = await resolveProject(project);
  const paths = integrationPaths(root);
  const local = await readOptional(paths.local);
  const previous = await readOptional(paths.previousStatusline);
  const saved = savedSettings(await readOptional(paths.previousSession));
  const mcp = mcpWithoutNilo(await readOptional(paths.mcp));
  const codexHooks = await readOptional(paths.codexHooks);
  const codexConfig = await readText(paths.codexConfig);
  const modelProfile = await projectModelProfile(root);
  const record = seededIntegrationRecord(await readOptional(paths.record), { local: local ?? {}, codexConfig, root, modelProfile });
  const written = { claude: record?.written?.claude ?? {}, codex: record?.written?.codex ?? {} };
  const result = { status: apply ? "removed" : "preview", settings: ".claude/settings.local.json",
    statusline_restored: Boolean(previous?.statusLine), mcp_server_removed: Boolean(mcp),
    codex_removed: Boolean(codexHooks) || hasNiloSettings(codexConfig ?? "") };
  if (!apply) return result;
  await changingProtection(root, async () => {
    result.native_profiles_removed = (await removeNativeProfiles(root, [...DELEGATE_ROLE_IDS, ...RETIRED_ROLE_IDS])).map((role) => `nilo-${role}`);
    if (codexHooks) {
      const hooks = withoutNiloHooks(codexHooks.hooks);
      const rest = { ...codexHooks, hooks };
      if (!Object.keys(hooks).length) delete rest.hooks;
      if (Object.keys(rest).length) await writeJsonAtomic(paths.codexHooks, rest); else await rm(paths.codexHooks, { force: true });
    }
    await rm(paths.codexRules, { force: true });
    // Su carpeta puede llevar reglas del propietario: sólo se va vacía.
    await rmdir(dirname(paths.codexRules)).catch((error) => { if (!["ENOENT", "ENOTEMPTY", "EEXIST", "EPERM"].includes(error.code)) throw error; });
    if (codexConfig !== null) {
      const keys = managedKeys(codexWrites(), written.codex);
      const cleaned = withCodexSettings(codexConfig, removedSettings({ current: codexSettingValues(codexConfig, keys), written: written.codex, saved: saved.codex }));
      if (cleaned.text) await writeFile(paths.codexConfig, cleaned.text, "utf8"); else await rm(paths.codexConfig, { force: true });
    }
    if (local) {
      const keys = managedKeys(claudeWrites(root, modelProfile), written.claude);
      const cleaned = withClaudeValues(withoutNiloEntries(local),
        removedSettings({ current: claudeValues(local, keys), written: written.claude, saved: saved.claude }));
      if (previous?.statusLine) cleaned.statusLine = previous.statusLine;
      await writeJsonAtomic(paths.local, cleaned);
    }
    if (mcp) await writeMcpWithoutNilo(paths.mcp, mcp);
    await rm(paths.previousStatusline, { force: true });
    await rm(paths.previousSession, { force: true });
    await rm(paths.record, { force: true });
  });
  return result;
}
