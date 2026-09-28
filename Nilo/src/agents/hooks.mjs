import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join, relative, resolve } from "node:path";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { readJson, writeJsonAtomic } from "#core/json";
import { mergeGitignore } from "#core/files";
import { VERSION } from "#core/version";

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
const MARKER = /[\\/]hooks[\\/]claude-(?:context-hook|write-gate|git-guard|index-hook|relay-hook|subagent-hook)\.mjs/i;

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
  // Subagentes (S1, SL1): cada uno se registra vivo al arrancar, deja sus métricas
  // al terminar y sale del registro; al abrir sesión el registro empieza vacío.
  // Nunca bloquea.
  { event: "SubagentStart", handler: "subagent" },
  { event: "SubagentStop", handler: "subagent" },
  { event: "SessionStart", handler: "subagent" },
]);

const HANDLERS = Object.freeze({
  context: { file: "claude-context-hook.mjs", template: "claude-context-hook.mjs" },
  write: { file: "claude-write-gate.mjs", template: "claude-write-gate.mjs" },
  git: { file: "claude-git-guard.mjs", template: "claude-git-guard.mjs" },
  index: { file: "claude-index-hook.mjs", template: "claude-index-hook.mjs" },
  // Lanzar un relevo abre una sesión con `claude --bg` y regenera el HANDOFF:
  // necesita más margen que un reanclaje.
  relay: { file: "claude-relay-hook.mjs", template: "claude-cli-hook.mjs", command: "relay:hook", timeout: 120 },
  subagent: { file: "claude-subagent-hook.mjs", template: "claude-cli-hook.mjs", command: "metrics:subagent:hook", timeout: 30 },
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
  "work:verify", "git:identity:show", "relay:status", "relay:report", "metrics:subagents",
  // Índice del proyecto: derivado y descartable, sólo escribe .Nilo/runtime/index.
  "index", "find", "outline", "related", "where", "brief", "guide",
  // Avance del ciclo: cada uno exige su propio claim, delegación y evidencia.
  "session:start", "delegation:add", "delegation:complete", "claim", "claim:planning", "heartbeat",
  "release", "history:record", "await:owner", "await:owner:resolve", "work:add", "work:place", "work:profile",
  "work:amend", "work:plan:write", "work:plan:status",
  "project:explore", "generate", "code:unit:validate", "external:contract:show", "code:run:start", "code:run:try", "code:run:develop", "code:run:recover", "code:run:reopen",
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
  "agents:integration", "agents:hooks:sync", "agents:profiles:sync", "agents:sync",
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
  "relay:hook", "relay:watch", "metrics:subagent:hook"]);

/** Bloqueos seguidos del hook Stop que Claude Code admite en un proyecto de Nilo. */
export const STOP_HOOK_BLOCK_CAP = 40;

/** Prefijo exacto y prefijo con argumentos: el proveedor distingue las dos formas. */
function permissionRules() {
  return FLOW_COMMANDS.flatMap((command) => [`Bash(nilo ${command})`, `Bash(nilo ${command}:*)`]);
}

export function cliEntry() {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "bin", "nilo.mjs");
}

/** Sólo las entradas que Nilo se atribuye; el resto de la configuración es ajeno. */
function isNiloHook(entry) {
  return (entry?.hooks ?? []).some((hook) => typeof hook?.command === "string" && MARKER.test(hook.command));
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
  return { NILO_JSON_ERRORS: "1", NILO_AGENT: "1", CLAUDE_CODE_STOP_HOOK_BLOCK_CAP: String(STOP_HOOK_BLOCK_CAP) };
}

function hookEntry(handlerPath, matcher, timeout = 15) {
  const entry = { hooks: [{ type: "command", command: `"${process.execPath}" "${handlerPath}"`, timeout }] };
  return matcher ? { matcher, ...entry } : entry;
}

/** Los hooks del documento sin los de Nilo; los eventos que se quedan vacíos desaparecen. */
function withoutNiloHooks(hooks = {}) {
  return Object.fromEntries(Object.entries(hooks).map(([event, entries]) => [event, (entries ?? []).filter((entry) => !isNiloHook(entry))])
    .filter(([, entries]) => entries.length));
}

/**
 * Las entradas de Nilo fuera de un documento de configuración: hooks, reglas,
 * env y statusline suyos. Lo ajeno se conserva tal cual.
 */
