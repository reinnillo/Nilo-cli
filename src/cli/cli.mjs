import { LANGUAGES, chooseLanguage, ownerLanguage, settleLanguage } from "#core/language";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { usageError } from "#core/error-class";
import { p, speakTo, t } from "#core/texts";
import { VERSION } from "#core/version";
import { readJson } from "#core/json";
import { cliInputPath, containingProject, exists, resolveInstallTarget, resolveProject } from "#core/paths";
import { agentMode, isRetired, parseArgs, retired } from "#cli/arguments";
import { insideWall } from "#core/wall";
import { EXIT_CODES, reportCliError } from "#cli/errors";
import { acceptedFlags, helpText, usageEntries } from "#cli/usage";
import { helpFor, shortHelp, unknownCommand } from "#cli/help";
import { ask, askSecret, humanReads, render, terminal } from "#core/terminal";

/**
 * La CLI de Nilo: resuelve el proyecto y despacha cada comando. Cada uno importa
 * al ejecutarse los módulos que usa, y sólo esos (TR1, 1.7.3): lo que se importa
 * aquí arriba lo paga cualquier orden, también `--version`.
 */

/** Una lista separada por comas. */
const listOption = (value) => String(value ?? "").split(",").map((entry) => entry.trim()).filter(Boolean);

/**
 * Sobre qué proyecto trabaja un comando (P1, 12.2.0): la instalación de Nilo que
 * contiene `--project` (por defecto, el cwd), resuelta aquí una sola vez. Los que
 * instalan o inicializan trabajan en la carpeta pedida, que todavía no es una
 * instalación. Los de `INSTALLATION_OPTIONAL` no tratan del estado del proyecto
 * (ayuda, perfil del usuario, los helpers que llama git, el diagnóstico) y fuera
 * de una instalación reciben la ruta tal cual. El resto, fuera de una, falla sin
 * escribir nada: hasta 12.1.0 dejaba un `.Nilo/runtime/` en la carpeta.
 */
const INSTALLING = new Set(["init", "mount", "setup"]);
const INSTALLATION_OPTIONAL = new Set(["help", "completion", "guide", "doctor", "owner:show", "owner:set", "git:credential",
  "git:identity:guard", "tool:gate", "upgrade:verify", "update", "autonomy:status", "wake:runs", "wake", "wake:probe-beat",
  "hub:init", "hub:join", "hub:sync", "hub:show", "hub:report",
  // Las cuentas son de la máquina (MC4, 1.7.3).
  "account:connect", "account:offer", "account:use", "account:list", "account:share", "account:remove",
  // La orden que Codex preguntó es de quien la lanzó, no del proyecto (CD2, 1.8.6).
  "delicate:run",
  // Lo corre el temporizador del sistema, sin proyecto (MC7, 1.7.3).
  "resume:run",
  // Una conversación es de la máquina y ya lleva su proyecto (CH1, 1.7.5).
  "chat:connect", "chat:disconnect", "chat:open", "chat:turn", "chat:project", "chat:notify", "chat:listen", "chat:status",
  // Lo que se envía para mejorar Nilo es de la máquina (TL1, 1.8.0).
  "improve",
  // Y el idioma en que se habla a su dueño (EN1, 1.8.0).
  "language",
  // Corre como validación en el árbol aislado de un bloque, que no es una instalación (E1, 22.8.0).
  "structure:check"]);
export const PROJECT_RESOLUTION = Object.freeze({ installing: INSTALLING, optional: INSTALLATION_OPTIONAL });

async function commandProject(command, project) {
  const { ECOSYSTEM_LOCATOR } = await import("#install/release-16-migration");
  const installed = await containingProject(project ?? ".");
  if (installed) return installed;
  if (INSTALLATION_OPTIONAL.has(command)) return project;
  const path = await resolveProject(project ?? ".");
  // La raíz de un ecosistema de antes de 16.0.0 no es una instalación, pero upgrade dice cómo lo será (M1).
  if (command === "upgrade" && await exists(join(path, ECOSYSTEM_LOCATOR))) return path;
  const error = new Error(t(p`NILO-NOT-INSTALLED: ${path} no está en ningún proyecto de Nilo (ni ella ni las carpetas que la contienen, `,
    p`tienen .Nilo/config.json); pasa --project con la raíz del proyecto, o instálalo con nilo init --project ${path}`));
  error.code = "NILO-NOT-INSTALLED";
  throw error;
}

/**
 * Comando en curso y si su salida es para un agente (X3). Se fija una vez al
 * entrar en runCli para que cada `printJson` proyecte sin que cada comando
 * tenga que saberlo. `project` es su proyección para un agente, y `human`, la
 * terminal de una persona (TR3, 1.7.3); sin ninguno de los dos, JSON.
 */
let output = { command: null, project: null, human: null };

/** La de `next --detail` no se resume, tampoco para un agente: es lo que la salida compacta resume (NX1, 1.5.0). */
async function projectionFor(command) {
  const { agentProjection } = await import("#cli/agent-output");
  return agentProjection(command);
}

/** Cómo se le contesta a una persona, o null si quien lee es un agente, un script o alguien que pidió el JSON. */
async function personFor(command, options) {
  if (options.json || options.full || options.compact || !humanReads(process.stdout)) return null;
  const { humanOutput } = await import("#cli/human-output");
  const ui = terminal(process.stdout);
  return (value, extra) => humanOutput(command, value, ui, extra);
}

/** Cómo se habla con el propietario mientras un comando trabaja, o null si no está delante para contestar. */
function dialog() {
  if (!output.human || !process.stdin.isTTY) return null;
  const ui = terminal(process.stdout);
  return { say: (blocks) => console.log(render(blocks, ui)), print: (text) => console.log(text), ask, secret: askSecret, terminal: ui };
}

/** Imprime la salida del comando y devuelve el texto impreso (lo que mide `next`). */
function printJson(value) {
  const text = output.human ? output.human(value) : output.project ? JSON.stringify(output.project(value)) : JSON.stringify(value, null, 2);
  console.log(text);
  return text;
}

// Los ficheros de entrada son JSON dentro de la instalación, nombrados como en
// cualquier CLI (E1, 20.1.0): `cliInputPath` es el único resolutor. Una ruta
// escrita dentro de otro fichero (`code_unit` de un `--from`) no depende de
// desde dónde se ejecuta: con `fromRoot` se lee relativa a la raíz.
/**
 * Lo escrito por work:add o work:update con lo que la planificación hizo con su
 * `needs_external` (W1, 21.3.0): quién lo cubre y el permiso que Nilo dejó en el
 * Human-Gate. Sin necesidad, lo escrito tal cual.
 */
async function withExternalNeed(options, unit, written) {
  const { planExternalNeed } = await import("#agents/external-agents");
  const need = await planExternalNeed({ project: options.project, unit, sessionId: options.sessionId });
  return need ? { ...written, external_need: need } : written;
}

/**
 * Lo planificado con las notas abiertas que tienen que ver con sus units (NT2,
 * 1.4.0): las que citan una ruta de su write_set o hablan de lo mismo, con su
 * razón, para que el planner las enlace en `notes`. Sin ninguna, tal cual.
 */
async function withRelatedNotes(project, items, written) {
  const { relatedNotes } = await import("#knowledge/notes");
  const related = await relatedNotes(project, items.map((item) => ({ id: item.id, goal: item.goal, write_set: item.write_set ?? [], notes: item.notes ?? [] })));
  return related.notes.length ? { ...written, related_notes: related.notes, related_notes_hint: related.hint } : written;
}

async function readProjectJson(project, path, label, { fromRoot = false } = {}) {
  return (await readProjectJsonInput(project, path, label, { fromRoot })).value;
}

// Conserva la ruta relativa a la raíz junto al valor. Sólo los comandos que
// construyen un candidato de código la usan para separar su propio JSON de la
// entrega; los demás consumidores no cambian de contrato.
async function readProjectJsonInput(project, path, label, { fromRoot = false } = {}) {
  const root = await resolveProject(project ?? ".");
  const { absolute, relativePath } = await cliInputPath(root, path, label, fromRoot ? { base: root } : {});
  return { value: await readJson(absolute), relativePath };
}

/** Si Codex está y no va a correr los hooks de Nilo en `root`, lo que tiene que hacer el propietario (CD1, 1.8.6); si no, `null`. */
const codexApproval = async (root) => (await import("#agents/hook-trust")).codexApprovalNotice(root);

function printInstall(plan, result, environment, ready, { chat = false, codex = null } = {}) {
  if (output.human) { console.log(output.human({ plan, result, environment, ready, chat, codex }, { detail: false })); return; }
  const verb = result.dryRun ? t("CREARIA") : t("CREADO");
  console.log(`${verb}: ${result.created.length}`);
  for (const path of result.created) console.log(`  + ${path}`);
  console.log(t`PRESERVADO: ${result.preserved.length}`);
  for (const path of result.preserved) console.log(`  = ${path}`);
  console.log(t`REEMPLAZADO: ${result.replaced?.length ?? 0}`);
  for (const path of result.replaced ?? []) console.log(`  ~ ${path}`);
  console.log(t`GITIGNORE ACTUALIZADO: ${result.updated?.length ?? 0}`);
  for (const path of result.updated ?? []) console.log(`  ~ ${path}`);
  console.log(t`INSTRUCCIONES PRESERVADAS: ${result.preservedInstructions?.length ?? 0}`);
  for (const entry of result.preservedInstructions ?? []) console.log(`  + ${entry.path}${entry.preserved_at ? ` -> ${entry.preserved_at}` : ""}`);
  console.log(t`Proyecto: ${plan.root}`);
  if (plan.scm === "none") {
    console.log(t`Control de versiones: ninguno (scm.provider none). Nilo mide y congela con instantáneas propias en .Nilo/scm/`
      + (result.scm ? t`; base ${result.scm.head.slice(0, 12)} con ${result.scm.files} ficheros` : "") + ".");
  }
  // Se propone, no se impone (EI1, 1.8.0).
  if (result.inventory) console.log(t("EXPLORACIÓN: opcional. Si quieres que Nilo conozca el proyecto antes de trabajar, pídesela a tu agente; si no, te la propone al terminar lo primero que le pidas"));
  if (ready?.ok === false) console.log(t`ANTES DE TRABAJAR: ${ready.detail}. ${ready.command}`);
  if (codex) console.log(codex);
  // Lo que falta del entorno lo dice init (R10, 13.0.0).
  if (!environment) return;
  const { missing } = environment;
  console.log(t`ENTORNO: ${missing.length ? t`falta ${missing.length}` : t("completo")}`);
  for (const entry of missing) console.log(`  ! ${entry.tool} (${entry.state === "unsupported" ? t("versión no soportada") : entry.state === "broken" ? t("no arranca") : t("no está")}): ${entry.why}; ${entry.remedy}`);
}

/** Rehace la integración si el proyecto se mudó y lo dice por stderr, que la salida es de cada orden. Si no puede, la orden sigue y `next` y `doctor` dicen qué falta. */
async function reconnect(project, command) {
  const root = await containingProject(project).catch(() => null);
  if (!root) return null;
  const { reconnectMovedProject } = await import("#agents/hooks");
  try {
    const moved = await reconnectMovedProject(root);
    if (moved && !/:hook$|:gate$/.test(command)) console.error((await import("#agents/relocation")).relocationNotice(moved));
    return moved;
  } catch (error) {
    console.error(t`Este proyecto se mudó y Nilo no pudo rehacer sus conexiones: ${error.message}. Repítelo con nilo agents:integration --apply.`);
    return null;
  }
}

