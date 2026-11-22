import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join, relative, sep } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { EXTERNAL_AGENTS, detachNilo, runCli, superviseProcess } from "#agents/external-agents";
import { HEARTBEAT_MS, STALE_AFTER_MS } from "#agents/external-runs";
import { classifyEnding, parseStructured } from "#agents/external-failures";
import { recordProviderEnding } from "#agents/external-providers";
import { ownerPresence, releaseUnattendedLease } from "#agents/relay-state";
import { UNATTENDED_ENV, accountEnvironmentPath, parseAccount, readEnvironmentFile } from "#autonomy/machine";
import { autonomyWindow, windowRemainingMs } from "#autonomy/window";
import { updateWakeProject } from "#autonomy/wake-records";

/**
 * La sesión desatendida (W2, 21.6.0): la que abre `wake` cuando hay trabajo y
 * nadie delante. Es una sesión de orchestrator normal, con sus hooks y su Stop
 * que la hace seguir (A2, 6.0.0), pero sin interfaz (`claude -p`, `codex exec`),
 * con la cuenta del proyecto y una prompt fija: seguir `next` hasta que no haya
 * nada ejecutable.
 *
 * Se lanza y se supervisa como un run de 21.5.0: un supervisor desacoplado de
 * quien la lanzó (`detachNilo`) la arranca, late (`superviseProcess`) y la
 * cierra con la taxonomía de finales de K1. Su tope de tiempo es el menor entre
 * el de la máquina y el final del periodo de activación (M2), y en cada latido
 * el supervisor relee el periodo y la presencia del propietario: si se cerró o
 * él entró, la termina. Cada despertar es una sesión que termina sola; no se
 * encadenan (lo que se aprendió del relevo retirado en 15.0.0).
 *
 * Su registro vive en el proyecto (`.Nilo/runtime/unattended/<id>/`): lo que
 * hizo es parte de su historia, y lo leen el parte y quien pregunta si hay una
 * sesión desatendida viva en él.
 */