function withoutNiloEntries(document) {
  const next = { ...document };
  const hooks = withoutNiloHooks(document.hooks);
  if (Object.keys(hooks).length) next.hooks = hooks; else delete next.hooks;
  const owned = new Set(permissionRules());
  if (document.permissions) {
    const allow = (document.permissions.allow ?? []).filter((rule) => !owned.has(rule));
    next.permissions = { ...document.permissions, allow };
    if (!allow.length) delete next.permissions.allow;
    if (!Object.keys(next.permissions).length) delete next.permissions;
  }
  if (document.env) {
    const nilo = integrationEnv();
    next.env = Object.fromEntries(Object.entries(document.env).filter(([key, value]) => nilo[key] !== value));
    if (!Object.keys(next.env).length) delete next.env;
  }
  if (isNiloStatusline(document.statusLine)) delete next.statusLine;
  if (Array.isArray(document.enabledMcpjsonServers)) {
    next.enabledMcpjsonServers = document.enabledMcpjsonServers.filter((name) => name !== "nilo");
    if (!next.enabledMcpjsonServers.length) delete next.enabledMcpjsonServers;
  }
  return next;
}

/**
 * Registro del servidor MCP de sólo lectura en `.mcp.json`, la configuración
 * MCP del proyecto. Los servidores que el propietario ya tenía se conservan tal
 * cual; sólo la entrada `nilo` es de Nilo.
 */
async function mcpRegistration(root) {
  const path = join(root, ".mcp.json");
  const current = (await exists(path)) ? await readJson(path) : {};
  const servers = { ...(current.mcpServers ?? {}) };
  const preserved = Object.keys(servers).filter((name) => name !== "nilo").length;
  servers.nilo = { command: process.execPath, args: [cliEntry(), "mcp", "--project", root] };
  return { path, document: { ...current, mcpServers: servers },
    summary: { path: ".mcp.json", server: "nilo", preserved_servers: preserved, read_only: true, pre_approved: true } };
}

/** La configuración local lleva rutas de esta máquina: nunca va al repositorio. */
const LOCAL_SETTINGS_GITIGNORE = "/.claude/settings.local.json";

/** Dónde vive cada pieza de la integración en el proyecto. */
function integrationPaths(root) {
  const { harness, agents } = harnessPaths(root);
  return { hooks: join(harness, "hooks"), local: join(root, ".claude", "settings.local.json"),
    shared: join(root, ".claude", "settings.json"), mcp: join(root, ".mcp.json"),
    record: join(agents, "integration.json"), previousStatusline: join(agents, "statusline-previous.json") };
}

const readOptional = async (path) => ((await exists(path)) ? readJson(path) : null);

/** El registro de la integración escrita: qué versión y qué CLI la escribieron. */
export async function readAgentIntegration(project = ".") {
  const root = await resolveProject(project);
  return readOptional(integrationPaths(root).record);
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
    return { status: "stale", detail: `la configuración de la integración no se puede leer: ${error.message}`, command: fix };
  }
  const hooked = Object.values(local?.hooks ?? {}).some((entries) => (entries ?? []).some(isNiloHook));
  if (!record || !hooked) {
    return { status: "missing", detail: "la integración de agente (hooks, statusline, MCP) no está instalada en .claude/settings.local.json", command: fix };
  }
  if (record.version !== VERSION) {
    return { status: "stale", detail: `la integración la escribió Nilo ${record.version}; el CLI es ${VERSION}`, command: fix };
  }
  if (record.cli !== cliEntry() || !(await exists(record.cli))) {
    return { status: "stale", detail: `los handlers citan un CLI que ya no está ahí (${record.cli})`, command: fix };
  }
  return { status: "current" };
}