export async function runCli(args) {
  if (args.length === 1 && args[0] === "--version") {
    console.log(`Nilo ${VERSION}`);
    return;
  }

  settleLanguage();
  // `nilo` a solas, delante de una persona, enseña su proyecto o cómo empezar (TR4, 1.7.3); sin ella, la ayuda corta.
  if (!args.length && humanReads(process.stdout)) {
    const root = await containingProject(".");
    // `npx nilo-cli` en una carpeta sin Nilo es alguien que empieza: se le guía (TR6, 1.7.3).
    if (!root && process.stdin.isTTY && (await import("#runtime/self-update")).installLocation().kind === "npx") return runCli(["setup"]);
    const { OUTSIDE, homeBlocks, readTop } = await import("#cli/top");
    console.log(render(root ? homeBlocks(await readTop(root)) : OUTSIDE, terminal(process.stdout)));
    return;
  }
  // Lo que pregunta el guion del tabulador es lo que se está tecleando, a medias: no pasa por el análisis de argumentos (TR5, 1.7.3).
  if (args[0] === "completion" && args[1] === "words") {
    const { completionLines } = await import("#cli/completion");
    const lines = await completionLines(args.slice(2));
    if (lines) console.log(lines);
    return;
  }
  // Lo que lleva detrás la orden que Codex preguntó es para leerla: no son argumentos (CD2, 1.8.6).
  const { command, options } = parseArgs(args[0] === "delicate:run" ? args.slice(0, 1) : args);
  if (insideWall() || process.env.NILO_CHAT) (await import("#autonomy/machine")).assertOwnerCommand(command);
  if (options.help || command === "help") {
    // `nilo help next`, `nilo next --help` y, sin comando, la corta (TR2, 1.7.3).
    const topic = command === "help" ? options.positional : command;
    if (topic && isRetired(topic)) throw retired(topic);
    const text = command === "help" && options.all ? helpText() : topic ? helpFor(topic) : shortHelp();
    if (text === null) throw unknownCommand(topic);
    console.log(text);
    return;
  }
  output = { command, human: await personFor(command, options), project: agentMode(options) ? await projectionFor(options.detail !== undefined && command === "next" ? "next:detail" : command) : null };
  // Un comando desconocido o retirado responde por su nombre, no por la carpeta.
  if (command === "git:identity:guard" && options.repository === undefined && options.project !== undefined) options.repository = options.project;
  if (!INSTALLING.has(command) && usageEntries().some((entry) => entry.name === command)) {
    // Sin --project, `account:use` cambia la principal aunque se escriba dentro de un proyecto (MC4, 1.7.3).
    options.givenProject = options.project;
    options.project = await commandProject(command, options.project);
    const { EXTERNAL_ENV } = await import("#agents/roles");
    // Un proyecto copiado o cambiado de carpeta se reconecta antes de hacer nada (ME4, 1.8.2). Estas tres ya rehacen o quitan la integración.
    if (options.project && !process.env[EXTERNAL_ENV] && !["agents:integration", "agents:hooks:sync", "upgrade", "uninstall"].includes(command)) {
      options.reconnected = await reconnect(options.project, command);
    }
    // Una conversación de Codex sin hooks no tiene quien la avise (CD1, 1.8.6): lo dice la primera orden que lanza, por stderr.
    if (process.env.CODEX_THREAD_ID && options.project && !/:(?:hook|gate|guard|credential)$/.test(command)) {
      const unprotected = await (await import("#agents/hook-trust")).unprotectedCodexSession(await resolveProject(options.project));
      if (unprotected) console.error(unprotected);
    }
    if (process.env[EXTERNAL_ENV]) {
      const { PROTECTION_COMMANDS, protectionOrderProblem } = await import("#governance/host-protection");
      if (PROTECTION_COMMANDS.includes(command)) throw new Error(protectionOrderProblem(command));
    }
    // En el run de un rol (K2, 22.8.0), las credenciales que faltan salen de su entorno, sea cual sea el proveedor.
    if (process.env[EXTERNAL_ENV] && options.project) {
      const { runCredentials } = await import("#agents/caller-identity");
      const accepted = acceptedFlags(command);
      const known = await runCredentials(options.project, { command, id: options.id ?? null, block: options.block ?? null });
      for (const [flag, key] of [["--agent-id", "agentId"], ["--claim-id", "claimId"], ["--delegation-id", "delegationId"]]) {
        if (accepted.includes(flag) && options[key] === undefined && known[key]) options[key] = known[key];
      }
    }
  }

  if (command === "setup") {
    const ui = dialog();
    if (!ui) throw new Error(t("SETUP-NEEDS-TERMINAL: nilo setup pregunta a una persona en su terminal; desde un programa o un agente, nilo init instala sin preguntar"));
    const { guidedSetup } = await import("#cli/setup");
    const result = await guidedSetup({ project: options.project, ui });
    if (result.ok === false) process.exitCode = 1;
    return;
  }

  if (command === "init" || command === "mount") {
    const { buildInstallPlan, applyInstallPlan } = await import("#install/install");
    const { inspectEnvironment } = await import("#install/environment");
    const { root: project, scm } = await resolveInstallTarget(options.project ?? ".", options.scm);
    const plan = await buildInstallPlan({ ...options, project, scm });
    const result = await applyInstallPlan(plan, options);
    const { scmFor } = await import("#core/scm");
    const ready = result.dryRun ? null : await scmFor(plan.root).readiness();
    // init no pregunta nada (TR6, 1.7.3): a una persona le nombra la orden del chat, si no lo tiene ya (CI1, 1.8.0).
    const chat = Boolean(output.human) && !(await (await import("#chat/connection")).listConnections()).length;
    printInstall(plan, result, await inspectEnvironment({ scm: plan.scm }), ready, { chat, codex: result.dryRun ? null : await codexApproval(plan.root) });
    return;
  }

  if (command === "doctor") {
    const { doctor } = await import("#validation/doctor");
    // Las CLIs y cada cuenta que recibe agentes, si su observación caducó o no podía (E1, 22.5.0; CU4, 1.7.4): desde el comando, nunca en un hook.
    const installed = await containingProject(options.project ?? ".").catch(() => null);
    if (installed) {
      const { refreshAgentAccounts } = await import("#agents/agent-accounts");
      await refreshAgentAccounts(installed);
    }
    const report = await doctor(options.project, { probe: Boolean(options.probe) });
    if (output.human) console.log(output.human(report, { detail: false }));
    else for (const check of report.checks) console.log(`${check.status.padEnd(4)} ${check.id}: ${check.detail}`);
    if (!report.ok) process.exitCode = 1;
    return;
  }

  if (command === "validate") {
    const { validateProject } = await import("#validation/validate");
    const report = await validateProject(options.project, { scope: options.scope ?? "global-health" });
    if (output.human) console.log(output.human(report, { detail: false }));
    else {
      for (const error of report.errors) console.log(`FAIL ${error}`);
      for (const warning of report.warnings) console.log(`WARN ${warning}`);
    }
    if (report.ok && !output.human) console.log(`PASS ${report.scope} candidate_effect=${report.candidate_effect}: ${report.counts.work_items} work-items`);
    if (!report.ok) process.exitCode = 1;
    return;
  }

  // `next` responde la única pregunta que el agente tenía que inferir de prosa,
  // y por eso es lo primero que perdía al crecer o compactarse la sesión.
  if (command === "agents:integration" || command === "agents:hooks:sync") {
    const { removeAgentIntegration, syncAgentIntegration } = await import("#agents/hooks");
    const result = await (options.remove ? removeAgentIntegration(options) : syncAgentIntegration(options));
    // Pedirlo a mano es dar por bueno lo que hay (PX2, 1.8.0); cuando lo corre otra orden, lo cambiado por fuera sigue avisado.
    if (options.apply) await (await import("#governance/host-protection")).acceptProtection(await resolveProject(options.project));
    const approval = options.apply && !options.remove ? await codexApproval(await resolveProject(options.project)) : null;
    printJson(approval ? { ...result, codex_approval: approval } : result);
    return;
  }
  // Proceso de larga vida que habla JSON-RPC por stdio: nada más debe escribir en stdout.
  // La respuesta es la del hook de Claude Code: JSON en una línea, sin el modo agente.
  if (command === "credentials:hook") {
    const { credentialsHook } = await import("#agents/caller-identity");
    let raw = "";
    for await (const chunk of process.stdin) raw += chunk;
    process.stdout.write(JSON.stringify(await credentialsHook({ project: options.project, input: JSON.parse(raw || "{}"), accepts: acceptedFlags })));
    return;
  }
  if (command === "session:hook") {
    const { sessionHook } = await import("#agents/agents");
    let raw = "";
    for await (const chunk of process.stdin) raw += chunk;
    process.stdout.write(JSON.stringify(await sessionHook({ project: options.project, host: options.host, reconnected: options.reconnected, input: JSON.parse(raw || "{}") })));
    return;
  }
  if (command === "session:capability") {
    const { declareSubagentCapability } = await import("#agents/agents");
    printJson(await declareSubagentCapability(options));
    return;
  }
  if (command === "session:purpose") {
    const { setSessionPurpose } = await import("#agents/session-purpose");
    printJson(await setSessionPurpose({ project: options.project, sessionId: options.sessionId, purpose: options.positional, stream: options.stream ?? null,
      initiatives: options.initiatives ? String(options.initiatives).split(",").map((id) => id.trim()).filter(Boolean) : null }));
    return;
  }
  if (command === "autonomy:hook") {
    const { autonomyHook } = await import("#agents/relay");
    let raw = "";
    for await (const chunk of process.stdin) raw += chunk;
    process.stdout.write(JSON.stringify(await autonomyHook({ project: options.project, input: JSON.parse(raw || "{}") })));
    return;
  }
  if (command === "write:gate") {
    const { writeDecision } = await import("#work/reservations");
    const root = await resolveProject(options.project);
    const path = options.paths.at(-1);
    let raw = "";
    if (options.stdin) for await (const chunk of process.stdin) raw += chunk;
    const input = JSON.parse(raw || "{}");
    await (await import("#work/claims")).resumeIdleAgent(root, options.agentId ?? null);
    printJson({ path, ...await writeDecision(root, path, { agentId: options.agentId ?? null, sessionId: options.sessionId ?? null, record: true,
      tool: input.tool_name ? { name: input.tool_name, input: input.tool_input ?? {} } : null }) });
    return;
  }
  if (command === "claim:hook") {
    const { claimHook } = await import("#work/claims");
    let raw = "";
    for await (const chunk of process.stdin) raw += chunk;
    await claimHook({ project: options.project, input: JSON.parse(raw || "{}") });
    // Sólo liga: la respuesta del hook nunca bloquea.
    process.stdout.write("{}");
    return;
  }
  if (command === "memory:hook") {
    const { memoryHook } = await import("#knowledge/memory-intake");
    let raw = "";
    for await (const chunk of process.stdin) raw += chunk;
    process.stdout.write(JSON.stringify(await memoryHook({ project: options.project, input: JSON.parse(raw || "{}") })));
    return;
  }
  if (command === "delegation:hook") {
    const { launchHook } = await import("#agents/delegation-store");
    let raw = "";
    for await (const chunk of process.stdin) raw += chunk;
    await launchHook({ project: options.project, input: JSON.parse(raw || "{}") });
    // Sólo registra: la respuesta del hook nunca bloquea.
    process.stdout.write("{}");
    return;
  }
  if (command === "metrics:subagent:hook") {
    const { recordSubagentMetrics } = await import("#runtime/subagent-metrics");
    const { trackSubagent } = await import("#runtime/live-subagents");
    const { releaseAgentClaims } = await import("#work/claims");
    const { checkProtection } = await import("#governance/host-protection");
    let raw = "";
    for await (const chunk of process.stdin) raw += chunk;
    const input = JSON.parse(raw || "{}");
    const provider = options.host ?? "claude";
    const stopping = input.hook_event_name === "SubagentStop";
    // Con su trabajo escrito y sin entregar no se va aún (FE2, 1.7.4): se le para una vez, con la orden, y conserva su claim.
    // Un fallo al mirarlo no cambia su final: se registra como los demás.
    let looked = null;
    if (stopping && input.stop_hook_active !== true) {
      const { pendingDelivery } = await import("#execution/pending-delivery");
      [looked] = await Promise.allSettled([pendingDelivery({ project: options.project, agentId: input.agent_id })]);
      if (looked.value) {
        process.stdout.write(JSON.stringify({ decision: "block", reason: looked.value.message }));
        return;
      }
    }
    // El registro de vivos, los claims y las métricas son independientes: uno que falla
    // no se lleva al otro, y el fallo queda en el log del hook (código distinto de 0).
    const results = await Promise.allSettled([trackSubagent({ project: options.project, input, provider }),
      // El subagente que termina suelta lo que no entregó (L3, 9.0.0).
      stopping ? releaseAgentClaims({ project: options.project, agentId: input.agent_id })
        : provider === "codex" ? (await import("#agents/delegation-store")).codexLaunchHook({ project: options.project, input }) : null]);
    // La medición va después: sin transcript, sólo cuenta un agente que Nilo conocía (MS1, 1.7.4).
    const [tracked, claims] = results.map((result) => result.value);
    results.push(...await Promise.allSettled([stopping
      ? recordSubagentMetrics({ project: options.project, input, provider, known: tracked?.seen === true || Boolean(claims?.released.length) }) : null]));
    // Lo que el agente cambiara por la terminal en sus permisos o hooks, el gate no lo vio (PX2, 1.8.0).
    if (stopping) results.push(...await Promise.allSettled([checkProtection(await resolveProject(options.project), { seen: t`al terminar ${[input.agent_type, input.agent_id].filter(Boolean).join(" ")}` })]));
    if (looked) results.push(looked);
    const failed = results.find((result) => result.status === "rejected");
    if (failed) throw failed.reason;
    process.stdout.write("{}");
    return;
  }
  if (command === "metrics:session:hook") {
    const { recordSessionUsage } = await import("#runtime/session-usage");
    let raw = "";
    for await (const chunk of process.stdin) raw += chunk;
    await recordSessionUsage({ project: options.project, host: options.host, input: JSON.parse(raw || "{}") });
    // Sólo mide: la respuesta del hook nunca bloquea.
    process.stdout.write("{}");
    return;
  }
  if (command === "session:failure:hook") {
    const { sessionFailureHook } = await import("#agents/session-limit");
    let raw = "";
    for await (const chunk of process.stdin) raw += chunk;
    await sessionFailureHook({ project: options.project, host: options.host, input: JSON.parse(raw || "{}") });
    // Sólo anota: Claude ignora la salida de este evento.
    process.stdout.write("{}");
    return;
  }
  if (command === "diagnose") {
    const { diagnose } = await import("#runtime/diagnosis");
    printJson(await diagnose({ project: options.project, id: options.id, initiative: options.initiative, since: options.since, until: options.until }));
    return;
  }
  if (command === "metrics:flow") {
    const { flowMetrics } = await import("#runtime/flow-metrics");
    printJson(await flowMetrics({ project: options.project, since: options.since, until: options.until, initiative: options.initiativeId }));
    return;
  }
  if (command === "metrics:subagents") {
    const { summarizeSubagentMetrics } = await import("#runtime/subagent-metrics");
    printJson(await summarizeSubagentMetrics({ project: options.project, since: options.since, role: options.role }));
    return;
  }
  if (command === "scm:use") {
    const { useScmProvider } = await import("#install/scm-provider");
    printJson(await useScmProvider(options));
    return;
  }
  if (command === "scm:status") {
    const { scmStatus } = await import("#install/scm-provider");
    printJson(await scmStatus(options));
    return;
  }
  if (command === "scm:commit") {
    const { scmCommit } = await import("#install/scm-provider");
    printJson(await scmCommit(options));
    return;
  }
  if (command === "report") {
    const { absenceReport } = await import("#agents/relay");
    printJson(await absenceReport({ project: options.project }));
    return;
  }
  if (command === "view") {
    // La copia la lee una persona, también si la saca un agente. Se dice antes de cargar la vista, que fija textos al cargar (EN1, 1.8.0).
    if (options.export !== undefined) speakTo("owner");
    const { projectView } = await import("#view/project-view");
    const { foregroundView, launchView, stopView } = await import("#view/launch");
    const { exportView } = await import("#view/export");
    const { openInBrowser } = await import("#view/browser");
    if (options.json) { printJson(await projectView(options.project)); return; }
    if (options.export !== undefined) { printJson(await exportView({ project: options.project, out: options.export })); return; }
    // El ciclo de vida de la vista abierta es de #view/launch (L1, 22.2.0): aquí sólo se elige cuál.
    const root = await resolveProject(options.project ?? ".");
    const port = Number.isInteger(options.port) ? options.port : null;
    const open = async (url) => (options.noOpen ? { opened: false, reason: "--no-open" } : openInBrowser(url));
    if (options.stop) { printJson(await stopView(root)); return; }
    if (options.foreground) { await foregroundView(root, { port, open, report: printJson }); return; }
    const launched = await launchView(root, { port, open });
    // Delante de una persona, el código para contestar desde la página sale ya con ella, si aún no la autorizó (IW1, 1.8.0).
    const { issueCode, listBrowsers } = await import("#autonomy/browsers");
    printJson(dialog() && !(await listBrowsers(root)).length ? { ...launched, allow: await issueCode(root) } : launched);
    return;
  }
  if (command === "view:allow") {
    if (!dialog()) throw new Error(t("VIEW-NEEDS-TERMINAL: el código que autoriza un navegador sólo sale en una terminal con una persona delante; un agente no autoriza por el propietario. Pídele que ejecute nilo view:allow en la suya"));
    const { issueCode } = await import("#autonomy/browsers");
    const { openView } = await import("#runtime/view-registry");
    const root = await resolveProject(options.project ?? ".");
    printJson({ ...await issueCode(root), url: (await openView(root))?.url ?? null });
    return;
  }
  if (command === "view:browsers") {
    const { listBrowsers } = await import("#autonomy/browsers");
    printJson({ browsers: await listBrowsers(await resolveProject(options.project ?? ".")) });
    return;
  }
  if (command === "view:revoke") {
    const { revokeBrowsers } = await import("#autonomy/browsers");
    printJson(await revokeBrowsers(await resolveProject(options.project ?? "."), options.positional ?? null));
    return;
  }
  if (command === "completion") {
    const { completionScript } = await import("#cli/completion");
    console.log(completionScript(options.positional));
    return;
  }
  if (command === "top") {
    // Lo usa el propietario delante de su terminal: contestar es decisión suya, no de un run ni de una sesión sin él (TR4, 1.7.3).
    if (!humanReads(process.stdout) || !process.stdin.isTTY) throw new Error(t("TOP-NEEDS-TERMINAL: nilo top es una pantalla para una persona delante de su terminal; para leer lo mismo desde un programa, nilo view --json"));
    const { runTop } = await import("#cli/top");
    await runTop(await resolveProject(options.project ?? "."), { ui: terminal(process.stdout) });
    return;
  }
  if (command === "autonomy:offer") {
    const { answerAutonomyOffer } = await import("#autonomy/offer");
    printJson(await answerAutonomyOffer({ project: options.project, answer: options.decline ? "declined" : options.later ? "later" : null })); return;
  }
  if (command === "account:list") {
    const { chosenTerminals, listAccounts } = await import("#autonomy/accounts");
    const { refreshAccountLimits } = await import("#agents/account-quota");
    await refreshAccountLimits();
    const terminals = await chosenTerminals();
    printJson({ ...await listAccounts(), ...(terminals ? { terminals } : {}) }); return;
  }
  if (command === "account:connect" && options.positional === undefined && options.tokenCreated === undefined && options.provider === undefined && dialog()) {
    const { guideAccounts } = await import("#autonomy/account-guide");
    await guideAccounts({ ui: dialog() }); return;
  }
  if (command === "account:offer") {
    const { answerAccountOffer } = await import("#autonomy/account-offer");
    printJson(await answerAccountOffer({ later: options.later ? options.positional ?? "" : null, decline: options.decline === true })); return;
  }
  if (command === "account:connect") {
    const { connectAccount } = await import("#autonomy/accounts");
    printJson(await connectAccount({ name: options.positional, provider: options.provider, folder: options.folder === true, tokenCreated: options.tokenCreated, ui: dialog() }));
    // Con la segunda cuenta ya se puede repartir (CU5, 1.7.4): se pregunta aquí, que es donde está el propietario.
    if (dialog()) await (await import("#autonomy/account-guide")).offerShare({ ui: dialog() });
    return;
  }
  if (command === "account:use") {
    const { leaveTerminals, useAccount } = await import("#autonomy/accounts");
    if (options.off) { if (options.positional !== undefined || options.terminals) throw usageError(t("nilo account:use --off va sola: quita de tus terminales la línea que puso Nilo")); printJson(await leaveTerminals()); return; }
    printJson(await useAccount({ name: options.positional, provider: options.provider, project: options.givenProject, dryRun: options.dryRun === true, terminals: options.terminals === true, ui: dialog() })); return;
  }
  if (command === "account:share") {
    const { shareAndCheckAccounts } = await import("#agents/agent-accounts");
    printJson(await shareAndCheckAccounts({ names: options.positionals ?? [], all: options.all === true, off: options.off === true, project: options.project })); return;
  }
  if (command === "account:remove") {
    const { removeAccount } = await import("#autonomy/accounts");
    printJson(await removeAccount({ name: options.positional, provider: options.provider, dryRun: options.dryRun === true })); return;
  }
  if (command === "autonomy:setup") {
    const { setupAutonomy } = await import("#autonomy/autonomy");
    const result = await setupAutonomy({ project: options.project, initiatives: options.initiatives, daily: options.daily ?? null, positionals: options.positionals ?? [], zone: options.zone, type: options.type, account: options.account });
    printJson(result); return;
  }
  if (command === "autonomy:install") {
    const { installAutonomy } = await import("#autonomy/autonomy");
    printJson(await installAutonomy({ project: options.project, type: options.type, account: options.account, tokenCreated: options.tokenCreated }));
    return;
  }
  if (command === "autonomy:uninstall") {
    const { uninstallAutonomy } = await import("#autonomy/autonomy");
    printJson(await uninstallAutonomy({ project: options.project }));
    return;
  }
  if (command === "autonomy:inspect:on" || command === "autonomy:inspect:off") {
    const { setInspection } = await import("#autonomy/autonomy");
    printJson(await setInspection({ project: options.project, enabled: command === "autonomy:inspect:on" })); return;
  }
  if (command === "resume:on" || command === "resume:off") {
    const { setResume } = await import("#autonomy/resume-store");
    printJson(await setResume({ project: options.project, enabled: command === "resume:on" })); return;
  }
  if (command === "resume:run") {
    const { runResume } = await import("#autonomy/resume");
    const { launchUnattended } = await import("#autonomy/unattended");
    printJson(await runResume({ launch: launchUnattended })); return;
  }
  if (command === "autonomy:status") {
    const { autonomyStatus } = await import("#autonomy/autonomy");
    printJson(await autonomyStatus());
    return;
  }
  if (command === "autonomy:on") {
    const { activateAutonomy } = await import("#autonomy/activation");
    printJson(await activateAutonomy({ project: options.project, initiatives: options.initiatives, positionals: options.positionals ?? [], daily: options.daily ?? null, zone: options.zone, dryRun: options.dryRun === true }));
    return;
  }
  if (command === "autonomy:takeover") {
    const { takeoverUnattended } = await import("#autonomy/unattended");
    printJson(await takeoverUnattended({ project: options.project, sessionId: options.sessionId }));
    return;
  }
  if (command === "autonomy:off") {
    const { deactivateAutonomy } = await import("#autonomy/activation");
    printJson(await deactivateAutonomy({ project: options.project }));
    return;
  }
  if (command === "initiative:priority") {
    const { setInitiativePriority } = await import("#work/work-plan");
    printJson(await setInitiativePriority({ project: options.project, initiativeId: options.initiativeId, priority: options.priority }));
    return;
  }
  if (command === "stream:list") {
    const { listStreams } = await import("#work/work-plan");
    printJson(await listStreams(options.project));
    return;
  }
  if (command === "stream:assign") {
    const { assignStream } = await import("#work/work-plan");
    printJson(await assignStream(options));
    return;
  }
  if (command === "stream:pause") {
    const { pauseStreams } = await import("#work/stream-pause");
    printJson(await pauseStreams({ project: options.project, streams: options.stream, all: options.all === true, except: options.except ?? null,
      reason: options.reason ?? null, sessionId: options.sessionId ?? null }));
    return;
  }
  if (command === "stream:resume") {
    const { resumeStream } = await import("#work/stream-pause");
    printJson(await resumeStream({ project: options.project, stream: options.stream }));
    return;
  }
  if (command === "wake") {
    const { runWake } = await import("#autonomy/wake");
    const { runWakeProbe } = await import("#autonomy/install-probe");
    const { launchUnattended } = await import("#autonomy/unattended");
    printJson(options.probe ? await runWakeProbe() : await runWake({ launch: launchUnattended }));
    return;
  }
  if (command === "wake:probe-beat") {
    const { probeBeat } = await import("#autonomy/install-probe");
    await probeBeat({ wakePid: Number(options.wakePid), afterMs: Number(options.afterMs) });
    return;
  }
  if (command === "chat:connect") {
    const { connectChannel } = await import("#chat/connect");
    printJson(await connectChannel({ channel: options.positional, project: options.project, ui: dialog() }));
    return;
  }
  if (command === "chat:disconnect") {
    const { disconnectChannel } = await import("#chat/connect");
    printJson(await disconnectChannel({ channel: options.positional }));
    return;
  }
  if (command === "chat:open") {
    const { openInTerminal } = await import("#chat/open");
    printJson(await openInTerminal({ conversation: options.positional ?? null, project: options.project, ui: dialog() }));
    return;
  }
  if (command === "chat:project") {
    const { configureChatProject, openAllProjects } = await import("#chat/projects");
    if (options.allow && options.deny) throw new Error(t("CHAT-PROJECT: elige --allow o --deny"));
    if (options.secrets && options.noSecrets) throw new Error(t("CHAT-PROJECT: elige --secrets o --no-secrets"));
    if (options.all) {
      if (!options.allow || options.secrets || options.noSecrets || options.show || options.hide) throw new Error(t("CHAT-PROJECT: --all abre todos los de este equipo y sólo va con --allow; lo demás se decide en cada uno"));
      printJson(await openAllProjects({ project: options.project, ui: dialog(), yes: options.yes === true }));
      return;
    }
    printJson(await configureChatProject({ project: options.project, open: options.allow ? true : options.deny ? false : null, secrets: options.secrets ? true : options.noSecrets ? false : null, show: options.show ?? null, hide: options.hide ?? null }));
    return;
  }
  if (command === "chat:notify") {
    const { NOTICE_KINDS, configureNotices } = await import("#chat/notices");
    if ([options.only !== undefined, options.all, options.off].filter(Boolean).length > 1 || (options.brief && options.full)) throw new Error(t("CHAT-NOTIFY: elige uno de --only, --all y --off, y uno de --brief y --full"));
    printJson(await configureNotices({ only: options.all ? NOTICE_KINDS : options.off ? [] : options.only?.split(",").map((kind) => kind.trim()).filter(Boolean) ?? null, brief: options.brief ? true : options.full ? false : null }));
    return;
  }
  if (command === "chat:listen") {
    const { listen } = await import("#chat/listen");
    const stop = new AbortController();
    for (const name of ["SIGTERM", "SIGINT"]) process.once(name, () => stop.abort());
    printJson(await listen({ signal: stop.signal }));
    return;
  }
  if (command === "chat:status") {
    const { chatStatus } = await import("#chat/listen");
    printJson(await chatStatus());
    return;
  }
  if (command === "chat:turn") {
    const { runTurn } = await import("#chat/turn");
    printJson(await runTurn({ conversationId: options.conversation }));
    return;
  }
  if (command === "unattended:supervise") {
    const { superviseUnattended } = await import("#autonomy/unattended");
    printJson(await superviseUnattended({ project: options.project, sessionId: options.run }));
    return;
  }
  if (command === "hub:init" || command === "hub:join") {
    const { initHub, joinHub } = await import("#hub/commands");
    printJson(await (command === "hub:init" ? initHub : joinHub)({ remote: options.remote, project: options.project ?? null })); return;
  }
  if (command === "hub:sync") {
    const { publishHub } = await import("#hub/commands");
    printJson(await publishHub({ project: options.project ?? null }));
    return;
  }
  if (command === "hub:contract:publish") {
    const { publishHubContract } = await import("#hub/contracts");
    printJson(await publishHubContract({ project: options.project, id: options.id, document: await readProjectJson(options.project, options.from, "--from") })); return;
  }
  if (command === "initiative:share") {
    const { shareInitiative } = await import("#hub/shares");
    printJson(await shareInitiative({ project: options.project, initiative: options.initiativeId, part: options.part, objective: options.objective,
      contract: options.contractPath ?? null, sessionId: options.sessionId })); return;
  }
  if (command === "hub:part:deliver") {
    const { deliverPart } = await import("#hub/shares");
    printJson(await deliverPart({ project: options.project, share: options.share, contract: options.contractPath ?? null, sessionId: options.sessionId })); return;
  }
  if (command === "hub:report") {
    const { hubReport } = await import("#hub/report");
    printJson(await hubReport());
    return;
  }
  if (command === "hub:show") {
    const { showHub } = await import("#hub/hub-index");
    printJson(await showHub({ machine: options.machine, projectId: options.projectId, contract: options.contractPath }));
    return;
  }
  if (command === "hub:contract:read") {
    const { readHubContract } = await import("#hub/contracts");
    printJson(await readHubContract({ project: options.project, projectId: options.projectId, id: options.id, pin: options.pin === true }));
    return;
  }
  if (command === "wake:runs") {
    const { wakeRuns } = await import("#autonomy/wake-records");
    printJson(await wakeRuns({ since: options.since, project: options.project }));
    return;
  }
  if (command === "agents:autonomy") {
    const { configureAutonomy } = await import("#agents/relay-state");
    printJson(await configureAutonomy({ project: options.project, enabled: options.on ? true : options.off ? false : undefined,
      presenceMinutes: options.presenceMinutes }));
    return;
  }
  if (command === "owner:show") {
    const { showOwnerProfile } = await import("#governance/owner-profile");
    printJson(await showOwnerProfile(options));
    return;
  }
  if (command === "ui:paths") {
    const { uiPathsCommand } = await import("#work/ui-paths");
    printJson(await uiPathsCommand(options));
    return;
  }
  if (command === "memory:add") {
    const { writeMemory } = await import("#knowledge/memory");
    printJson(await writeMemory({ project: options.project, name: options.name, description: options.description,
      type: options.type, body: options.body, paths: options.paths, topic: options.topic ?? null, core: Boolean(options.core),
      appliesTo: options.appliesTo, card: options.card, signals: options.signals, class: options.class, work: options.work }));
    return;
  }
  if (command === "memory:page") {
    const { memoryPage } = await import("#knowledge/memory-pages");
    printJson(await memoryPage({ project: options.project, name: options.positional }));
    return;
  }
  if (command === "memory:cards") {
    const { memoryCards } = await import("#agents/memory-writer");
    printJson(await memoryCards({ project: options.project }));
    return;
  }
  if (command === "memory:cards:write") {
    const { writeMemoryCards } = await import("#agents/memory-writer");
    printJson(await writeMemoryCards({ project: options.project, max: options.max, retry: Boolean(options.retry) }));
    return;
  }
  if (command === "memory:learn") {
    const { learningStatus } = await import("#knowledge/memory-learning");
    printJson(await learningStatus(await resolveProject(options.project)));
    return;
  }
  if (command === "memory:learn:run") {
    const { learnMemory } = await import("#knowledge/memory-learning");
    printJson(await learnMemory({ project: options.project, scheduled: Boolean(options.scheduled) }));
    return;
  }
  if (command === "memory:learn:undo") {
    const { undoLearning } = await import("#knowledge/memory-learning");
    printJson(await undoLearning({ project: options.project, id: options.id }));
    return;
  }
  if (command === "memory:learn:on" || command === "memory:learn:off") {
    const { setLearning } = await import("#knowledge/memory-learning");
    printJson(await setLearning({ project: options.project, enabled: command === "memory:learn:on" }));
    return;
  }
  if (command === "memory:cards:undo") {
    const { undoMemoryCards } = await import("#agents/memory-writer");
    printJson(await undoMemoryCards({ project: options.project, id: options.id }));
    return;
  }
  if (command === "memory:list") {
    const { memoryStatus } = await import("#knowledge/memory");
    printJson(await memoryStatus({ project: options.project }));
    return;
  }
  if (command === "memory:search") {
    const { searchMemory } = await import("#knowledge/memory");
    const found = await searchMemory({ project: options.project, query: options.positional, topic: options.topic ?? null, type: options.type ?? null, max: options.max ?? 10 });
    if (!found.total) (await import("#knowledge/memory-use")).recordEmptySearch(await resolveProject(options.project));
    printJson(found);
    return;
  }
  if (command === "memory:show") {
    const { showMemory } = await import("#knowledge/memory");
    printJson(await showMemory({ project: options.project, names: options.positionals ?? [] }));
    return;
  }
  if (command === "note:add") {
    const { addNote } = await import("#knowledge/notes");
    printJson(await addNote({ project: options.project, title: options.title, body: options.body, kind: options.kind ?? "idea", topic: options.topic ?? null,
      paths: options.paths, to: options.to ?? null, origin: options.origin ?? "propietario" }));
    return;
  }
  if (command === "note:search") {
    const { searchNotes } = await import("#knowledge/notes");
    printJson(await searchNotes({ project: options.project, query: options.positional, topic: options.topic ?? null, kind: options.kind ?? null,
      status: options.status ?? "abierta", max: options.max ?? 10 }));
    return;
  }
  if (command === "note:list") {
    const { listNotes } = await import("#knowledge/notes");
    printJson(await listNotes({ project: options.project, topic: options.topic ?? null, status: options.status ?? "abierta" }));
    return;
  }
  if (command === "note:show") {
    const { showNotes } = await import("#knowledge/notes");
    printJson(await showNotes({ project: options.project, ids: options.positionals ?? [] }));
    return;
  }
  if (command === "note:close") {
    const { closeNote } = await import("#knowledge/notes");
    const as = [options.resolved && "resuelta", options.discarded && "descartada", options.duplicateOf && "duplicada"].filter(Boolean);
    if (as.length > 1) throw new Error(t("NOTE-CLOSE-INVALID: una nota se cierra de una sola forma: --resolved, --discarded o --duplicate-of"));
    printJson(await closeNote({ project: options.project, id: options.positional, as: as[0] ?? null, evidence: options.evidence?.join("\n") || null,
      reason: options.reason ?? null, duplicateOf: options.duplicateOf ?? null, paths: options.paths, by: options.by ?? "propietario" }));
    return;
  }
  if (command === "note:import") {
    const { importNote } = await import("#knowledge/note-import");
    printJson(await importNote({ project: options.project, memory: options.memory ?? null, doc: options.doc ?? null, title: options.title ?? null,
      kind: options.kind ?? "mejora" }));
    return;
  }
  if (command === "note:import:restore") {
    const { restoreImport } = await import("#knowledge/note-import");
    printJson(await restoreImport({ project: options.project, id: options.id }));
    return;
  }
  if (command === "note:import:list") {
    const { importReport } = await import("#knowledge/note-import");
    printJson(await importReport({ project: options.project }));
    return;
  }
  if (command === "note:review") {
    const { reviewNotes } = await import("#knowledge/notes");
    printJson(await reviewNotes({ project: options.project, ...(options.max !== undefined ? { max: options.max } : {}) }));
    return;
  }
  if (command === "note:reopen") {
    const { reopenNote } = await import("#knowledge/notes");
    printJson(await reopenNote({ project: options.project, id: options.positional, by: options.by ?? "propietario" }));
    return;
  }
  if (command === "memory:import") {
    const { importClaudeMemory } = await import("#knowledge/memory-import");
    printJson(await importClaudeMemory({ project: options.project }));
    return;
  }
  if (command === "memory:import:finish") {
    const { finishMemoryImport } = await import("#knowledge/memory-import");
    const response = await readProjectJsonInput(options.project, options.response, "response");
    printJson(await finishMemoryImport({ project: options.project, response: response.value })); return;
  }
  if (command === "memory:import:restore") {
    const { restoreMemoryImport } = await import("#knowledge/memory-import");
    printJson(await restoreMemoryImport({ project: options.project, id: options.id }));
    return;
  }
  if (command === "memory:import:list") {
    const { memoryImportList } = await import("#knowledge/memory-import");
    printJson(await memoryImportList({ project: options.project }));
    return;
  }
  if (command === "memory:sync") {
    const { syncMemoryIndex } = await import("#knowledge/memory");
    printJson(await syncMemoryIndex({ project: options.project }));
    return;
  }
  if (command === "memory:recover") {
    const { recoverMemory } = await import("#knowledge/memory-maintenance");
    printJson(await recoverMemory({ project: options.project }));
    return;
  }
  if (command === "memory:review") {
    const { memoryReviewBrief, prepareMemoryReview } = await import("#knowledge/memory-maintenance");
    printJson(memoryReviewBrief(await prepareMemoryReview({ project: options.project })));
    return;
  }
  if (command === "memory:review:check") {
    const { checkMemorySources } = await import("#knowledge/memory-maintenance");
    printJson(await checkMemorySources({ project: options.project }));
    return;
  }
  if (command === "memory:review:finish") {
    const { finishMemoryReview } = await import("#knowledge/memory-maintenance");
    const response = await readProjectJsonInput(options.project, options.response, "response");
    printJson(await finishMemoryReview({ project: options.project, response: response.value })); return;
  }
  if (command === "memory:review:restore") {
    const { restoreMemoryReview } = await import("#knowledge/memory-maintenance");
    printJson(await restoreMemoryReview({ project: options.project, id: options.id }));
    return;
  }
  if (command === "memory:review:cancel") {
    const { cancelMemoryReview } = await import("#knowledge/memory-maintenance");
    printJson(await cancelMemoryReview({ project: options.project, id: options.id }));
    return;
  }
  if (command === "memory:review:history") {
    const { memoryReviewHistory } = await import("#knowledge/memory-maintenance");
    printJson(await memoryReviewHistory({ project: options.project }));
    return;
  }
  if (command === "memory:review:show") {
    const { showMemoryReview } = await import("#knowledge/memory-maintenance");
    printJson(await showMemoryReview({ project: options.project, id: options.id }));
    return;
  }
  if (command === "memory:reset-context") {
    const { resetMemoryContext } = await import("#agents/delegation-store");
    printJson(await resetMemoryContext({ project: options.project, sessionId: options.sessionId }));
    return;
  }
  if (command === "memory:remove") {
    const { removeMemory } = await import("#knowledge/memory");
    printJson(await removeMemory({ project: options.project, name: options.name }));
    return;
  }
  if (command === "explore") {
    const { startExploration } = await import("#knowledge/explore");
    printJson(await startExploration({ project: options.project, sessionId: options.sessionId }));
    return;
  }
  if (command === "explore:offer") {
    const { answerExplorationOffer } = await import("#knowledge/exploration-offer");
    printJson(await answerExplorationOffer({ project: options.project, answer: options.decline ? "declined" : options.later ? "later" : null })); return;
  }
  if (command === "explore:classify") {
    const { classifyExploration } = await import("#knowledge/explore");
    printJson(await classifyExploration({ project: options.project, sessionId: options.sessionId }));
    return;
  }
  if (command === "explore:report") {
    const { writeExplorationReport } = await import("#knowledge/exploration-report");
    printJson(await writeExplorationReport({ project: options.project }));
    return;
  }
  if (command === "explore:apply") {
    const { applyExploration } = await import("#knowledge/explore");
    printJson(await applyExploration({ project: options.project, sessionId: options.sessionId }));
    return;
  }
  if (command === "explore:verify") {
    const { verifyExploration } = await import("#knowledge/explore");
    const verified = await verifyExploration({ project: options.project, findings: options.findings ?? [] });
    printJson(verified);
    if (!verified.ok) process.exitCode = 1;
    return;
  }
  if (command === "explore:finding") {
    const { annotateExplorationFinding, readExplorationFinding, recordExplorationFinding } = await import("#knowledge/findings-ledger");
    if (options.from === undefined) {
      if (options.id === undefined || (options.request === undefined && options.rollback === undefined)) {
        throw new Error(t("FINDING-INVALID: explore:finding exige --from FILE, o --id H-NNN con --request SLUG o --rollback TEXT"));
      }
      const root = await resolveProject(options.project);
      await readExplorationFinding(root, options.id);
      printJson(await annotateExplorationFinding(root, options.id, { ...(options.request !== undefined ? { request: options.request } : {}),
        ...(options.rollback !== undefined ? { rollback: options.rollback } : {}) }));
      return;
    }
    printJson(await recordExplorationFinding({ project: options.project, input: await readProjectJson(options.project, options.from, "--from"),
      id: options.id ?? null, agentId: options.agentId ?? null }));
    return;
  }
  if (command === "inspect") {
    const { runInspection } = await import("#knowledge/inspection");
    printJson(await runInspection({ project: options.project }));
    return;
  }
  if (command === "inspect:triage") {
    const { triageInspection } = await import("#knowledge/inspection-triage");
    printJson(await triageInspection({ project: options.project, sessionId: options.sessionId }));
    return;
  }
  if (command === "inspect:decide") {
    const { decideInspection } = await import("#knowledge/inspection-triage");
    if ([options.authorize, options.decline, options.later].filter(Boolean).length > 1) throw new Error(t("INSPECT-DECISION-INVALID: --authorize, --decline o --later, sólo uno"));
    if ((options.findings ?? []).length !== 1) throw new Error(t("INSPECT-DECISION-INVALID: un hallazgo por decisión: --finding H-NNN"));
    printJson(await decideInspection({ project: options.project, sessionId: options.sessionId, finding: options.findings[0],
      decision: options.authorize ? "authorize" : options.decline ? "decline" : options.later ? "later" : null, initiative: options.initiativeId })); return;
  }
  if (command === "inspect:explore") {
    const { startInspectionExplore } = await import("#knowledge/inspection-explore");
    printJson(await startInspectionExplore({ project: options.project, sessionId: options.sessionId }));
    return;
  }
  if (command === "explore:findings") {
    const { listExplorationFindings } = await import("#knowledge/findings-ledger");
    printJson({ findings: await listExplorationFindings(await resolveProject(options.project)) });
    return;
  }
  if (command === "explore:probe") {
    const { PROBE_HOST_RETIRED, parseProbeParams, probeCatalog, runProbe } = await import("#knowledge/probes");
    // La vía por ssh se retiró en 22.0.0 (X1): se dice cuál es la nueva, no un «desconocido».
    if (options.host !== undefined) throw new Error(PROBE_HOST_RETIRED);
    const params = parseProbeParams(options.params);
    for (const name of ["query", "url"]) {
      if (options[name] === undefined) continue;
      if (params[name] !== undefined && params[name] !== options[name]) throw new Error(t`PROBE-PARAM-INVALID: ${name} repetida con valores distintos`);
      params[name] = options[name];
    }
    printJson(options.type === undefined ? { types: probeCatalog() }
      : await runProbe({ project: options.project, type: options.type, params }));
    return;
  }
  if (command === "docker:on" || command === "docker:off" || command === "docker:status") {
    const { projectDockerOff, projectDockerOn, projectDockerStatus } = await import("#execution/project-docker");
    const { project, memory, cpus, yes } = options;
    printJson(command === "docker:on" ? await projectDockerOn({ project, memory, cpus }) : command === "docker:off" ? await projectDockerOff({ project, yes }) : await projectDockerStatus({ project }));
    return;
  }

  if (command === "project:pack" || command === "project:rehearse") {
    const { packProject, rehearsePackage } = await import("#execution/move/pack");
    const { project, name, out, leave, package: folder, key } = options;
    const report = command === "project:pack" ? await packProject({ project, name, out, leave }) : await rehearsePackage({ folder, key });
    printJson(report);
    if (report.status !== "PASS") process.exitCode = 1;
    return;
  }

  if (command === "persona:config" || command === "persona:check") {
    const { checkPersona, configurePersona } = await import("#execution/test-persona");
    printJson(command === "persona:check" ? await checkPersona({ project: options.project })
      : await configurePersona({ project: options.project, label: options.label, scope: options.scope, command: options.command }));
    return;
  }

  if (command === "verify:config") {
    const { configureLive } = await import("#execution/live-verification");
    printJson(await configureLive({ project: options.project, command: options.command, url: options.url, cleanup: options.cleanup }));
    return;
  }
  if (command === "verify:skip") {
    const { askToSkip } = await import("#work/live-closing");
    printJson(await askToSkip({ project: options.project, id: options.id }));
    return;
  }
  if (command === "verify:clean") {
    const { cleanLeftovers } = await import("#execution/live-verification");
    const result = await cleanLeftovers({ project: options.project });
    printJson(result);
    if (result.left.length) process.exitCode = 1;
    return;
  }
  if (command === "verify:live") {
    const { verifyLive } = await import("#execution/live-verification");
    const result = await verifyLive({ project: options.project });
    printJson(result);
    if (result.status !== "PASS") process.exitCode = 1;
    return;
  }

  if (command === "deploy:config") {
    const { configureDeploy } = await import("#execution/deploy");
    printJson(await configureDeploy({ project: options.project, command: options.command, verify: options.verify, rollback: options.rollback, files: options.paths.length ? options.paths : undefined }));
    return;
  }
  if (command === "deploy") {
    // Dentro del encierro del chat no hay con qué publicar: se le pide al propietario por la puerta.
    if (insideWall()) { process.exitCode = (await import("#chat/ask-door")).askDoor("nilo", ["deploy"], options.project); return; }
    const { runDeploy } = await import("#execution/deploy");
    const result = await runDeploy({ project: options.project });
    printJson(result);
    if (result.status !== "DEPLOYED") process.exitCode = 1;
    return;
  }
  if (command === "git:identity:show") {
    const { showGitIdentity } = await import("#install/git-identity");
    printJson(await showGitIdentity(options));
    return;
  }
  if (command === "git:identity:apply") {
    const { applyGitIdentity } = await import("#install/git-identity");
    printJson(await applyGitIdentity(options));
    return;
  }
  if (command === "git:hooks:install") {
    const { installGitHooks } = await import("#install/git-identity");
    printJson(await installGitHooks(options));
    return;
  }
  if (command === "git:identity:check") {
    const { checkGitIdentity } = await import("#install/git-identity");
    printJson(await checkGitIdentity(options));
    return;
  }
  if (command === "git:identity:guard") {
    const { guardGitIdentity } = await import("#install/git-identity");
    let stdin = "";
    if (options.hook === "pre-push") for await (const chunk of process.stdin) stdin += chunk;
    const verdict = await guardGitIdentity({ project: options.project, repository: options.repository ?? null, hook: options.hook, stdin,
      command: options.command ?? "", agentId: options.agentId ?? null, sessionId: options.sessionId ?? null });
    // El hook de Claude lee el veredicto; los de Git sólo miran el código de salida.
    if (options.hook === "claude") printJson(verdict);
    if (!verdict.ok) {
      process.stderr.write(t`ERROR: ${verdict.code ?? "GIT-IDENTITY-MISMATCH"}: ${verdict.reasons.join("; ")}. Arréglalo con ${verdict.fix}\n`);
      process.exitCode = EXIT_CODES.gate;
    }
    return;
  }
  // Protocolo de helper de Git: la salida son pares clave=valor, no JSON.
  if (command === "git:credential") {
    const { gitCredential } = await import("#install/git-identity");
    await gitCredential({ login: options.login, action: options.action });
    return;
  }
  if (command === "owner:set") {
    const { setOwnerProfile } = await import("#governance/owner-profile");
    const fields = options.from === undefined ? undefined : await readProjectJson(options.project, options.from, "--from");
    printJson(await setOwnerProfile({ ...options, fields })); return;
  }

  // `nilo next` es quien entrega al orchestrator (también desde el hook de contexto): imprime la decisión y
  // después aplica sus efectos (V1, 22.4.1). Los demás lectores de next sólo deciden.
  if (command === "next") {
    const { applyNextEffects, nextDetail, recordNextTurn } = await import("#work/next");
    const { reusableNextDecision } = await import("#work/next-reuse");
    const { UNATTENDED_ENV } = await import("#autonomy/machine");
    const startedAt = new Date();
    // Lo sin dueño se mide en vivo sólo al pedirlo (RD2, 1.6.0); si no, next enseña la última medida del cierre del turno.
    // La decisión anterior de la sesión si nada de lo que lee cambió (RD3, 1.6.0); si no, una nueva, que se guarda tras aplicar sus efectos.
    const { payload, effects, remember } = await reusableNextDecision({ ...options, liveUnowned: options.detail === "unowned" });
    const text = printJson(options.detail !== undefined ? nextDetail(payload, options.detail) : payload);
    const endedAt = new Date();
    await applyNextEffects(options.project ?? ".", effects, { unattended: Boolean(process.env[UNATTENDED_ENV]) });
    await remember();
    // Lo que cuesta cada turno (ME1, 1.5.0): una sección pedida aparte no es un turno.
    if (options.detail === undefined) await recordNextTurn(options.project ?? ".", { startedAt, endedAt, bytes: Buffer.byteLength(text, "utf8"), sessionId: options.sessionId ?? null });
    return;
  }

  // `status` es deliberadamente salud global: informa del estado del proyecto,
  // no juzga un candidato.
  if (command === "status") {
    const { validateProject } = await import("#validation/validate");
    const { listWorkItems } = await import("#work/work-items");
    const { listClaims } = await import("#work/claims");
    const report = await validateProject(options.project);
    const items = await listWorkItems(options.project);
    const claims = await listClaims(options.project);
    printJson({ ok: report.ok, errors: report.errors, warnings: report.warnings, work_items: items.map(({ id, status, risk, goal }) => ({ id, status, risk, goal })), claims });
    if (!report.ok) process.exitCode = 1;
    return;
  }

  if (command === "context") {
    const { renderCurrentHandoff } = await import("#work/handoff");
    console.log(await renderCurrentHandoff(options.project));
    return;
  }

  if (command === "generate") {
    const { generateCurrent, writeHandoff } = await import("#work/handoff");
    const generated = await generateCurrent(options.project);
    printJson(options.handoff ? { current: generated.current, handoff: (await writeHandoff(options.project)).path } : generated.current);
    return;
  }

  if (command === "work:add" && options.from !== undefined) {
    const { addWorkItemFromSpec } = await import("#work/work-items");
    const { generateCurrent } = await import("#work/handoff");
    const spec = await readProjectJson(options.project, options.from, "--from");
    // El code_unit puede venir como ruta a su JSON: se lee con las mismas reglas.
    const codeUnit = typeof spec?.code_unit === "string" ? await readProjectJson(options.project, spec.code_unit, "code_unit", { fromRoot: true }) : undefined;
    const item = await addWorkItemFromSpec({ project: options.project, spec, source: options.from, codeUnit, dryRun: options.dryRun,
      agentId: options.agentId, claimId: options.claimId, delegationId: options.delegationId, sessionId: options.sessionId });
    if (!options.dryRun) await generateCurrent(options.project);
    printJson(options.dryRun ? item : await withRelatedNotes(options.project, [item], await withExternalNeed(options, item.id, item)));
    return;
  }

  if (command === "work:add") {
    const { addWorkItem } = await import("#work/work-items");
    const { generateCurrent } = await import("#work/handoff");
    if (options.codeUnitPath !== undefined) options.codeUnit = await readProjectJson(options.project, options.codeUnitPath, "--code-unit");
    const item = await addWorkItem({ ...options, executionProfile: options.profile });
    await generateCurrent(options.project);
    printJson(await withRelatedNotes(options.project, [item], await withExternalNeed(options, item.id, item)));
    return;
  }

  if (command === "work:quick") {
    const { quickRequest } = await import("#work/quick-request");
    const { generateCurrent } = await import("#work/handoff");
    const result = await quickRequest(options);
    if (!options.dryRun) await generateCurrent(options.project);
    printJson(options.dryRun ? result : await withRelatedNotes(options.project, [result.unit], result));
    return;
  }

  if (command === "work:show") {
    const { showWorkItem } = await import("#work/work-show");
    printJson(await showWorkItem(options));
    return;
  }

  if (command === "work:list") {
    const { listWorkItems } = await import("#work/work-items");
    const { unitRoleStatus } = await import("#agents/role-requirements");
    const { readWorkPlan } = await import("#work/work-plan");
    const items = await listWorkItems(options.project);
    // Los roles obligatorios se ven antes de empezar, no al chocar con el cierre,
    // y con el mismo criterio que aplicara el cierre: `requiredRolesFor` decide
    // solo por riesgo, asi que usarla aqui anunciaba un auditor que el cierre iba
    // a eximir. El estado se lee del historial y del code-run de cada unit.
    const withRoles = [];
    const root = await resolveProject(options.project);
    for (const item of items) {
      withRoles.push({ ...item, required_roles: await unitRoleStatus(root, item) });
    }
    printJson({ work_items: withRoles, work_plan: await readWorkPlan(options.project) });
    return;
  }

  if (command === "work:update") {
    const { updateWorkUnit } = await import("#work/work-update");
    const { generateCurrent } = await import("#work/handoff");
    if (options.from === undefined) throw new Error(t("WORK-UPDATE-INVALID: work:update exige --from FILE con los campos que cambian"));
    const spec = await readProjectJson(options.project, options.from, "--from");
    // Como en work:add --from, el code_unit puede venir como ruta a su JSON.
    if (typeof spec?.code_unit === "string") spec.code_unit = await readProjectJson(options.project, spec.code_unit, "code_unit", { fromRoot: true });
    const result = await updateWorkUnit({ project: options.project, id: options.id, spec, reason: options.reason,
      agentId: options.agentId, claimId: options.claimId, delegationId: options.delegationId, sessionId: options.sessionId });
    await generateCurrent(options.project);
    const withNeed = result.change.fields.includes("needs_external") ? await withExternalNeed(options, options.id, result) : result;
    printJson(await withRelatedNotes(options.project, [result.item], withNeed));
    return;
  }

  if (command === "work:block:scope") {
    const { expandBlockScope } = await import("#work/block-scope");
    printJson(await expandBlockScope({ project: options.project, block: options.block, add: options.add, reason: options.reason,
      sessionId: options.sessionId }));
    return;
  }

  if (command === "work:interface") {
    const { declareInterface, removeInterface } = await import("#work/interfaces");
    const shared = { project: options.project, initiative: options.initiativeId, reason: options.reason, sessionId: options.sessionId };
    if (Boolean(options.remove) === (options.from !== undefined)) throw new Error(t("INTERFACE-INVALID: work:interface lleva --from FILE (declararla o cambiarla) o --remove ID (quitarla)"));
    printJson(options.remove ? await removeInterface({ ...shared, id: options.positional })
      : await declareInterface({ ...shared, spec: await readProjectJson(options.project, options.from, "--from") }));
    return;
  }

  if (command === "work:split") {
    const { splitInitiative } = await import("#work/work-split");
    const { generateCurrent } = await import("#work/handoff");
    const result = await splitInitiative({ project: options.project, initiative: options.initiativeId, units: options.units, title: options.title,
      initiativePurpose: options.initiativePurpose, initiativeRelease: options.initiativeRelease, reason: options.reason, sessionId: options.sessionId });
    await generateCurrent(options.project);
    printJson(result);
    return;
  }

  if (command === "work:remove") {
    const { removeWorkUnit } = await import("#work/work-remove");
    const { generateCurrent } = await import("#work/handoff");
    const { launchReadyUnits } = await import("#execution/block-run");
    const { blockOf } = await import("#work/blocks");
    const { blockAuditState } = await import("#work/block-state");
    const root = await resolveProject(options.project);
    const block = await blockOf(root, options.id).catch(() => null);
    const result = await removeWorkUnit({ project: options.project, id: options.id, reason: options.reason,
      agentId: options.agentId, claimId: options.claimId, delegationId: options.delegationId, sessionId: options.sessionId });
    await generateCurrent(options.project);
    // Era la última abierta de su bloque: las demás se cerraron por separado y nadie las comprobó juntas (VF2, 1.7.0).
    const joint = block && options.sessionId && (await blockAuditState(root, block.ref).catch(() => null))?.ready === "joint"
      ? await launchReadyUnits({ root, block: block.ref, sessionId: options.sessionId }) : null;
    printJson({ ...result, ...(joint ? { block_run: joint } : {}) });
    return;
  }

  if (command === "work:review") {
    const { reviewWorkItems } = await import("#work/work-items");
    printJson(await reviewWorkItems(options.project));
    return;
  }

  if (command === "work:definition-report") {
    const { reportWorkDefinition } = await import("#work/work-items");
    printJson(await reportWorkDefinition(options.project));
    return;
  }

  if (command === "work:plan") {
    const { readWorkPlan } = await import("#work/work-plan");
    printJson(await readWorkPlan(options.project));
    return;
  }

  if (command === "work:plan:write") {
    const { getWorkItem } = await import("#work/work-items");
    const { writeWorkPlan } = await import("#work/work-plan");
    const { lintPlan } = await import("#work/plan-lint");
    const plan = await readProjectJson(options.project, options.plan, "--plan");
    const written = await writeWorkPlan({ ...options, plan });
    const root = await resolveProject(options.project);
    const ids = written.initiatives.flatMap((initiative) => initiative.phases.flatMap((phase) => phase.blocks.flatMap((block) => block.units.map((unit) => unit.work_item_id))));
    const items = [];
    for (const id of ids) items.push((await getWorkItem(root, id)).item);
    // La revisión del plan de lo que se escribió (PL1, 1.5.0): el árbol no cambia las units, así que avisa.
    const lint = await lintPlan({ project: root, initiatives: written.initiatives.map((initiative) => initiative.id) });
    printJson({ ...await withRelatedNotes(options.project, items, written), plan_lint: lint });
    return;
  }

  if (command === "plan:audit") {
    const { recordPlanAudit } = await import("#work/plan-audit");
    printJson(await recordPlanAudit({ project: options.project, initiative: options.initiativeId, agentId: options.agentId, delegationId: options.delegationId,
      verdict: options.verdict, findings: options.findings ?? [] }));
    return;
  }
  if (command === "plan:lint") {
    const { lintPlan } = await import("#work/plan-lint");
    printJson(await lintPlan({ project: options.project, initiatives: options.initiativeId ? [options.initiativeId] : null }));
    return;
  }

  if (command === "work:reconcile") {
    const { reconcileWorkTree } = await import("#work/work-plan");
    printJson(await reconcileWorkTree(options));
    return;
  }
  if (command === "work:verify") {
    const { verifyWorkTree } = await import("#work/work-plan");
    printJson(await verifyWorkTree(options));
    return;
  }
  if (command === "work:archive") {
    const { archiveDoneWork } = await import("#work/work-plan");
    if (!options.apply) throw usageError(t("work:archive requiere --apply")); printJson(await archiveDoneWork(options));
    return;
  }
  if (command === "work:index:rebuild") {
    const { rebuildWorkIndex } = await import("#work/work-plan");
    if (!options.apply) throw usageError(t("work:index:rebuild requiere --apply")); printJson(await rebuildWorkIndex(options.project));
    return;
  }

  if (command === "work:search") {
    const { searchWork } = await import("#work/work-plan");
    printJson(await searchWork(options));
    return;
  }

  if (command === "delicate:run") {
    process.exitCode = await (await import("#execution/asked-order")).runAskedOrder(args[1]);
    return;
  }

  if (command === "tool:gate") {
    const { gateOutput } = await import("#agents/tool-policy");
    let raw = "";
    for await (const chunk of process.stdin) raw += chunk;
    process.stdout.write(JSON.stringify(await gateOutput(await resolveProject(options.project), JSON.parse(raw || "{}"), { host: options.host ?? "claude", accepts: acceptedFlags }) ?? {}));
    return;
  }

  if (command === "claim") {
    const { bindClaim, claimBlock, claimWorkItem } = await import("#work/claims");
    const { generateCurrent } = await import("#work/handoff");
    const { EXTERNAL_ENV, ROLE_AGENT_ENV } = await import("#agents/roles");
    const { assertWorkSession } = await import("#agents/session-purpose");
    const { SESSION_ENV } = await import("#work/planning-authority");
    // Una consulta no reclama units (SES1, 1.4.0): la sesión llega en el entorno de su Bash, también a sus subagentes.
    if (process.env[SESSION_ENV]) await assertWorkSession(await resolveProject(options.project), process.env[SESSION_ENV]);
    const claim = options.block ? await claimBlock(options) : await claimWorkItem(options);
    // En el run de un rol (K2, 22.8.0) el claim se liga a su agente desde el entorno, sin depender del hook del proveedor.
    if (process.env[EXTERNAL_ENV] && process.env[ROLE_AGENT_ENV] && claim?.claim_id) {
      await bindClaim({ project: options.project, claimId: claim.claim_id, agentId: process.env[ROLE_AGENT_ENV] });
    }
    await generateCurrent(options.project);
    printJson(claim);
    return;
  }

  if (command === "release") {
    const { releaseBlockClaim, releaseClaim } = await import("#work/claims");
    const { generateCurrent } = await import("#work/handoff");
    const result = options.block ? await releaseBlockClaim(options) : await releaseClaim(options);
    await generateCurrent(options.project);
    printJson(result);
    return;
  }

  if (command === "human-gate:add") {
    const { declareQuestions } = await import("#work/human-gate");
    if (options.from === undefined) throw new Error(t("HUMAN-GATE-QUESTION-INVALID: human-gate:add exige --from FILE con las preguntas"));
    const input = await readProjectJson(options.project, options.from, "--from");
    printJson(await declareQuestions({ project: options.project, initiative: options.initiativeId, id: options.id,
      questions: Array.isArray(input) ? input : input?.questions, sessionId: options.sessionId, agentId: options.agentId, claimId: options.claimId,
      delegationId: options.delegationId, owner: options.owner }));
    return;
  }

  if (command === "human-gate:list") {
    const { listHumanGates } = await import("#work/human-gate");
    printJson(await listHumanGates({ project: options.project, initiative: options.initiativeId, provider: options.provider }));
    return;
  }

  if (command === "human-gate:answer") {
    const { answerHumanGate } = await import("#work/human-gate");
    const file = options.answers === undefined ? undefined : await readProjectJson(options.project, options.answers, "--answers");
    const wrapped = file && typeof file.answers === "object" && !Array.isArray(file.answers);
    printJson(await answerHumanGate({ project: options.project, initiative: options.initiativeId,
      answers: wrapped ? file.answers : file, annotations: wrapped ? file.annotations : undefined,
      questionId: options.question, choice: options.choice, other: options.other, note: options.note }));
    return;
  }

  if (command === "decision:record") {
    const { recordDecision } = await import("#work/role-decision");
    printJson(await recordDecision({ project: options.project, id: options.id, sessionId: options.sessionId, role: options.role,
      agentId: options.agentId, claimId: options.claimId, delegationId: options.delegationId, decision: options.decision }));
    return;
  }

  if (command === "claims") {
    const { listClaims } = await import("#work/claims");
    printJson(await listClaims(options.project));
    return;
  }

  if (command === "history:record") {
    const { generateCurrent } = await import("#work/handoff");
    const { recordRoleOutcome } = await import("#work/history");
    const result = await recordRoleOutcome(options);
    await generateCurrent(options.project);
    printJson(result);
    return;
  }

  if (command === "history") {
    const { readHistory } = await import("#work/history-store");
    printJson(await readHistory(options.project, options.id));
    return;
  }

  if (command === "quality:validation:list") {
    const { listQualityValidations } = await import("#quality/quality-validations");
    printJson(await listQualityValidations(options.project));
    return;
  }
  if (command === "structure:check") {
    const { structureCheck } = await import("#quality/structure");
    // Sin exigir instalación: en el árbol aislado de un bloque no hay .Nilo/ (E1, 22.8.0).
    const report = await structureCheck(resolve(options.project ?? "."), { base: options.base ?? "HEAD" });
    printJson(report);
    if (!report.ok) process.exitCode = 1;
    return;
  }
  if (command === "architecture:show") {
    const { showArchitecture } = await import("#work/architecture-gate");
    printJson(await showArchitecture({ project: options.project, app: options.app ?? null, change: Boolean(options.change) }));
    return;
  }
  if (command === "architecture:propose") {
    const { proposeArchitecture } = await import("#work/architecture-gate");
    printJson(await proposeArchitecture({ project: options.project, sessionId: options.sessionId, app: options.app ?? null, change: Boolean(options.change) }));
    return;
  }
  if (command === "architecture:apply") {
    const { applyArchitecture } = await import("#work/architecture-gate");
    printJson(await applyArchitecture({ project: options.project, sessionId: options.sessionId }));
    return;
  }

  if (command === "suggest:list" || command === "suggest:propose" || command === "suggest:apply") {
    const { applySuggestion, listSuggestions, proposeSuggestion } = await import("#work/suggestions");
    const { project, sessionId, id, initiativeId: initiative, already, decline } = options;
    printJson(command === "suggest:list" ? await listSuggestions({ project }) : command === "suggest:propose" ? await proposeSuggestion({ project, sessionId, id })
      : await applySuggestion({ project, sessionId, id, initiative, already, decline }));
    return;
  }

  if (command === "quality:container") {
    const { checkProjectContainer } = await import("#execution/container-check");
    const { project, id, writeSet, context, port, envFile, buildOnly, apply } = options;
    const report = await checkProjectContainer({ project, id, file: writeSet[0], context, port, envFile, buildOnly, apply });
    printJson(report);
    if (report.status === "FAIL") process.exitCode = 1;
    return;
  }

  if (command === "quality:validation:add") {
    const { addQualityValidation } = await import("#quality/quality-validations");
    printJson(await addQualityValidation({ project: options.project, id: options.id, category: options.category, scope: options.scope,
      command: options.command, apply: options.apply }));
    return;
  }

  if (command === "failures:list") {
    const { listFailures } = await import("#quality/failure-checks");
    printJson(await listFailures({ project: options.project, all: Boolean(options.all) }));
    return;
  }
  if (command === "failures:dismiss") {
    const { dismissFailures } = await import("#quality/failure-checks");
    printJson(await dismissFailures({ project: options.project, sessionId: options.sessionId, failures: listOption(options.failures), reason: options.reason }));
    return;
  }
  if (command === "failures:check") {
    const { checkFailures } = await import("#quality/failure-checks");
    printJson(await checkFailures({ project: options.project, sessionId: options.sessionId, id: options.id, category: options.category, scope: options.scope,
      command: options.command, failures: listOption(options.failures), files: listOption(options.files) }));
    return;
  }

  if (command === "quality:validation:remove") {
    const { removeQualityValidation } = await import("#quality/quality-validations");
    printJson(await removeQualityValidation(options));
    return;
  }

  if (command === "quality:doctor") {
    const { qualityDoctor } = await import("#quality/quality-doctor");
    const report = await qualityDoctor(options.project);
    printJson(report);
    if (!report.ok) process.exitCode = 1;
    return;
  }

  if (command === "session:list") {
    const { listAgentSessions } = await import("#agents/agents");
    printJson(await listAgentSessions(options.project));
    return;
  }
  if (command === "delegation:add") {
    const { createDelegation } = await import("#agents/agents");
    const { readAgentSession } = await import("#agents/delegation-store");
    const { refreshObservations, roleExecutorProviders } = await import("#agents/role-executor");
    // Desde un comando, nunca desde un hook (E1, 22.5.0): las CLIs que el rol puede usar (EJ1) se vuelven a observar si caducó su observación.
    if (options.role && options.sessionId) {
      const root = await resolveProject(options.project);
      const session = await readAgentSession(root, options.sessionId);
      const providers = session ? await roleExecutorProviders(root, { role: options.role, principal: session.provider }) : [];
      if (providers.length) {
        const { refreshProjectLimits } = await import("#agents/account-quota");
        await Promise.all([refreshObservations(root, { principal: session.provider, providers }), refreshProjectLimits(root, providers)]);
      }
    }
    printJson(await createDelegation(options)); return;
  }
  if (command === "delegation:complete") {
    const { completeDelegation } = await import("#agents/delegation-store");
    printJson(await completeDelegation(options));
    return;
  }
  if (command === "delegation:started") {
    const { confirmDelegationLaunch } = await import("#agents/delegation-store");
    printJson(await confirmDelegationLaunch(options));
    return;
  }
  if (command === "delegation:list") {
    const { listDelegations } = await import("#agents/delegation-store");
    printJson(await listDelegations(options.project));
    return;
  }
  if (command === "external:list") {
    const { listExternalAgents } = await import("#agents/external-agents");
    printJson(await listExternalAgents({ project: options.project, sessionId: options.sessionId, initiative: options.initiativeId }));
    return;
  }
  if (command === "external:run") {
    const { runExternalAgent } = await import("#agents/external-agents");
    const result = await runExternalAgent({ project: options.project, sessionId: options.sessionId, initiative: options.initiativeId, id: options.id,
      provider: options.provider, resume: options.resume, task: options.task, taskFile: options.taskFile, write: options.write === true, timeoutMin: options.timeoutMin,
      background: options.background === true });
    printJson(result);
    if (result.status !== "COMPLETED" && result.status !== "RUNNING") process.exitCode = 1;
    return;
  }
  if (command === "external:status") {
    const { externalRunStatus } = await import("#agents/external-agents");
    const result = await externalRunStatus({ project: options.project, run: options.run, id: options.id, initiative: options.initiativeId, wait: options.wait === true });
    printJson(result);
    if (options.run !== undefined && result.status !== "COMPLETED" && result.status !== "RUNNING") process.exitCode = 1;
    return;
  }
  if (command === "external:supervise") {
    const { superviseExternalRun } = await import("#agents/external-agents");
    const { launchDeliveredBlock } = await import("#execution/block-run");
    const run = await superviseExternalRun({ project: options.project, runId: options.run });
    // Lo que entregó un rol en la otra CLI se juzga desde aquí, fuera de su aislamiento (VF1, 1.6.1).
    if (run.role_run && run.work_item_id) await launchDeliveredBlock({ project: options.project, unit: run.work_item_id, delegationId: run.role_run.delegation_id });
    if (run.status !== "COMPLETED") process.exitCode = 1;
    return;
  }
  if (command === "processes:list") {
    const { listLeftovers } = await import("#execution/leftovers");
    printJson(await listLeftovers());
    return;
  }
  if (command === "runtime:clean") {
    const { cleanRuntime } = await import("#work/runtime-cleanup");
    const result = await cleanRuntime({ project: options.project, apply: Boolean(options.apply), names: options.delete ? listOption(options.delete) : [] });
    printJson(result);
    if (result.failed) process.exitCode = 1;
    return;
  }
  if (command === "processes:clean") {
    const { cleanLeftovers } = await import("#execution/leftovers");
    const pids = options.pid ? listOption(options.pid).map(Number) : null;
    if (pids?.some((pid) => !Number.isInteger(pid) || pid <= 1)) throw new Error(t("PROCESS-PID-INVALID: --pid son números de proceso separados por comas; los da nilo processes:list"));
    const result = await cleanLeftovers({ apply: Boolean(options.apply), pids, session: options.sessionId ?? null });
    printJson(result);
    if (result.status === "PARTIAL") process.exitCode = 1;
    return;
  }
  if (command === "agents:doctor") {
    const { agentRuntimeDoctor } = await import("#agents/agents");
    const report = await agentRuntimeDoctor(options.project);
    printJson(report);
    if (!report.ok) process.exitCode = 1;
    return;
  }
  if (command === "roles:list") {
    const { listRoles } = await import("#agents/agents");
    printJson(await listRoles(options.project));
    return;
  }
  if (command === "profile:show") {
    const { showModelProfile } = await import("#agents/model-profile");
    printJson(await showModelProfile({ project: options.project }));
    return;
  }
  if (command === "profile:advice") {
    const { profileAdvice } = await import("#runtime/profile-advice");
    printJson(await profileAdvice({ project: options.project }));
    return;
  }
  if (command === "profile:create" || command === "profile:delete") {
    const { createModelProfile, deleteModelProfile } = await import("#agents/model-profile");
    printJson(command === "profile:create" ? await createModelProfile({ project: options.project, name: options.name, from: options.from, local: Boolean(options.local) })
      : await deleteModelProfile({ project: options.project, name: options.name }));
    return;
  }
  if (command === "profile:set") {
    const { agentIntegrationStatus, syncAgentIntegration } = await import("#agents/hooks");
    const { setModelProfile } = await import("#agents/model-profile");
    const configured = await setModelProfile({ project: options.project, profile: options.modelProfile, role: options.role, model: options.model, effort: options.effort, clear: Boolean(options.clear),
      executor: options.executor, launchMemory: options.launchMemory, provider: options.provider, family: options.family, onExhausted: options.onExhausted, risk: options.risk, name: options.name, saveAt: options.saveAt });
    // Cambiar el perfil regenera lo que lo aplica (P2, 22.5.0): los perfiles nativos generados y la sesión, si la integración está.
    const root = await resolveProject(options.project);
    const installed = (await agentIntegrationStatus(root)).status !== "missing";
    const integration = installed ? await syncAgentIntegration({ project: root, apply: true }) : null;
    // La cuenta elegida se mira ahora, no en su primera delegación (CU4, 1.7.4).
    const checked = options.executor !== undefined && !options.clear ? await (await import("#agents/agent-accounts")).checkAgentAccounts(root, { role: options.role }) : [];
    printJson({ ...configured, ...(checked.length ? { checked } : {}), integration: integration ? { native_profiles: integration.native_profiles, session: integration.session }
      : t("la integración de agente no está instalada: el perfil se aplicará cuando la instales (nilo agents:integration --apply)") }); return;
  }
  if (command === "roles:doctor") {
    const { roleMatrixDoctor } = await import("#agents/agents");
    const report = await roleMatrixDoctor(options.project);
    printJson(report);
    if (!report.ok) process.exitCode = 1;
    return;
  }
  if (command === "upgrade") {
    const { applyUpgrade } = await import("#install/migrations");
    const upgraded = await applyUpgrade(options);
    const approval = upgraded.applied ? await codexApproval(upgraded.project) : null;
    printJson(approval ? { ...upgraded, codex_approval: approval } : upgraded);
    return;
  }
  if (command === "upgrade:verify") {
    const { verifyBackup } = await import("#install/migrations");
    printJson(await verifyBackup(options.backup));
    return;
  }
  if (command === "upgrade:rollback") {
    const { rollbackUpgrade } = await import("#install/migrations");
    printJson(await rollbackUpgrade(options));
    return;
  }
  if (command === "update") {
    // Delante de una persona, todo seguido: la versión y sus proyectos (TR6, 1.7.3). Sin ella, lo de siempre.
    const ui = dialog();
    if (options.yes || (ui && !options.check && !options.save)) {
      const { guidedUpdate } = await import("#cli/setup");
      const result = await guidedUpdate({ ui, yes: options.yes === true, apply: options.apply === true, project: options.project });
      if (!ui) printJson(result);
      if (result.failed) process.exitCode = 1;
      return;
    }
    const { runUpdate } = await import("#runtime/self-update");
    printJson(await runUpdate({ apply: options.apply, save: options.save, project: options.project }));
    return;
  }
  if (command === "language") {
    const chosen = options.positional;
    if (chosen !== undefined && !Object.hasOwn(LANGUAGES, chosen)) throw usageError(t`LANGUAGE-UNKNOWN: ${chosen}; Nilo habla ${Object.entries(LANGUAGES).map(([id, name]) => `${id} (${name})`).join(t(" o "))}`);
    if (chosen) { chooseLanguage(chosen); speakTo(null); }
    const { language, source } = ownerLanguage();
    printJson({ language, name: LANGUAGES[language], source, available: Object.keys(LANGUAGES), ...(chosen ? { changed: true } : {}) });
    return;
  }
  if (command === "improve") {
    const { answerImprove, improveStatus, sendImprove } = await import("#runtime/improve");
    const answer = options.yes ? "accepted" : options.decline ? "declined" : options.later ? "later" : null;
    printJson(options.send ? await sendImprove() : answer ? await answerImprove({ answer }) : await improveStatus());
    return;
  }
  if (command === "harness:feedback") {
    const { sendFeedback } = await import("#runtime/harness-feedback");
    printJson(await sendFeedback(options));
    return;
  }
  if (command === "harness:feedback:publish") {
    const { removedPublish } = await import("#runtime/harness-feedback");
    removedPublish();
  }
  if (command === "harness:feedback:list") {
    const { listFeedback } = await import("#runtime/harness-feedback");
    printJson(await listFeedback());
    return;
  }
  if (command === "harness:feedback:show") {
    const { showFeedback } = await import("#runtime/harness-feedback");
    printJson(await showFeedback());
    return;
  }
  if (command === "harness:feedback:comment") {
    const { commentFeedback } = await import("#runtime/harness-feedback");
    printJson(await commentFeedback());
    return;
  }
  if (command === "filesystem:doctor") {
    const { filesystemDoctor } = await import("#validation/filesystem-doctor");
    const report = await filesystemDoctor(options.project);
    printJson(report);
    if (!report.ok) process.exitCode = 1;
    return;
  }

  if (command === "metrics") {
    const { collectMetrics } = await import("#runtime/metrics");
    printJson(await collectMetrics(options.project, { id: options.id }));
    return;
  }

  if (command === "finding:add") {
    const { createFinding } = await import("#governance/findings");
    printJson(await createFinding(options));
    return;
  }

  if (command === "finding:list") {
    const { listFindings } = await import("#governance/findings");
    printJson(await listFindings(options.project, options.id));
    return;
  }

  if (command === "finding:verify") {
    const { verifyFindings } = await import("#governance/findings");
    const report = await verifyFindings(options.project, options.id);
    printJson(report);
    if (!report.ok) process.exitCode = 1;
    return;
  }

  if (command === "finding:resolve") {
    const { resolveFinding } = await import("#governance/findings");
    printJson(await resolveFinding(options));
    return;
  }

  if (command === "finding:accept-limitation") {
    const { acceptFindingLimitation } = await import("#governance/findings");
    printJson(await acceptFindingLimitation(options));
    return;
  }

  if (command === "code:unit:validate") {
    const { reviewCodeUnit } = await import("#execution/code-unit");
    const { validateExternalContractsForUnit } = await import("#knowledge/external-service-contracts");
    const review = reviewCodeUnit(await readProjectJson(options.project, options.unit, "unit"));
    if (!review.ok) throw usageError(`CODE-UNIT-INVALID: ${review.errors.join("; ")}`);
    await validateExternalContractsForUnit({ project: options.project, unit: review.unit });
    // La advertencia se imprime con la unit, no en vez de ella: una unit que
    // nadie puede satisfacer se ve antes de delegarla, no al chocar el
    // implementador con su propio alcance.
    printJson({ ...review.unit, warnings: review.warnings, scope_notes: review.scope_notes });
    return;
  }

  if (command === "external:contract:record") {
    const { recordExternalServiceContract } = await import("#knowledge/external-service-contracts");
    printJson(await recordExternalServiceContract({ project: options.project, contract: await readProjectJson(options.project, options.contractPath, "--contract") }));
    return;
  }
  if (command === "external:contract:show") {
    const { readExternalServiceContract } = await import("#knowledge/external-service-contracts");
    printJson(await readExternalServiceContract({ project: options.project, id: options.id }));
    return;
  }

  if (command === "code:run:start") {
    const { startCodeRun } = await import("#execution/code-run");
    printJson(await startCodeRun({ project: options.project, workItemId: options.id, unitPath: options.unit, maxRounds: options.maxRounds }));
    return;
  }

  if (command === "code:run:show") {
    const { getWorkItem } = await import("#work/work-items");
    const { buildRunTrace } = await import("#execution/routing-trace");
    const { listDelegations } = await import("#agents/delegation-store");
    const { readCodeRun } = await import("#execution/code-run");
    const run = await readCodeRun(options.project, options.id);
    const workspace = await resolveProject(options.project);
    const item = (await getWorkItem(workspace, options.id).catch(() => null))?.item ?? null;
    // `routing_trace` reconstruye qué se decidió y por qué sin leer conversaciones.
    printJson({ ...run, routing_trace: buildRunTrace(run, { item, delegations: await listDelegations(workspace) }) });
    return;
  }

  // Alias del brief de developer: el mismo prompt que registra develop, más
  // los esquemas de lo que tiene que leer.
  if (command === "code:run:brief") {
    const { deliverBrief } = await import("#agents/briefs");
    printJson(await deliverBrief({ project: options.project, role: "developer", id: options.id, budget: options.budget }));
    return;
  }

  // La guía es texto para leer, no un documento: se imprime tal cual.
  if (command === "guide") {
    const { readGuide } = await import("#agents/guides");
    const guide = await readGuide({ project: options.project, topic: options.positional });
    if (guide.content) process.stdout.write(guide.content);
    else printJson(guide);
    return;
  }

  if (command === "brief") {
    const { deliverBrief } = await import("#agents/briefs");
    printJson(await deliverBrief({ project: options.project, role: options.role, id: options.id, budget: options.budget }));
    return;
  }

  if (command === "code:run:try") {
    const { tryAcceptance } = await import("#execution/code-run");
    printJson(await tryAcceptance({ project: options.project, id: options.id, agentId: options.agentId,
      claimId: options.claimId, delegationId: options.delegationId, checks: options.checks }));
    return;
  }

  if (command === "code:run:develop") {
    const { launchDeliveredBlock } = await import("#execution/block-run");
    const { recordDeveloperRound } = await import("#execution/code-run");
    const response = await readProjectJsonInput(options.project, options.response, "response");
    const delivered = await recordDeveloperRound({ project: options.project, id: options.id, agentId: options.agentId,
      claimId: options.claimId, delegationId: options.delegationId,
      model: options.model, response: response.value, cliInputPaths: [response.relativePath] });
    printJson({ ...delivered, block_run: await launchDeliveredBlock({ project: options.project, unit: delivered.unit_id, delegationId: options.delegationId }) });
    return;
  }

  if (command === "code:run:escalate") {
    const { escalateCodeRun } = await import("#execution/code-run");
    printJson(await escalateCodeRun({ project: options.project, id: options.id, agentId: options.agentId,
      claimId: options.claimId, delegationId: options.delegationId, reason: options.reason }));
    return;
  }
  if (command === "code:run:recover") {
    const { recoverCodeRun } = await import("#execution/code-run");
    printJson(await recoverCodeRun({ project: options.project, id: options.id, agentId: options.agentId,
      claimId: options.claimId, delegationId: options.delegationId, reason: options.reason }));
    return;
  }

  if (command === "code:run:debug:open") {
    const { openDebuggingTask } = await import("#execution/code-run");
    printJson(await openDebuggingTask({ project: options.project, id: options.id, claimId: options.claimId, reason: options.reason }));
    return;
  }

  if (command === "code:run:debug") {
    const { launchDeliveredBlock } = await import("#execution/block-run");
    const { recordDebuggerRound } = await import("#execution/code-run");
    const diagnosis = await readProjectJsonInput(options.project, options.diagnosis, "diagnosis");
    const debugged = await recordDebuggerRound({ project: options.project, id: options.id, agentId: options.agentId,
      claimId: options.claimId, delegationId: options.delegationId,
      model: options.model, diagnosis: diagnosis.value, cliInputPaths: [diagnosis.relativePath],
      scopeAuthorization: options.scopeAuthorization
        ? await readProjectJson(options.project, options.scopeAuthorization, "scope-authorization")
        : null,
      outcome: options.outcome });
    printJson(debugged.state !== "AUDITING" ? debugged
      : { ...debugged, block_run: await launchDeliveredBlock({ project: options.project, unit: debugged.unit_id, delegationId: options.delegationId }) });
    return;
  }

  if (command === "code:block:show") {
    const { blockAuditState } = await import("#work/block-state");
    printJson(await blockAuditState(await resolveProject(options.project), options.block));
    return;
  }

  if (command === "code:block:audit" || command === "code:block:accept") {
    const { blockRunStatus, launchBlockRun } = await import("#execution/block-run");
    // Desacoplados (BL2, 1.3.0): el veredicto lo deja el run; --wait lo espera aquí.
    const launched = command === "code:block:accept"
      ? await launchBlockRun({ project: options.project, kind: "accept", block: options.block, sessionId: options.sessionId })
      : await launchBlockRun({ project: options.project, kind: "audit", block: options.block, agentId: options.agentId, claimId: options.claimId,
        delegationId: options.delegationId, model: options.model,
        checkResults: options.checkResults ? await readProjectJson(options.project, options.checkResults, "check-results") : undefined });
    const result = options.wait === true && launched.status === "RUNNING"
      ? await blockRunStatus({ project: options.project, runId: launched.run_id, wait: true }) : launched;
    printJson(result);
    if (result.status === "FAILED" || result.status === "INTERRUPTED") process.exitCode = 1;
    return;
  }

  if (command === "code:block:checks") {
    const { blockCheckTemplate } = await import("#execution/block-audit");
    const template = await blockCheckTemplate({ project: options.project, block: options.block, claimId: options.claimId });
    if (options.out !== undefined) {
      const root = await resolveProject(options.project);
      const target = resolve(root, String(options.out));
      const inside = relative(root, target);
      if (!inside || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) throw new Error(t`--out está fuera del proyecto (${root}): ${options.out}`);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, `${JSON.stringify(template.check_results, null, 2)}
`, "utf8");
      printJson({ ...template, check_results: undefined, written: inside.split(sep).join("/"), checks: template.check_results.length });
      return;
    }
    printJson(template);
    return;
  }

  if (command === "code:block:status") {
    const { blockRunStatus } = await import("#execution/block-run");
    const result = await blockRunStatus({ project: options.project, runId: options.run, wait: options.wait === true });
    printJson(result);
    if (result.status === "FAILED" || result.status === "INTERRUPTED") process.exitCode = 1;
    return;
  }

  if (command === "code:block:supervise") {
    const { superviseBlockRun } = await import("#execution/block-run");
    const result = await superviseBlockRun({ project: options.project, runId: options.run });
    if (result.status !== "COMPLETED") process.exitCode = 1;
    return;
  }

  if (command === "code:block:diagnose") {
    const { diagnoseBlock } = await import("#execution/block-audit");
    // Con --cite, la sesión cita un diagnóstico preexisting abierto de otro bloque (S2, 20.1.0): no hay fichero de diagnóstico.
    const diagnosis = options.cite === undefined ? (await readProjectJsonInput(options.project, options.diagnosis, "diagnosis")).value : undefined;
    printJson(await diagnoseBlock({ project: options.project, block: options.block, agentId: options.agentId, claimId: options.claimId,
      delegationId: options.delegationId, model: options.model, diagnosis, culprit: options.culprit, cite: options.cite, sessionId: options.sessionId }));
    return;
  }

  if (command === "code:run:log") {
    const { readCodeRunLog } = await import("#execution/code-run");
    printJson(await readCodeRunLog(options.project, options.id));
    return;
  }

  if (command === "uninstall") {
    const { uninstallGenerated } = await import("#install/uninstall");
    printJson(await uninstallGenerated(options));
    return;
  }

  throw unknownCommand(command);
}

export async function main(args = process.argv.slice(2)) {
  return runCli(args);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => reportCliError(error, process.argv.slice(2)));
}
