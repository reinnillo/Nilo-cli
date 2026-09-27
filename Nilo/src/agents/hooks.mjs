import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join, relative, resolve } from "node:path";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { readJson, writeJsonAtomic } from "#core/json";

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
 * Igual que los perfiles de subagente, esto es opt-in y explícito: ni init ni
 * upgrade lo crean, porque escribe en `.claude`, que es del propietario.
 */

// El marcador tiene que reconocer la ruta tal como quedó escrita, y en Windows
// eso lleva `\`. Compararla con `/` hacía que un segundo sync no reconociera su
// propio hook y acumulara una copia por ejecución.
const MARKER = /[\\/]hooks[\\/]claude-(?:context-hook|write-gate|git-guard|index-hook|relay-hook)\.mjs/i;

/**
 * Qué se reancla y qué se vigila.
 *
 * `SessionStart` cubre también el `/clear`, y `PreCompact` mete el estado en el
 * resumen que la compactación va a conservar. `PreToolUse` sobre las
 * herramientas de escritura consulta el write_set en el momento del edit, no
 * después. El matcher de PreCompact acepta "manual"/"auto": sin matcher aplica a
 * los dos, que es lo que se quiere.
 */
const EVENTS = Object.freeze([
  { event: "SessionStart", handler: "context" },
  { event: "UserPromptSubmit", handler: "context" },
  { event: "PreCompact", handler: "context" },
  { event: "PreToolUse", handler: "write", matcher: "Edit|Write|NotebookEdit" },
  // Identidad Git (G3): antes de git commit, git push y gh.
  { event: "PreToolUse", handler: "git", matcher: "Bash" },
  // Índice del proyecto (K5): tras cada edición, sólo el fichero tocado.
  { event: "PostToolUse", handler: "index", matcher: "Edit|Write|NotebookEdit" },
  // Relevo autónomo (A1): presencia del propietario, arranque de un relevo y la
  // decisión al terminar cada turno.
  { event: "UserPromptSubmit", handler: "relay" },
  { event: "SessionStart", handler: "relay" },
  { event: "Stop", handler: "relay" },
]);

const HANDLERS = Object.freeze({
  context: { file: "claude-context-hook.mjs", template: "claude-context-hook.mjs" },
  write: { file: "claude-write-gate.mjs", template: "claude-write-gate.mjs" },
  git: { file: "claude-git-guard.mjs", template: "claude-git-guard.mjs" },
  index: { file: "claude-index-hook.mjs", template: "claude-index-hook.mjs" },
  // Lanzar un relevo abre una sesión con `claude --bg` y regenera el HANDOFF:
  // necesita más margen que un reanclaje.
  relay: { file: "claude-relay-hook.mjs", template: "claude-relay-hook.mjs", timeout: 120 },
  // No es un hook: la statusline recibe la ventana y el uso reales del modelo,
  // que ningún hook recibe, y los deja para `next`.
  statusline: { file: "claude-statusline.mjs", template: "claude-statusline.mjs" },
});

/**
 * Permisos: el flujo se para en cada comando porque nadie declaró cuáles son suyos.
 *
 * El ciclo de una unit son decenas de comandos `nilo` encadenados —next, claim,
 * delegation:add, code:run:*, quality:*, close— y el proveedor pide confirmación
 * para cada uno porque no sabe distinguirlos de cualquier otro comando de shell.
 * El resultado es un flujo que se anuncia autónomo y en la práctica interrumpe al
 * propietario en cada paso, hasta que deja de leer lo que aprueba. Eso no es
 * gobierno: es ruido que entrena a decir que sí.
 *
 * Estos son los comandos que Nilo ya gobierna por sí mismo. Ninguno concede
 * autoridad: cada uno vuelve a comprobar claim, delegación, alcance y
 * aislamiento, y falla cerrado si algo falta. Autorizarlos aquí no relaja ningún
 * gate; sólo deja de preguntar por lo que el propio arnés ya verifica.
 */