const SESSION_ID = /^una-[a-z0-9]+-[a-f0-9]+$/;
export const newUnattendedId = () => `una-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;

export const unattendedDirectory = (root) => join(harnessPaths(root).runtime, "unattended");

export function unattendedSessionDirectory(root, sessionId) {
  if (!SESSION_ID.test(String(sessionId))) throw new Error(`UNATTENDED-SESSION-UNKNOWN: ${JSON.stringify(sessionId)} no es una sesión desatendida (una-…)`);
  return join(unattendedDirectory(root), sessionId);
}

const sessionPath = (root, sessionId) => join(unattendedSessionDirectory(root, sessionId), "session.json");
const relativeToRoot = (root, path) => relative(root, path).split(sep).join("/");

export async function readUnattended(root, sessionId) {
  const path = sessionPath(root, sessionId);
  if (!(await exists(path))) throw new Error(`UNATTENDED-SESSION-UNKNOWN: no hay sesión desatendida ${sessionId} en .Nilo/runtime/unattended`);
  return readJson(path);
}

const writeUnattended = (root, record) => writeJsonAtomic(sessionPath(root, record.session_id), record).then(() => record);

/** Las sesiones desatendidas del proyecto, de la más antigua a la más reciente. */
export async function listUnattended(root) {
  const directory = unattendedDirectory(root);
  if (!(await exists(directory))) return [];
  const sessions = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || !SESSION_ID.test(entry.name)) continue;
    const record = await readJson(join(directory, entry.name, "session.json")).catch(() => null);
    if (record) sessions.push(record);
  }
  return sessions.sort((left, right) => String(left.started_at).localeCompare(String(right.started_at)));
}

/** ¿Sigue viva? `RUNNING` con un latido reciente: uno sin latido perdió a su supervisor, como un run externo (K2). */
export const isAlive = (session, now = Date.now()) => session.status === "RUNNING"
  && now - Date.parse(session.heartbeat_at ?? session.started_at) < STALE_AFTER_MS;

/** La sesión desatendida viva del proyecto, o null. */
export async function liveUnattended(root, { now = Date.now() } = {}) {
  return (await listUnattended(root)).find((session) => isAlive(session, now)) ?? null;
}

/**
 * Lo que se le dice a la sesión al abrirla. No es donde viven sus límites
 * (esos los ponen los comandos de Nilo y las reglas del proveedor, L1): es el
 * encargo.
 */
export const WAKE_PROMPT = [
  "Eres el orchestrator de Nilo en una sesión desatendida: la abrió `nilo wake` porque hay trabajo ejecutable y el propietario no está.",
  "Sigue `nilo next` paso a paso hasta que no haya nada ejecutable sin el propietario. Lo que sea suyo va al Human-Gate de la initiative y se queda esperando: no lo decidas tú.",
  "No publiques nada: ni push, ni despliegues, ni servicios, ni datos de producción. Eso espera a que él entre; Nilo y el proveedor lo niegan igualmente.",
  "Cuando next no tenga nada ejecutable, termina: no esperes ni preguntes, nadie va a contestar.",
].join("\n");

/** La línea del host sin interfaz por proveedor: la de la CLI de su catálogo, con la cuenta que trae el entorno. */
const HEADLESS = Object.freeze({
  claude: ({ hostSession, budget }) => ["-p", "--output-format", "json", "--permission-mode", "acceptEdits", "--session-id", hostSession,
    ...(budget ? ["--max-budget-usd", String(budget)] : [])],
  codex: () => ["exec", "--skip-git-repo-check", "--color", "never", "--json", "--sandbox", "workspace-write", "-"],
});

/** El entorno de una cuenta: lo que el propietario dejó en su fichero. `default` no lo necesita. */
export async function accountEnvironment(account, env = process.env) {
  const { name } = parseAccount(account);
  return name === "default" ? {} : readEnvironmentFile(accountEnvironmentPath(account, env));
}

/**
 * Abre la sesión desatendida de un proyecto: escribe su registro y deja su
 * supervisor corriendo, desacoplado. Es el `launch` de `wake`.
 */
export async function launchUnattended({ root, account, step = null, wakeId = null, env = process.env, machine, now = new Date(), detach = detachNilo }) {
  const { provider } = parseAccount(account);
  const agent = EXTERNAL_AGENTS[provider];
  const remaining = await windowRemainingMs({ env, now });
  const limitMs = Math.min(machine.max_session_minutes * 60_000, remaining);
  if (limitMs <= 0) throw new Error("UNATTENDED-WINDOW-CLOSED: el periodo de activación no está activo: no se abre ninguna sesión");
  const sessionId = newUnattendedId();
  const directory = unattendedSessionDirectory(root, sessionId);
  await mkdir(directory, { recursive: true });
  const hostSession = provider === "claude" ? randomUUID() : null;
  // Con API key hay gasto en dinero que acotar; con suscripción, el tope es el tiempo.
  const budget = provider === "claude" && machine.max_budget_usd && (await accountEnvironment(account, env)).ANTHROPIC_API_KEY ? machine.max_budget_usd : null;
  const at = now.toISOString();
  const record = { schema_version: "1.0.0", session_id: sessionId, wake_id: wakeId, project: root, account, provider, host_session: hostSession,
    command: [agent.command, ...HEADLESS[provider]({ hostSession, budget })], timeout_ms: limitMs, ...(budget ? { max_budget_usd: budget } : {}),
    step, prompt: WAKE_PROMPT, status: "RUNNING", started_at: at, heartbeat_at: at, runner: null };
  await writeUnattended(root, record);
  try {
    await detach(["unattended:supervise", "--run", sessionId, "--project", root], join(directory, "supervisor.log"), env);
  } catch (error) {
    await writeUnattended(root, { ...record, status: "FAILED", error: `no arrancó su supervisor: ${error.message}`, finished_at: new Date().toISOString() });
    throw new Error(`UNATTENDED-SUPERVISOR-FAILED: la sesión ${sessionId} no arrancó su supervisor (${error.message})`);
  }
  return { session_id: sessionId, provider, account, timeout_minutes: Math.round(limitMs / 60_000), record: relativeToRoot(root, sessionPath(root, sessionId)) };
}

/**
 * En cada latido: ¿debe seguir? Si el periodo se cerró (o terminó) o el
 * propietario entró, no: la causa termina la sesión.
 */
async function interruption(root, env, now) {
  const window = await autonomyWindow({ env, now });
  if (!window.active) return { by: "window", why: window.why };
  const presence = await ownerPresence(root, { now });
  if (presence.present) return { by: "owner", why: `el propietario escribió el ${presence.last_prompt_at}: la sesión desatendida le cede el mando` };
  return null;
}

/**
 * `nilo unattended:supervise --run ID` (interno): el dueño de la vida de una
 * sesión desatendida. Se nombra en `runner`, late, corre el host con la cuenta
 * y su tope, la termina si el periodo se cierra o entra el propietario, y la
 * cierra con su final.
 */
export async function superviseUnattended({ project = ".", sessionId, env = process.env, now = () => new Date(), beatMs = HEARTBEAT_MS } = {}) {
  const root = await resolveProject(project);
  const session = await readUnattended(root, sessionId);
  if (session.status !== "RUNNING" || session.runner) {
    throw new Error(`UNATTENDED-SESSION-SUPERVISED: la sesión ${sessionId} ${session.runner ? `ya tiene supervisor (pid ${session.runner.pid})` : `terminó ${session.status}`}`);
  }
  const record = await writeUnattended(root, { ...session, runner: { pid: process.pid, host: hostname() }, heartbeat_at: now().toISOString() });
  const supervisor = superviseProcess(record, { persist: (snapshot) => writeUnattended(root, snapshot), beatMs, onBeat: () => interruption(root, env, now()) });
  const [command, ...args] = session.command;
  const childEnv = { ...env, ...await accountEnvironment(session.account, env), [UNATTENDED_ENV]: sessionId };
  const result = await runCli(command, args, { cwd: root, env: childEnv, input: session.prompt, timeoutMs: session.timeout_ms, onSpawn: (child) => supervisor.attach(child) });
  return closeUnattended(root, await supervisor.stop(), result, { env });
}

/**
 * Cierra la sesión: sus logs, por qué terminó (K1) y su final en el registro
 * del despertar que la lanzó. Una interrumpida por el supervisor conserva su
 * causa (`window`, `owner`, una señal).
 */
export async function closeUnattended(root, session, result, { env = process.env } = {}) {
  const directory = unattendedSessionDirectory(root, session.session_id);
  await writeFile(join(directory, "stdout.log"), result.stdout ?? "", "utf8");
  await writeFile(join(directory, "stderr.log"), result.stderr ?? "", "utf8");
  const agent = EXTERNAL_AGENTS[session.provider];
  const structured = parseStructured(agent.output?.format ?? null, result.stdout ?? "");
  const ending = session.status === "INTERRUPTED" ? { status: "INTERRUPTED" }
    : classifyEnding({ access: "read", result, structured, patterns: agent.endings?.patterns });
  const finished = { ...session, status: ending.status, exit_code: result.code, error: result.error ?? null, finished_at: session.finished_at ?? new Date().toISOString(),
    ...(ending.message ? { ending_message: ending.message } : {}), ...(ending.resets_at !== undefined ? { resets_at: ending.resets_at } : {}),
    ...(structured?.last_message ? { last_message: structured.last_message.slice(0, 4_000) } : {}) };
  // Un cupo agotado o una sesión caída es un estado de la cuenta, no de la tarea (Q1): la pausa como a un run (K3) y nadie la relanza mientras dure.
  const paused = await recordProviderEnding(root, { run_id: session.session_id, provider: session.provider, account: parseAccount(session.account).name,
    status: finished.status, resets_at: finished.resets_at ?? null });
  if (paused) finished.account_paused = paused;
  await writeUnattended(root, finished);
  await releaseUnattendedLease(root, session.session_id);
  if (session.wake_id) {
    await updateWakeProject(env, session.wake_id, root, { session: { session_id: session.session_id, status: finished.status, finished_at: finished.finished_at,
      ...(finished.interrupted ? { interrupted: finished.interrupted.by } : {}), ...(paused ? { account_paused: { reason: paused.reason, until: paused.until } } : {}) } });
  }
  return finished;
}
