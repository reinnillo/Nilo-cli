import { spawn } from "node:child_process";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { readJson } from "#core/json";
import { cliInputPath, exists, resolveProject } from "#core/paths";
import { agentPaths } from "#agents/delegation-store";
import { externalRunDirectory, externalRunPath, newExternalRunId, writeExternalRun } from "#agents/external-runs";
import { sessionInitiative } from "#agents/agents";
import { EXTERNAL_ENV, EXTERNAL_MARKER } from "#agents/roles";
import { CAPABILITY_IDS, EXTERNAL_CAPABILITIES, capabilityAccess } from "#agents/external-capabilities";
import { ensureExternalConsent, externalConsentVerdict, readHumanGate, requireExternalConsent } from "#work/human-gate";
import { getWorkItem } from "#work/work-items";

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
 *   que observa `detectExternalAgent`.
 * - `lastMessage`: Codex escribe su último mensaje en un fichero (`-o`); las
 *   demás lo dan por stdout.
 * - `verified`: la versión de la CLI con cuya ayuda se contrastaron los
 *   argumentos, como `HOST_EVENTS`; `null` si no se pudo contrastar. Otra versión
 *   puede diferir.
 * - `capabilities` (W1, 21.3.0): lo que sabe hacer, del vocabulario cerrado de
 *   `EXTERNAL_CAPABILITIES`. Vale también cuando es el proveedor de la sesión:
 *   sus subagentes lo tienen. `strengths` es su lectura para el orchestrator.
 */
const agentEntry = ({ vendor, capabilities, ...entry }) => Object.freeze({ ...entry, vendor, capabilities: Object.freeze(capabilities),
  strengths: `modelos de ${vendor}: ${capabilities.map((capability) => EXTERNAL_CAPABILITIES[capability].label).join("; ")}` });