export const FLOW_COMMANDS = Object.freeze([
  // Estado y diagnóstico: no mutan nada.
  "next", "status", "status:consumer", "context", "context:build", "claims", "history", "metrics",
  "doctor", "validate", "filesystem:doctor", "roles:list", "roles:doctor", "agents:doctor",
  "execution:doctor", "quality:doctor", "storage:doctor", "knowledge:doctor", "skills:doctor",
  "code:run:show", "code:run:log", "code:run:brief", "work:list", "work:review", "work:placement",
  "work:search", "work:plan", "work:definition-report", "finding:list", "skills:list", "session:list",
  "delegation:list", "knowledge:search", "knowledge:fact:list", "quality:validation:list",
  "storage:list", "storage:inspect", "usage:report", "logs:discover", "candidate:list",
  "connectors:list", "connectors:doctor", "memory:audit", "security:verify", "knowledge:survey",
  "work:verify", "git:identity:show", "relay:status", "relay:report",
  // Índice del proyecto: derivado y descartable, sólo escribe .Nilo/runtime/index.
  "index", "find", "outline", "related", "where", "brief", "guide",
  // Avance del ciclo: cada uno exige su propio claim, delegación y evidencia.
  "session:start", "delegation:add", "delegation:complete", "claim", "claim:planning", "heartbeat",
  "release", "history:record", "await:owner", "await:owner:resolve", "work:add", "work:place", "work:profile",
  "work:amend", "work:plan:write", "work:plan:status",
  "project:explore", "generate", "code:unit:validate", "external:contract:show", "code:run:start", "code:run:develop", "code:run:recover", "code:run:reopen",
  "code:run:audit", "code:run:debug:open", "code:run:debug", "quality:plan", "quality:run",
  "candidate:isolate", "candidate:release", "audit:create", "audit:verify", "finding:add",
  "finding:resolve", "finding:verify", "close:prepare", "close", "harness:feedback", "harness:feedback:list", "harness:feedback:show", "harness:feedback:comment",
  "docs:ensure", "execution:plan", "execution:run", "quality:validation:add", "knowledge:init",
  "knowledge:propose", "knowledge:reconcile", "knowledge:fact:reconcile", "skills:request",
  "storage:init", "storage:submit", "storage:run", "storage:review", "storage:update",
  "usage:import", "logs:request",
]);

/**
 * Lo que nunca se autoriza por adelantado, y por qué.
 *
 * No es una lista de comandos peligrosos: es la frontera del rol. Cada uno
 * concede autoridad (aislamiento, red, credenciales, conocimiento publicado,
 * capacidades nuevas) o cambia la instalación. Que el propietario los apruebe uno
 * a uno es el gate, no una molestia que convenga quitar.
 */
export const OWNER_GATE_COMMANDS = Object.freeze([
  "init", "mount", "setup", "setup:plan", "setup:apply", "uninstall", "upgrade", "upgrade:rollback",
  "upgrade:verify", "legacy:migrate", "legacy:migrate:rollback", "storage:upgrade",
  "agents:hooks:sync", "agents:profiles:sync", "agents:sync",
  "quality:runner:configure", "quality:runner:repair", "test:postgres:provision", "test:postgres:release", "quality:approve", "execution:approve", "execution:rebind", "security:authorize",
  "knowledge:share", "knowledge:approve", "knowledge:import", "memory:purge", "external:contract:record",
  "skills:approve", "skills:install", "skills:register",
  "connectors:register", "connectors:approve", "connectors:revoke",
  "work:risk", "work:migrate", "knowledge:fact:publish", "quality:validation:remove",
  "work:reconcile", "work:archive", "history:migrate", "work:index:rebuild",
  "finding:accept-limitation",
  // El perfil del propietario es su identidad y sus permisos de antemano:
  // autorizar su escritura por adelantado anularía el único gate que lo protege.
  "owner:show", "owner:set", "owner:key:init", "owner:sign", "owner:waive", "owner:attest-evidence", "owner:revoke",
  // Escribe en .git/config del propietario: la cuenta de cada repo la decide él.
  "git:identity:apply", "git:hooks:install", "git:identity:check",
  // La autonomía y el relevo vivo son del propietario: detenerlo corta trabajo en curso.
  "agents:autonomy", "relay:stop",
]);

/**
 * Ni flujo ni gate: comandos que no pertenecen al ciclo de una unit.
 *
 * Se declaran para que ningún comando quede sin clasificar por olvido, que es
 * como una lista escrita a mano se desincroniza de la CLI.
 */
export const OUT_OF_FLOW_COMMANDS = Object.freeze(["dashboard", "storage:watch", "git:credential", "git:identity:guard", "mcp",
  // Los invocan los hooks de Claude Code y el propio relevo, no un agente.
  "relay:hook", "relay:watch"]);

/** Bloqueos seguidos del hook Stop que Claude Code admite en un proyecto de Nilo. */
export const STOP_HOOK_BLOCK_CAP = 40;

/** Prefijo exacto y prefijo con argumentos: el proveedor distingue las dos formas. */
function permissionRules() {
  return FLOW_COMMANDS.flatMap((command) => [`Bash(nilo ${command})`, `Bash(nilo ${command}:*)`]);
}

export function cliEntry() {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "bin", "nilo.mjs");
}

/** Sólo las entradas que Nilo se atribuye; el resto del settings.json es ajeno. */
function isNiloHook(entry) {
  return (entry?.hooks ?? []).some((hook) => typeof hook?.command === "string" && MARKER.test(hook.command));
}

function hookEntry(handlerPath, matcher, timeout = 15) {
  const entry = { hooks: [{ type: "command", command: `"${process.execPath}" "${handlerPath}"`, timeout }] };
  return matcher ? { matcher, ...entry } : entry;
}

/**
 * Registro opt-in del servidor MCP de sólo lectura (M1) en `.mcp.json`, la
 * configuración MCP del proyecto. Los servidores que el propietario ya tenía se
 * conservan tal cual; sólo la entrada `nilo` es de Nilo.
 */
