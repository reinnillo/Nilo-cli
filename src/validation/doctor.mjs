import { either, p, t } from "#core/texts";
import { looseRuntime, sizeText } from "#work/runtime-areas";
import { backupCopies } from "#work/runtime-cleanup";
import { access, readFile } from "node:fs/promises";
import { constants } from "node:fs";
import { join, resolve } from "node:path";
import { describeTasks, heavyTasks, machineMemory } from "#core/machine-load";
import { abandonedWork } from "#core/owned-command";
import { RAISE_WATCH_LIMIT, folderWatchProblem } from "#core/watch-folders";
import { scmFor } from "#core/scm";
import { headId as snapshotHead } from "#core/snapshot";
import { instructionBlockRange, managedContentMatches } from "#install/install";
import { agentIntegrationStatus } from "#agents/hooks";
import { reachableRemedy } from "#governance/project-guards";
import { agentReach } from "#governance/agent-reach";
import { PROTECTION_REMEDY, checkProtection, describeProtection, pendingProtection } from "#governance/host-protection";
import { minimumFreeMemory } from "#agents/admission";
import { agentAccounts } from "#agents/agent-accounts";
import { observeHookTrust } from "#agents/hook-trust";
import { claudeMemory } from "#agents/native-memory";
import { indexBudget, memoryEntries } from "#knowledge/memory";
import { memoryDeliveryEvidence } from "#agents/memory-delivery";
import { roleConfinement } from "#agents/external-providers";
import { accountFile, machineProject, parseAccount, projectAccounts, readMachine, readRegistry, tokenExpiry } from "#autonomy/machine";
import { chosenTerminals, overridingCredentials } from "#autonomy/accounts";
import { reproveAutonomy } from "#autonomy/autonomy";
import { chatStatus } from "#chat/listen";
import { readProjectDocker } from "#execution/docker-access";
import { projectDockerStatus } from "#execution/project-docker";
import { probeFailures } from "#autonomy/install-probe";