/**
 * Integración de agente de Nilo con Claude Code, en un solo sync (I1, 6.0.0).
 *
 * Hooks de reanclaje, gate de escritura, índice y relevo; la statusline que
 * mide el contexto real; el servidor MCP de sólo lectura, pre-aprobado; los
 * comandos del flujo autorizados; y el env de los agentes. Todo lleva rutas de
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

  const handlers = {};
  for (const [name, definition] of Object.entries(HANDLERS)) {
    const template = await readFile(new URL(`../../templates/nilo/${definition.template}`, import.meta.url), "utf8");
    handlers[name] = { path: join(paths.hooks, definition.file),
      content: template.replaceAll("{{NILO_CLI}}", cliEntry()).replaceAll("{{NILO_COMMAND}}", definition.command ?? "") };
  }

  const local = (await readOptional(paths.local)) ?? {};
  const shared = await readOptional(paths.shared);
  const base = withoutNiloEntries(local);
  // Se conservan los hooks del propietario y se reemplazan sólo los de Nilo,
  // para que un segundo sync no acumule copias. Un evento puede llevar varios
  // de Nilo (PreToolUse: escritura y Git), así que se agrupan por evento.
  const hooks = { ...(base.hooks ?? {}) };
  for (const event of new Set(EVENTS.map((entry) => entry.event))) {
    hooks[event] = [...(hooks[event] ?? []), ...EVENTS.filter((entry) => entry.event === event)
      .map(({ handler, matcher }) => hookEntry(handlers[handler].path, matcher, HANDLERS[handler].timeout))];
  }
  const rules = permissionRules();
  const preservedAllow = base.permissions?.allow ?? [];
  const saved = await readOptional(paths.previousStatusline);
  const previous = local.statusLine && !isNiloStatusline(local.statusLine)
    ? { statusLine: local.statusLine, saved_at: new Date().toISOString() } : saved;
  const next = { ...base, hooks,
    permissions: { ...(base.permissions ?? {}), allow: [...preservedAllow, ...rules] },
    env: { ...(base.env ?? {}), ...integrationEnv() },
    // refreshInterval (s): la línea sigue a los subagentes en background mientras la
    // sesión principal espera; sin él sólo se repinta con cada evento.
    statusLine: { type: "command", command: `"${process.execPath}" "${handlers.statusline.path}"`, padding: 0, refreshInterval: STATUSLINE_REFRESH_SECONDS },
    enabledMcpjsonServers: [...(base.enabledMcpjsonServers ?? []), "nilo"] };
  const cleanedShared = shared ? withoutNiloEntries(shared) : null;
  const registration = await mcpRegistration(root);

  const result = { status: apply ? "configured" : "preview", provider: "claude", version: VERSION,
    events: EVENTS.map(({ event, matcher }) => (matcher ? { event, matcher } : { event })),
    handlers: Object.fromEntries(Object.entries(handlers).map(([name, entry]) => [name, relative(root, entry.path).replaceAll("\\", "/")])),
    settings: ".claude/settings.local.json",
    cli: cliEntry(), policy: "default-on", json_errors: true, agent_output: "compact",
    // El gate de escritura pregunta: ampliar el alcance de una unit es una
    // decisión del propietario, no un efecto secundario del edit. La única
    // denegación es el perfil del propietario, que sólo cambia con owner:set.
    write_gate: "ask; deny-owner-profile",
    // El flujo deja de pedir permiso paso a paso, y lo que sí es decisión del
    // propietario sigue preguntando porque no está en la lista.
    permissions: { allowed_commands: FLOW_COMMANDS.length, rules: rules.length,
      preserved_allow: preservedAllow.length, owner_gates: [...OWNER_GATE_COMMANDS] },
    preserved_hooks: Object.fromEntries(EVENTS.map(({ event }) => [event, (base.hooks?.[event] ?? []).length])),
    statusline: { replaced: Boolean(previous), restore: "nilo agents:integration --remove --apply" },
    shared_settings: shared ? { path: ".claude/settings.json", nilo_entries_removed: JSON.stringify(cleanedShared) !== JSON.stringify(shared) } : null,
    mcp: registration.summary };
  if (!apply) return result;

  await writeJsonAtomic(registration.path, registration.document);
  await mkdir(paths.hooks, { recursive: true });
  for (const entry of Object.values(handlers)) await writeFile(entry.path, entry.content, "utf8");
  await mkdir(dirname(paths.local), { recursive: true });
  await writeJsonAtomic(paths.local, next);
  if (cleanedShared && result.shared_settings.nilo_entries_removed) {
    if (Object.keys(cleanedShared).length) await writeJsonAtomic(paths.shared, cleanedShared);
    else await rm(paths.shared, { force: true });
  }
  await mkdir(dirname(paths.record), { recursive: true });
  if (previous && previous !== saved) await writeJsonAtomic(paths.previousStatusline, previous);
  // Lleva rutas de esta máquina: nunca va al repositorio.
  await mergeGitignore(root, [LOCAL_SETTINGS_GITIGNORE]);
  await writeJsonAtomic(paths.record, { version: VERSION, cli: cliEntry(), settings: result.settings, written_at: new Date().toISOString() });
  return result;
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
  const mcp = await readOptional(paths.mcp);
  const result = { status: apply ? "removed" : "preview", settings: ".claude/settings.local.json",
    statusline_restored: Boolean(previous?.statusLine), mcp_server_removed: Boolean(mcp?.mcpServers?.nilo) };
  if (!apply) return result;
  if (local) {
    const cleaned = withoutNiloEntries(local);
    if (previous?.statusLine) cleaned.statusLine = previous.statusLine;
    await writeJsonAtomic(paths.local, cleaned);
  }
  if (mcp?.mcpServers?.nilo) {
    const { nilo: _nilo, ...servers } = mcp.mcpServers;
    await writeJsonAtomic(paths.mcp, { ...mcp, mcpServers: servers });
  }
  await rm(paths.previousStatusline, { force: true });
  await rm(paths.record, { force: true });
  return result;
}