async function mcpRegistration(root) {
  const path = join(root, ".mcp.json");
  const current = (await exists(path)) ? await readJson(path) : {};
  const servers = { ...(current.mcpServers ?? {}) };
  const preserved = Object.keys(servers).filter((name) => name !== "nilo").length;
  servers.nilo = { command: process.execPath, args: [cliEntry(), "mcp", "--project", root] };
  return { path, document: { ...current, mcpServers: servers },
    summary: { path: ".mcp.json", server: "nilo", preserved_servers: preserved, read_only: true } };
}

export async function syncClaudeHooks({ project = ".", apply = false, mcp = false } = {}) {
  const root = await resolveProject(project);
  const { harness } = harnessPaths(root);
  const directory = join(harness, "hooks");
  const settingsPath = join(root, ".claude", "settings.json");

  const handlers = {};
  for (const [name, definition] of Object.entries(HANDLERS)) {
    const template = await readFile(new URL(`../../templates/nilo/${definition.template}`, import.meta.url), "utf8");
    handlers[name] = { path: join(directory, definition.file), content: template.replaceAll("{{NILO_CLI}}", cliEntry()) };
  }

  const current = (await exists(settingsPath)) ? await readJson(settingsPath) : {};
  const hooks = { ...(current.hooks ?? {}) };
  // Se conservan los hooks del propietario y se reemplazan sólo los de Nilo,
  // para que un segundo sync no acumule copias. Un evento puede llevar varios
  // de Nilo (PreToolUse: escritura y Git), así que se agrupan por evento.
  for (const event of new Set(EVENTS.map((entry) => entry.event))) {
    const others = (hooks[event] ?? []).filter((entry) => !isNiloHook(entry));
    hooks[event] = [...others, ...EVENTS.filter((entry) => entry.event === event).map(({ handler, matcher }) => hookEntry(handlers[handler].path, matcher, HANDLERS[handler].timeout))];
  }
  // Las reglas del propietario se conservan tal cual y las de Nilo no se
  // duplican: este sync se ejecuta más de una vez sobre el mismo settings.json.
  const permissions = { ...(current.permissions ?? {}) };
  const rules = permissionRules();
  const owned = new Set(rules);
  const preservedAllow = (permissions.allow ?? []).filter((rule) => !owned.has(rule));
  permissions.allow = [...preservedAllow, ...rules];
  // Los agentes leen errores estructurados (E1): código, lo que falta y el
  // comando que lo arregla, en vez de prosa que interpretar. Y salida compacta
  // (X3): identificadores, rutas y resultado, con ref al documento completo.
  // La sesión y sus subagentes heredan este env; el resto del del propietario
  // se conserva.
  // El hook Stop hace seguir a la sesión mientras el trabajo avance (A2); el
  // tope de Claude Code (8 bloqueos seguidos) cortaría una unit a medias.
  const next = { ...current, hooks, permissions, env: { ...(current.env ?? {}), NILO_JSON_ERRORS: "1", NILO_AGENT: "1",
    CLAUDE_CODE_STOP_HOOK_BLOCK_CAP: String(STOP_HOOK_BLOCK_CAP) } };

  const result = { status: apply ? "configured" : "preview", provider: "claude",
    events: EVENTS.map(({ event, matcher }) => (matcher ? { event, matcher } : { event })),
    handlers: Object.fromEntries(Object.entries(handlers).map(([name, entry]) => [name, relative(root, entry.path).replaceAll("\\", "/")])),
    settings: relative(root, settingsPath).replaceAll("\\", "/"),
    cli: cliEntry(), policy: "explicit-sync-only", json_errors: true, agent_output: "compact",
    // El gate de escritura pregunta: ampliar el alcance de una unit es una
    // decisión del propietario, no un efecto secundario del edit. La única
    // denegación es el perfil del propietario, que sólo cambia con owner:set.
    write_gate: "ask; deny-owner-profile",
    // El flujo deja de pedir permiso paso a paso, y lo que sí es decisión del
    // propietario sigue preguntando porque no está en la lista.
    permissions: { allowed_commands: FLOW_COMMANDS.length, rules: rules.length,
      preserved_allow: preservedAllow.length, owner_gates: [...OWNER_GATE_COMMANDS] },
    preserved_hooks: Object.fromEntries(EVENTS.map(({ event }) => [event,
      (current.hooks?.[event] ?? []).filter((entry) => !isNiloHook(entry)).length])) };
  const registration = mcp ? await mcpRegistration(root) : null;
  result.mcp = registration ? registration.summary : { registered: false, how: "nilo agents:hooks:sync --mcp --apply" };
  if (!apply) return result;
  if (registration) await writeJsonAtomic(registration.path, registration.document);

  await mkdir(directory, { recursive: true });
  for (const entry of Object.values(handlers)) await writeFile(entry.path, entry.content, "utf8");
  await mkdir(dirname(settingsPath), { recursive: true });
  await writeJsonAtomic(settingsPath, next);
  return result;
}