export const EXTERNAL_AGENTS = Object.freeze({
  claude: agentEntry({ name: "Claude", vendor: "Anthropic", command: "claude", version: Object.freeze(["--version"]), verified: "2.1.319",
    capabilities: ["long-reasoning", "code-review"],
    access: Object.freeze({
      read: Object.freeze({ args: (paths) => ["-p", "--output-format", "text", "--permission-mode", "dontAsk"], confinement: "enforced" }),
      write: Object.freeze({ args: (paths) => ["-p", "--output-format", "text", "--permission-mode", "acceptEdits", "--add-dir", paths.root], confinement: "instructed" }),
    }), lastMessage: "stdout" }),
  codex: agentEntry({ name: "Codex", vendor: "OpenAI", command: "codex", version: Object.freeze(["--version"]), verified: "0.159.0",
    capabilities: ["image-generation", "code-review"],
    access: Object.freeze({
      read: Object.freeze({ args: (paths) => ["exec", "--skip-git-repo-check", "--color", "never", "--sandbox", "read-only", "-o", paths.lastMessage, "-"], confinement: "enforced" }),
      write: Object.freeze({ args: (paths) => ["exec", "--skip-git-repo-check", "--color", "never", "--sandbox", "workspace-write", "-o", paths.lastMessage, "-"], confinement: "enforced" }),
    }), lastMessage: "file",
    // Contrastada en 0.159.0 (Windows) y en 0.164.0-alpha.11.1 (Linux, donde bubblewrap no arranca y sale 1).
    confinementCheck: Object.freeze({ args: Object.freeze(["sandbox", "--", "node", "--version"]), verified: "0.159.0" }) }),
  gemini: agentEntry({ name: "Gemini", vendor: "Google", command: "gemini", version: Object.freeze(["--version"]), verified: null,
    capabilities: ["long-context"],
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
  const unsafe = [command, ...args].find((value) => !SAFE_ARGUMENT.test(value));
  if (unsafe !== undefined) throw new Error(`EXTERNAL-ARGUMENT-UNSAFE: ${JSON.stringify(unsafe)} no puede ir en una línea de comandos`);
  return new Promise((resolve) => {
    let child;
    try {
      // Con shell, Node concatena los argumentos sin escaparlos (DEP0190): la línea la arma Nilo con los que ya comprobó.
      child = windows ? spawn([command, ...args].join(" "), { cwd, env, shell: true, windowsHide: true })
        : spawn(command, args, { cwd, env, shell: false, windowsHide: true, detached: true });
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
 * ¿Está instalada la CLI de un proveedor, y aísla lo que declara? Se observa
 * arrancándola con sus argumentos de versión, no se supone por el proveedor de
 * la sesión. Con shell, un comando que no existe no falla al arrancar: lo dice
 * su código de salida. Instalada, su `confinement` es el observado.
 */
export async function detectExternalAgent(provider, { env = process.env, timeoutMs = 20_000 } = {}) {
  const agent = externalAgent(provider);
  const result = await runCli(agent.command, agent.version, { env, timeoutMs });
  const version = firstLine(result.stdout) || firstLine(result.stderr);
  if (result.code === 0 && version) {
    const check = await observeConfinement(agent, { env, timeoutMs });
    return { provider, installed: true, version, confinement: observedConfinement(agent, check), ...(check ? { confinement_check: check } : {}) };
  }
  const reason = result.timedOut ? `${agent.command} ${agent.version.join(" ")} no respondió en ${timeoutMs / 1000} s`
    : result.error ? `${agent.command} no arrancó: ${result.error}`
      : `${agent.command} ${agent.version.join(" ")} salió con código ${result.code}${version ? `: ${version}` : ""}`;
  return { provider, installed: false, version: null, reason, confinement: observedConfinement(agent, null) };
}

/**
 * Arranca el sandbox de la CLI con un comando inocuo (#97): `enforced` si sale
 * 0, `unavailable` si sale con otro código (con su salida, que dice por qué), y
 * `unverified` si no se pudo comprobar. null si la CLI no confina con sandbox.
 */
async function observeConfinement(agent, { env, timeoutMs }) {
  if (!agent.confinementCheck) return null;
  const { args } = agent.confinementCheck;
  const command = [agent.command, ...args].join(" ");
  const result = await runCli(agent.command, args, { env, timeoutMs });
  if (result.code === 0) return { status: "enforced", command };
  const output = tail(`${result.stdout}\n${result.stderr}`, 15);
  if (result.timedOut || result.error) {
    return { status: "unverified", command, reason: result.timedOut ? `no respondió en ${timeoutMs / 1000} s` : `no arrancó: ${result.error}`, output };
  }
  return { status: "unavailable", command, reason: `salió con código ${result.code}`, output };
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
export async function listExternalAgents({ project = ".", sessionId, initiative, env = process.env } = {}) {
  const root = await resolveProject(project);
  const session = sessionId === undefined ? null : await orchestratorSession(root, sessionId);
  const gate = initiative === undefined ? null : await readHumanGate(root, initiative);
  const detected = await Promise.all(EXTERNAL_PROVIDERS.map((provider) => detectExternalAgent(provider, { env })));
  const agents = detected.map((observed) => {
    const agent = EXTERNAL_AGENTS[observed.provider];
    const own = session?.provider === observed.provider;
    return { ...observed, name: agent.name, strengths: agent.strengths, verified_with: agent.verified,
      ...(session ? { own_provider: own } : {}),
      ...(gate ? { consent: consentState(gate, observed.provider) } : {}) };
  });
  return { agents, ...(session ? { session_provider: session.provider } : {}), ...(gate ? { initiative_id: initiative } : {}),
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
export async function planExternalNeed({ project = ".", unit, sessionId, env = process.env } = {}) {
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
    const observed = await detectExternalAgent(provider, { env });
    if (!observed.installed) { unavailable.push({ provider, reason: observed.reason }); continue; }
    const { verdict, added } = await ensureExternalConsent(root, initiative, { provider, name: EXTERNAL_AGENTS[provider].name });
    return { capability: need.capability, provider, access: capabilityAccess(need.capability), consent: verdictState(verdict),
      ...(added ? { asked: added.id, why: `Nilo añadió ${added.id} al Human-Gate de ${initiative}: pregúntala en el lote (nilo human-gate:list)` } : {}) };
  }
  return { capability: need.capability, provider: null, unavailable,
    why: `ningún proveedor instalado tiene ${need.capability} (${candidates.map((provider) => EXTERNAL_AGENTS[provider].name).join(", ") || "ninguno lo declara"}): `
      + (need.required ? "la unit esperará sin el insumo hasta que haya uno o la replanifiques" : "la unit seguirá sin el insumo") };
}

/** Un veredicto de autorización como lo lee el orchestrator: estado y la pregunta que lo dice. */
function verdictState(verdict) {
  const question = verdict.question ?? verdict.pending[0] ?? null;
  return { state: verdict.state === "missing" ? "not_asked" : verdict.state, ...(question ? { question_id: question.id } : {}) };
}

/** El permiso de un proveedor en un gate: sin pedir, pendiente, concedido o denegado. */
const consentState = (gate, provider) => verdictState(externalConsentVerdict(gate, provider));

export { EXTERNAL_ENV };
const MAX_TIMEOUT_MINUTES = 240;
const DEFAULT_TIMEOUT_MINUTES = 30;
/** Lo que el run devuelve del último mensaje; entero queda en su directorio. */
const RETURNED_MESSAGE_CHARS = 20_000;

/** La instrucción que recibe el agente externo por stdin: quién es, qué no hace, dónde deja lo suyo y la tarea. */
export function externalPrompt({ provider, initiative, root, access, output, task }) {
  const scope = access === "write"
    ? `Lo que produzcas (ficheros, imágenes, borradores) va sólo en tu directorio de trabajo, ${output}. No cambies nada fuera de él: el proyecto está en ${root} para que lo leas.`
    : `Sólo lees: no cambies ningún archivo. El proyecto está en ${root}.`;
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

async function listFiles(directory, base = directory) {
  if (!(await exists(directory))) return [];
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await listFiles(path, base));
    else files.push(relative(base, path).split(sep).join("/"));
  }
  return files.sort();
}

const relativeToRoot = (root, path) => relative(root, path).split(sep).join("/");

function confinementUnavailable(agent, check) {
  const seen = check ? `\`${check.command}\` ${check.reason}${check.output ? `:\n${check.output}\n` : ""}` : "no se pudo comprobar";
  return new Error(`EXTERNAL-CONFINEMENT-UNAVAILABLE: ${agent.name} aísla su trabajo con su propio sandbox, y en esta máquina ese sandbox no arranca `
    + `(${seen}). Nilo no lo lanza sin aislamiento: no se creó ningún run ni se pidió permiso. Arreglar el sandbox es cosa de quien administra la `
    + "máquina; mientras tanto, encarga la tarea a otro proveedor o hazla con tus subagentes.");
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
  return { id: item.id, goal: item.goal, initiative, need };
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
export async function runExternalAgent({ project = ".", sessionId, initiative: named, id, provider, task, taskFile, write = false, timeoutMin, env = process.env } = {}) {
  const root = await resolveProject(project);
  const session = await orchestratorSession(root, sessionId);
  const agent = externalAgent(provider);
  if (session.provider === provider) {
    throw new Error(`EXTERNAL-OWN-PROVIDER: la sesión ${sessionId} es de ${agent.name}; sus agentes son tus subagentes: delégalos con nilo delegation:add`);
  }
  const unit = id === undefined ? null : await runUnit(root, { id, named, provider });
  const initiative = unit?.initiative ?? named;
  if (typeof initiative !== "string") throw new Error("EXTERNAL-INITIATIVE-REQUIRED: --initiative es la initiative cuyo trabajo pide la tarea (o --id, la unit que lo necesita); el permiso vale sólo en ella");
  const scope = await sessionInitiative(root, session);
  if (scope && scope !== initiative) {
    throw new Error(`EXTERNAL-OUTSIDE-SESSION: la sesión ${sessionId} trabaja ${scope}, no ${initiative}; encarga la tarea desde una sesión que no esté ligada a otra initiative`);
  }
  // Ligado a una unit con su necesidad, la tarea por defecto es su propósito, y el acceso, el de la capacidad.
  const text = unit?.need && task === undefined && taskFile === undefined ? unitTask(unit) : await readTask(root, { task, taskFile });
  const limit = timeoutMinutes(timeoutMin);
  const access = write || (unit?.need && capabilityAccess(unit.need.capability) === "write") ? "write" : "read";
  // Primero lo observado: no se pide al propietario permiso para una CLI que no hay.
  const observed = await detectExternalAgent(provider, { env });
  if (!observed.installed) throw new Error(`EXTERNAL-AGENT-UNAVAILABLE: ${agent.name} no está disponible en esta máquina (${observed.reason}); no se creó ningún run`);
  // Un límite que la CLI debía garantizar y no se pudo observar no se cambia por correr sin él (#97).
  if (agent.access[access].confinement === "enforced" && observed.confinement[access] !== "enforced") throw confinementUnavailable(agent, observed.confinement_check);
  const consent = await requireExternalConsent(root, initiative, { provider, name: agent.name });

  const runId = newExternalRunId();
  const runDirectory = externalRunDirectory(root, runId);
  const invocation = externalInvocation(provider, access, { root, runDirectory });
  await mkdir(invocation.output, { recursive: true });
  const recordPath = externalRunPath(root, runId);
  const record = {
    schema_version: "1.0.0", run_id: runId, session_id: session.session_id, session_provider: session.provider,
    initiative_id: initiative, ...(unit ? { work_item_id: unit.id, ...(unit.need ? { capability: unit.need.capability } : {}) } : {}), provider, cli_version: observed.version, verified_with: agent.verified,
    access, confinement: invocation.confinement, consent: { question_id: consent.question_id, answered_at: consent.answered_at },
    command: [invocation.command, ...invocation.args], cwd: relativeToRoot(root, invocation.cwd) || ".", timeout_minutes: limit,
    task: text, status: "RUNNING", started_at: new Date().toISOString(),
  };
  await writeExternalRun(root, record);

  const result = await runCli(invocation.command, invocation.args, { cwd: invocation.cwd, env: { ...env, [EXTERNAL_ENV]: runId },
    input: externalPrompt({ provider, initiative, root, access, output: invocation.output, task: text }), timeoutMs: limit * 60_000 });
  await writeFile(join(runDirectory, "stdout.log"), result.stdout, "utf8");
  await writeFile(join(runDirectory, "stderr.log"), result.stderr, "utf8");
  const fromFile = invocation.lastMessage ? await readFile(invocation.lastMessage, "utf8").catch(() => null) : null;
  const lastMessage = (fromFile ?? result.stdout).trim();
  const produced = (await listFiles(invocation.output)).map((path) => relativeToRoot(root, join(invocation.output, path)));
  // El código de salida dice que la CLI terminó; un --write que no dejó nada no entregó (#97).
  const status = result.timedOut ? "TIMED_OUT" : result.code !== 0 ? "FAILED" : access === "write" && !produced.length ? "EMPTY" : "COMPLETED";
  const finished = { ...record, status, exit_code: result.code, error: result.error ?? null, finished_at: new Date().toISOString(),
    last_message_file: invocation.lastMessage ? relativeToRoot(root, invocation.lastMessage) : null, produced };
  await writeExternalRun(root, finished);

  const out = `${relativeToRoot(root, invocation.output)}/`;
  const why = status === "TIMED_OUT" ? `no terminó en ${limit} min y Nilo lo detuvo`
    : status === "FAILED" ? (result.error ? `no arrancó: ${result.error}` : `salió con código ${result.code}`)
      : status === "EMPTY" ? `terminó con código 0 sin dejar nada en ${out}: un run --write que no produce no entregó` : null;
  const completed = status === "COMPLETED";
  return {
    run_id: runId, status, provider, initiative_id: initiative, ...(unit ? { work_item_id: unit.id } : {}), consent_question: consent.question_id, access, confinement: invocation.confinement,
    exit_code: result.code, ...(why ? { why, stderr_tail: tail(result.stderr, 15) } : {}),
    last_message: lastMessage.length > RETURNED_MESSAGE_CHARS ? `${lastMessage.slice(0, RETURNED_MESSAGE_CHARS)}\n[… recortado: entero en ${relativeToRoot(root, join(runDirectory, invocation.lastMessage ? "last-message.md" : "stdout.log"))}]` : lastMessage,
    produced, run: relativeToRoot(root, recordPath),
    review: completed
      ? `${agent.name} terminó con código 0: eso dice que la CLI acabó, no que la tarea saliera. Lee last_message, que es su informe, antes de usar nada; si dice que no pudo, el run no sirve aunque esté COMPLETED.`
      : `El run no entregó. Lee why, stderr_tail y last_message, que suele decir qué se lo impidió, antes de volver a encargarlo.`,
    ...(completed ? { integrate: access === "write"
      ? `Lo que produjo está en ${out}. Revísalo; llevarlo al proyecto es trabajo de una unit (claim, reserva y auditoría), no lo copies desde la sesión.`
      : "Es una respuesta de lectura: úsala como insumo; lo que cambie el proyecto lo hace una unit." } : {}),
    ...(invocation.confinement === "instructed" ? { note: `${agent.name} no confina la escritura por sí mismo: se le instruyó; revisa que no cambió nada fuera de lo pedido.` } : {}),
  };
}