async function exists(path) {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * El control de versiones que declara la configuración para la raíz, y si puede
 * medir, con los repos git que hay bajo ella (U2, 16.0.0). Con git sin
 * repositorio el flujo no puede medir ni congelar: se dice la salida.
 */
async function versionControlCheck(root) {
  let check = rootVersionControl(root);
  if (check.status === "PASS") {
    // Un repositorio donde aún no se puede guardar nada no está listo (PC1, 1.8.0).
    const ready = await scmFor(root).readiness();
    if (!ready.ok) check = { id: "git", status: "WARN", detail: ready.detail, command: ready.command };
  }
  const nested = scmFor(root).repositories().filter((repository) => repository.path !== ".").map((repository) => repository.path);
  return nested.length ? { ...check, detail: t`${check.detail}; y ${nested.length} repo(s) git bajo la raíz: ${nested.join(", ")}` } : check;
}

function rootVersionControl(root) {
  const scm = scmFor(root);
  if (scm.name === "none") {
    const head = snapshotHead(root);
    return { id: "git", status: head ? "PASS" : "WARN", detail: head
      ? t`sin git (scm.provider none): Nilo mide y congela con instantáneas propias; cabeza ${head.slice(0, 12)}`
      : t("sin git (scm.provider none) y sin instantánea base: nilo scm:use --provider none la crea") };
  }
  // Un proyecto dentro de un repositorio que no empieza en él no se mide: el error dice por qué y qué hacer.
  let available;
  try { available = scm.available(); } catch (error) { return { id: "git", status: "WARN", detail: error.message }; }
  return available
    ? { id: "git", status: "PASS", detail: t("scm.provider git y la raíz es un repositorio") }
    : { id: "git", status: "WARN", detail: t("scm.provider git y la raíz no es un repositorio: el flujo no puede medir ni congelar. ",
      "git init, o nilo scm:use --provider none para medir con instantáneas de Nilo") };
}

async function instructionCheck(root) {
  const path = join(root, "AGENTS.md");
  let content;
  try { content = await readFile(path); } catch (error) {
    if (error.code === "ENOENT") return { id: "agents", status: "WARN", detail: t`${path}: ausente` };
    throw error;
  }
  let manifest;
  try { manifest = JSON.parse(await readFile(join(root, ".Nilo", "manifest.json"), "utf8")); } catch (error) {
    if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
    return { id: "agents", status: "WARN", detail: t`${path}: manifiesto ausente o inválido; adaptador no verificable` };
  }
  const entry = Array.isArray(manifest?.managed) ? manifest.managed.find((item) => item?.path === "AGENTS.md") : null;
  if (!/^[a-f0-9]{64}$/.test(entry?.sha256 ?? "")) {
    return { id: "agents", status: "WARN", detail: t`${path}: manifiesto sin hash del adaptador; no verificable` };
  }
  const text = content.toString("utf8");
  const range = instructionBlockRange(text);
  const foreign = range && (text.slice(0, range.start) + text.slice(range.end)).trim();
  return { id: "agents", status: "WARN", detail: managedContentMatches(entry, content)
    ? t`${path}: adaptador instalado; carga por el host no verificada${either(foreign, "; instrucciones ajenas activas: revisa posibles conflictos", "")}`
    : t`${path}: difiere del adaptador gestionado; procedencia y carga no verificadas` };
}

export async function doctor(project = ".", { probe = false, reprove = reproveAutonomy } = {}) {
  const root = resolve(project);
  const checks = [];
  const configPath = join(root, ".Nilo", "config.json");
  const currentPath = join(root, ".Nilo", "CURRENT.json");
  let config = null;
  if (await exists(configPath)) {
    try {
      config = JSON.parse(await readFile(configPath, "utf8"));
    } catch {
      config = null;
    }
  }

  checks.push({ id: "node", status: "PASS", detail: process.version });
  checks.push(await versionControlCheck(root));
  checks.push({ id: "config", status: (await exists(configPath)) ? "PASS" : "FAIL", detail: configPath });
  checks.push({ id: "current", status: (await exists(currentPath)) ? "PASS" : "FAIL", detail: currentPath });
  // Las vistas humanas son derivadas y pueden no existir en una instalación
  // limpia; su ausencia no es corrupción del estado administrado.
  const instructions = await instructionCheck(root);
  if (await exists(join(root, "AGENTS.override.md"))) {
    instructions.detail += t("; AGENTS.override.md en esta raíz puede desplazar AGENTS.md en Codex; revisa su contenido");
  }
  instructions.detail += t("; instrucciones globales, anidadas y contexto previo no inspeccionados");
  checks.push(instructions);

  // La integración de agente y sus hooks, comparados con lo que genera Nilo (I3, 21.1.0): un hook
  // que falta o difiere ya no decide lo que Nilo cree, y el remedio es el mismo venga de donde venga.
  if (await exists(configPath)) {
    const integration = await agentIntegrationStatus(root);
    checks.push(integration.status === "current"
      ? { id: "agent-integration", status: "PASS", detail: t("hooks, statusline y perfiles como los genera esta versión") }
      : reachableRemedy({ id: "agent-integration", status: "WARN", ...(integration.code ? { code: integration.code } : {}), detail: integration.detail, command: integration.command }));
    // El tamaño de la memoria no es un fallo (MEM2, 1.4.0): se informa de él y de lo que la vista deja fuera.
    let memoryIssue; let size = ""; let essential = null;
    try {
      const view = indexBudget(await memoryEntries(root, { readOnly: true }));
      essential = view.state;
      size = t`la memoria tiene ${view.entries} entradas en ${view.topics} temas; ${view.means}`;
      // Lo que se sabe es si está puesto; que Claude lo obedezca depende de que la carpeta sea de confianza (ME1, 1.8.2).
      const native = await claudeMemory(root);
      size += native.off ? t("; la memoria automática de Claude Code está apagada y se respeta: el índice le llega al abrir la sesión")
        : native.directed ? t("; la memoria de Claude Code está puesta en la del proyecto") : t("; la memoria de Claude Code apunta a otra carpeta");
    } catch (error) { memoryIssue = error; }
    let evidence;
    let evidenceIssue;
    try { evidence = await memoryDeliveryEvidence(root); } catch (error) { evidenceIssue = error; }
    const evidenceRemedy = evidenceIssue?.code === "MEMORY-CONTEXT-INVALID" ? `nilo memory:reset-context --session-id ${evidenceIssue.sessionId}` : null;
    const primary = evidence?.primary.map((item) => t`${item.provider}: ${item.prepared_sessions} sesiones preparadas`).join("; ");
    const pairs = evidence?.combinations.map((item) => t`${item.host}→${item.executor}: ${item.prepared} preparados${item.compact ? t` (${item.compact} con memoria compacta)` : ""}, ${item.dispatch_reported} despachos comunicados`).join("; ");
    const evidenceDetail = evidenceIssue ? t`no se puede leer la evidencia de entrega: ${evidenceIssue.message}${evidenceRemedy ? t`; repara con ${evidenceRemedy}` : ""}`
      : t`registros con huella de esta versión: ${primary}; ${pairs}; la recepción real por cada anfitrión y agente no se puede verificar desde la configuración`;
    if (memoryIssue) {
      checks.push({ id: "memory-delivery", status: "FAIL", detail: `${memoryIssue.message}; ${evidenceDetail}`,
        command: memoryIssue.code === "MEMORY-TRANSACTION-PENDING" ? "nilo memory:recover" : "nilo memory:list", ...evidence });
    } else if (evidenceIssue) {
      checks.push({ id: "memory-delivery", status: "WARN", detail: t`${size}; pero ${evidenceDetail}`,
        ...(evidenceRemedy ? { command: evidenceRemedy } : {}) });
    } else {
      // Lo esencial que no cabe, o está a punto de no caber, sí pide algo (ME3, 1.8.2).
      checks.push({ id: "memory-delivery", ...(essential === "fits" ? { status: "INFO" } : { status: "WARN", command: "nilo memory:review" }), detail: `${size}; ${evidenceDetail}`, ...evidence });
    }
    // Si Codex correrá los hooks de Nilo aquí (K1, 22.8.0): se le pregunta a él (CD1, 1.8.6). La confianza es del propietario y nunca se escribe.
    const trust = await observeHookTrust(root, "codex");
    checks.push(trust.verified && trust.hooks === "trusted"
      ? { id: "codex-hooks", status: trust.pending ? "WARN" : "PASS", detail: trust.pending ? `${trust.why}; ${trust.remedy}` : trust.why }
      : trust.hooks === "trusted" ? { id: "codex-hooks", status: "INFO", detail: t`sin comprobar: ${trust.why}` }
      // Un proyecto que nunca se abrió en Codex no tiene nada que arreglar todavía.
      : trust.verified && trust.project_trusted === null ? { id: "codex-hooks", status: "INFO", detail: t`${trust.why}. Antes de usarlo aquí, ${trust.remedy}` }
      : trust.hooks === "untrusted"
        ? { id: "codex-hooks", status: "WARN", detail: t`${trust.why}. Codex no recibe roles hasta resolverlo; ${trust.remedy}` }
        : { id: "codex-hooks", status: "INFO", detail: t`sin comprobar: ${trust.why}. La protección efectiva es desconocida; ${trust.remedy}` });
    // Qué aislamiento tendrá el run de un rol de otra CLI y de dónde sale (K3, 22.8.0).
    const { confinement, confinement_source: source } = await roleConfinement(root);
    checks.push({ id: "role-run-confinement", status: "INFO", detail: t`el run de un rol de otra CLI corre con ${confinement}: ${source}` });
  }

  if (await exists(configPath)) {
    try {
      config = config ?? JSON.parse(await readFile(configPath, "utf8"));
    } catch (error) {
      checks.push({ id: "configuration-json", status: "FAIL", detail: error.message });
    }
  }

  // El token de la cuenta con que despierta el proyecto (Q2, 21.6.0): avisa desde 30 días antes de su año.
  const registered = await machineProject(root);
  const machine = registered ? await readMachine() : null;
  // Una cuenta con nombre sin credenciales en su fichero no se usa: lo lanzado trabaja con la que la CLI tenga (MC2, 1.7.3).
  const accounts = await projectAccounts(root);
  for (const { provider, name, key } of accounts.map(parseAccount)) {
    const file = await accountFile(provider, name);
    if (file.path && !file.credential) {
      checks.push({ id: "account-file", status: "WARN", detail: t(p`el proyecto trabaja con la cuenta ${key}, pero ${file.path} no existe o no trae con qué entrar: `,
        "lo que lanza Nilo usa la cuenta que la CLI tenga iniciada en esta máquina"), command: `nilo account:connect ${name}${provider === "claude" ? "" : ` --provider ${provider}`}` });
    }
    const token = tokenExpiry(await readRegistry(), key);
    if (token) checks.push({ id: "autonomy-token", status: token.warn ? "WARN" : "PASS", detail: token.why, ...(token.command ? { command: token.command } : {}) });
    // Otra credencial que manda sobre la cuenta elegida (MC4, 1.7.3).
    if (provider === "claude" && file.credential) for (const detail of await overridingCredentials(root)) checks.push({ id: "account-override", status: "WARN", detail });
  }
  // Si una terminal nueva entra de verdad con la cuenta elegida (AC1, 1.8.1): se abre una de cada tipo y se mira.
  const terminals = await chosenTerminals({ open: true });
  for (const { terminal, loads, why, command } of terminals?.shells ?? []) {
    const account = terminals.accounts.join(", ");
    checks.push({ id: "account-terminal", status: loads ? "PASS" : "WARN", detail: loads ? t`una terminal nueva de ${terminal} entra con ${account}`
      : `${t`una terminal nueva de ${terminal} no entra con ${account}, la cuenta que elegiste`}${why ? `: ${why}` : ""}`, ...(loads ? {} : { command: command ?? terminals.command }) });
  }
  // Las que reciben agentes porque lo dijo el propietario (CU4, 1.7.4): lo que se vio en su CLI, que es lo que decide el reparto.
  if (await exists(configPath)) for (const { account, roles, ready, waits, why, command } of await agentAccounts(root)) {
    checks.push({ id: "agent-account", status: ready ? "PASS" : waits ? "INFO" : "WARN", detail: ready ? t`${account} puede recibir agentes (${roles.join(", ")})${why ? `. ${why}` : ""}`
      : t`${account} no puede recibir agentes ahora (${roles.join(", ")}): ${why}`, ...(command ? { command } : {}) });
  }
  // La prueba de instalación (U3, 22.4.1): la última, o una nueva con --probe.
  if (registered) {
    const proof = probe ? await reprove() : machine.probe ?? null;
    checks.push(!proof ? { id: "autonomy-probe", status: "WARN", detail: t("la autonomía de esta máquina no tiene prueba de instalación: no se sabe si lo que lanza el timer trabajaría"), command: "nilo doctor --probe" }
      : proof.ok ? { id: "autonomy-probe", status: "PASS", detail: t`el ${proof.at}, a través del timer: lo lanzado sobrevive y la CLI de cada cuenta y nilo se encuentran` }
        : { id: "autonomy-probe", status: "WARN", detail: t`la prueba del ${proof.at} falló: ${probeFailures(proof)}`, command: "nilo doctor --probe" });
  }
  // Lo que queda en la máquina y lo pesado que corre en ella (RC2, 1.8.0).
  if (await exists(configPath)) {
    const memory = machineMemory(); const minimum = await minimumFreeMemory(root); const { running, waiting } = await heavyTasks();
    const short = minimum > 0 && memory.free_mb < minimum;
    checks.push({ id: "machine", status: short ? "WARN" : "INFO", detail: t(p`quedan ${memory.free_mb} de ${memory.total_mb} MB de memoria`,
      p`${memory.swap_free_mb === null ? "" : t` y ${memory.swap_free_mb} MB de swap`}; ${minimum ? t`Nilo deja libres ${minimum}${either(memory.decides, "", ", pero en macOS sólo lo enseña: no está comprobado qué cuenta el sistema")}` : t("sin mínimo (agent_runtime.limits.min_free_memory_mb es 0)")}. `,
      p`En marcha: ${running.length ? describeTasks(running) : t("nada pesado de Nilo")}${waiting.length ? t`; ${waiting.length} esperan su turno` : ""}`) });
  }
  // Si alguien cambió por fuera los permisos y hooks que vigilan a los agentes (PX2, 1.8.0).
  if (await exists(configPath)) {
    await checkProtection(root, { seen: t("al revisar la instalación") });
    const { outside, session } = await pendingProtection(root);
    checks.push(outside.length ? { id: "agent-protection", status: "WARN", detail: t`cambió por fuera de Nilo lo que vigila a los agentes: ${describeProtection(outside)}. Si lo reconoces, la orden lo da por bueno; si no, devuélvelo`, command: PROTECTION_REMEDY }
      : { id: "agent-protection", status: "PASS", detail: session.length ? t`lo cambió una sesión tuya, no un agente: ${describeProtection(session)}` : t("nadie cambió por fuera los permisos ni los hooks que vigilan a los agentes") });
  }
  // Lo que alguien dejó suelto en la carpeta interna (RT1, 1.8.0): se enseña, no se toca.
  const loose = await looseRuntime(root);
  if (loose.length) checks.push({ id: "loose-files", status: "WARN", detail: t(p`en .Nilo/runtime/ hay ${loose.length === 1 ? t("una cosa que no es") : t`${loose.length} cosas que no son`} de Nilo (${sizeText(loose.reduce((sum, entry) => sum + entry.bytes, 0))}): `,
    p`${loose.slice(0, 10).map((entry) => `${entry.name}, ${sizeText(entry.bytes)}`).join("; ")}${either(loose.length > 10, "…", "")}. Lo que un agente produce al trabajar va en .Nilo/runtime/evidence/UNIT/ y lo que redacta para un comando en .Nilo/runtime/planning/`) });
  // Lo que se guarda de más (RT2, 1.8.0): medirlo entero tarda, así que lo delatan las copias de actualización.
  const copies = await backupCopies(root);
  if (copies > 1) checks.push({ id: "runtime-size", status: "INFO", detail: t`se guardan ${copies} copias de actualizaciones y sólo sirve la última; la orden enseña cuánto ocupa lo que Nilo guarda y qué sobra, sin borrarlo`, command: "nilo runtime:clean" });
  // El Docker del proyecto (DK1, 1.8.0), sólo si tiene.
  const docker = readProjectDocker(root) ? await projectDockerStatus({ project: root }) : null;
  if (docker) checks.push({ id: "project-docker", status: "INFO", detail: t`este proyecto tiene su propio Docker, ${docker.running ? t`encendido (${docker.using}), con ${docker.containers.length} contenedores` : docker.why}`, command: "nilo docker:status" });
  // Lo que alcanza la cuenta con que corren los agentes (PX1, 1.8.0): las reglas de Nilo evitan un descuido; el límite son sus permisos.
  const reach = agentReach(root);
  checks.push({ id: "agent-reach", status: "INFO", detail: reach.length ? t`un agente en este equipo podría ${reach.map(({ what, how, remedy }) => t`${what} (${how}; para quitárselo: ${remedy})`).join("; ")}. Nilo te pregunta antes de lo que no tiene vuelta atrás, pero eso evita un descuido, no a quien quiera saltárselo`
    : t("la cuenta de este equipo no llega a Docker, ni a administrarlo, ni a publicar en npm o GitHub, ni a claves de producción") });
  // Lo que dejó un Nilo que murió con pruebas en marcha (RC1, 1.8.0): sólo se cuenta; lo cierra la siguiente orden que pruebe algo.
  const { commands, trees } = await abandonedWork();
  checks.push(commands.length || trees.length
    ? { id: "abandoned-work", status: "WARN", detail: t(p`quedan ${commands.length} comandos de prueba y ${trees.length} carpetas temporales de un proceso de Nilo que ya no vive; `,
      p`los que tienen ficha los cierra la siguiente orden que pruebe algo${trees.length ? t`. Carpetas: ${trees.slice(0, 5).join(", ")}${trees.length > 5 ? "…" : ""}` : ""}`) }
    : { id: "abandoned-work", status: "PASS", detail: t("no queda nada en marcha ni en la carpeta temporal de un proceso de Nilo que ya no vive") });
  // Si Linux no deja vigilar el estado (IW3, 1.8.0): la página y nilo top se enteran de los cambios más tarde.
  const unwatched = process.platform === "linux" && await exists(join(root, ".Nilo")) ? folderWatchProblem(join(root, ".Nilo")) : null;
  if (unwatched) checks.push({ id: "watch-limit", status: "WARN", detail: t`el sistema no deja vigilar más ficheros (${unwatched}): nilo view y nilo top funcionan, pero ven los cambios cada pocos segundos y no al momento`,
    command: unwatched === "ENOSPC" ? RAISE_WATCH_LIMIT : undefined });
  // Quien escucha los chats (CH3, 1.7.5), sólo si hay alguno conectado.
  const chat = await chatStatus({ repair: false });
  if (chat.connected) {
    const failing = chat.channels.filter((channel) => channel.problem);
    checks.push(chat.disabled || chat.listening && !failing.length ? { id: "chat", status: chat.disabled ? "INFO" : "PASS", detail: chat.disabled ? chat.why : t`Nilo escucha ${chat.channels.map((channel) => channel.name).join(t(" y "))} desde ${chat.since}` }
      : { id: "chat", status: "WARN", detail: chat.listening ? failing.map((channel) => t`${channel.name} no contesta: ${channel.problem.why}`).join("; ") : chat.why, command: "nilo chat:status" });
  }
  return { root, checks, ok: checks.every((check) => check.status !== "FAIL") };
}
