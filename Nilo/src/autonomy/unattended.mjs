import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gitResult } from "#core/git";
import { resolveProject } from "#core/paths";
import { scmProviderName } from "#core/scm";
import { EXTERNAL_AGENTS, detachNilo, profileLaunch, runCli, runnerOf, superviseProcess } from "#agents/external-agents";
import { projectRoleProfile } from "#agents/model-profile";
import { HEARTBEAT_MS } from "#agents/external-runs";
import { classifyEnding, parseStructured } from "#agents/external-failures";
import { recordProviderEnding } from "#agents/external-providers";
import { ownerPresence, releaseLease } from "#agents/relay-state";
import { REMOTE_SHELL_DENY, UNATTENDED_ENV, accountEnvironmentPath, parseAccount, projectInspection, readEnvironmentFile } from "#autonomy/machine";
import { INSPECT_MOTIVE } from "#autonomy/inspection-schedule";
import { MAINTENANCE_INITIATIVE } from "#knowledge/inspection-runs";
import { autonomyWindow, windowRemainingMs } from "#autonomy/window";
import { newUnattendedId, readUnattended, relativeToRoot, sessionPath, unattendedSessionDirectory, writeUnattended } from "#autonomy/unattended-store";
import { outputUsage } from "#runtime/usage-formats";
import { recordUsage } from "#runtime/usage-ledger";
export { isAlive, listUnattended, liveUnattended, readUnattended, unattendedDirectory, unattendedSessionDirectory } from "#autonomy/unattended-store";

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

/**
 * El encargo de la sesión de inspección (I3, 21.7.0): la lanza `wake` cuando
 * no hay trabajo de initiatives, la inspección del proyecto está encendida y
 * venció. Sus límites son los mismos: los ponen Nilo y el proveedor, no esto.
 */
export const INSPECT_PROMPT = [
  "Eres el orchestrator de Nilo en una sesión desatendida: la abrió `nilo wake` para la inspección diaria del proyecto, porque no hay trabajo de initiatives y el propietario no está.",
  "1. Corre `nilo inspect`: las comprobaciones del proyecto, sin modelo.",
  "2. Corre `nilo inspect:explore` con tu sesión y sigue `nilo next` hasta terminar sus exploradores y su triage. Si no lanza nada, corre `nilo inspect:triage` con tu sesión.",
  "3. Sigue `nilo next` con el trabajo de mantenimiento que haya quedado, en tu rama, hasta que no haya nada ejecutable sin el propietario. Lo de riesgo alto ya se lo pregunta Nilo: no lo decidas tú.",
  "No publiques nada: ni push, ni despliegues, ni servicios, ni datos de producción. Cuando next no tenga nada ejecutable, termina: nadie va a contestar.",
].join("\n");

/**
 * Las reglas del proveedor con que se lanza (L1): lo que publica o toca lo que
 * vive fuera del repo se niega ahí, no en la prompt. En Claude, reglas de
 * denegación de sus permisos (`--settings`); en Codex, su sandbox de escritura
 * sin red (`sandbox_workspace_write.network_access=false`), que deja fuera el
 * push, los despliegues y las migraciones contra una base remota.
 */
export const UNATTENDED_DENY = Object.freeze([
  // Publicar
  "Bash(git push:*)", "Bash(nilo deploy:*)",
  // Lo que es del propietario: su periodo, su timer y sus prioridades
  "Bash(nilo autonomy:*)", "Bash(nilo initiative:priority:*)",
  // Servicios
  "Bash(systemctl:*)", "Bash(service:*)", "Bash(docker:*)", "Bash(docker-compose:*)", "Bash(kubectl:*)", "Bash(pm2:*)",
  // Migraciones y datos
  "Bash(prisma migrate:*)", "Bash(npx prisma migrate:*)", "Bash(supabase db push:*)", "Bash(npx supabase db push:*)",
  "Bash(knex migrate:*)", "Bash(npx knex migrate:*)", "Bash(alembic upgrade:*)", "Bash(rails db:migrate:*)", "Bash(python manage.py migrate:*)",
  // Otra máquina (X1, 22.0.0): ningún Nilo trabaja sobre otra por ssh
  ...REMOTE_SHELL_DENY,
]);

/** La línea del host sin interfaz por proveedor: la de la CLI de su catálogo, con la cuenta que trae el entorno. */
const HEADLESS = Object.freeze({
  claude: ({ hostSession, budget, settings, model }) => ["-p", "--output-format", "json", "--permission-mode", "acceptEdits", "--session-id", hostSession,
    "--settings", settings, ...model, ...(budget ? ["--max-budget-usd", String(budget)] : [])],
  codex: ({ model }) => ["exec", "--skip-git-repo-check", "--color", "never", "--json", "--sandbox", "workspace-write", "-c", "sandbox_workspace_write.network_access=false", ...model, "-"],
});

/** La rama de lo desatendido: `nilo/auto/<initiative>`, o `nilo/auto/general` si el paso no es de una initiative. */
export const unattendedBranch = (initiative) => `nilo/auto/${/^[A-Za-z0-9._-]+$/.test(String(initiative ?? "")) ? initiative : "general"}`;

/**
 * Lleva el repo a la rama de lo desatendido antes de abrir la sesión (L1): lo
 * que haga queda ahí, reversible, y la rama principal espera al propietario. Sin
 * git (`scm none`) no hay ramas: lo reversible son las instantáneas de Nilo.
 */
function switchToUnattendedBranch(root, initiative) {
  if (scmProviderName(root) !== "git") return null;
  const name = unattendedBranch(initiative);
  const from = gitResult(root, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (from.exit_code !== 0) throw new Error(`UNATTENDED-BRANCH: no se pudo leer la rama actual (${String(from.stderr).trim()})`);
  const current = String(from.stdout).trim();
  if (current !== name) {
    const exists = gitResult(root, ["rev-parse", "--verify", "--quiet", `refs/heads/${name}`]).exit_code === 0;
    const switched = gitResult(root, exists ? ["switch", name] : ["switch", "-c", name]);
    if (switched.exit_code !== 0) throw new Error(`UNATTENDED-BRANCH: no se pudo pasar a ${name} (${String(switched.stderr).trim()}); no se abrió la sesión`);
  }
  return { name, from: current };
}

/** El entorno de una cuenta: lo que el propietario dejó en su fichero. `default` no lo necesita. */
export async function accountEnvironment(account, env = process.env) {
  const { name } = parseAccount(account);
  return name === "default" ? {} : readEnvironmentFile(accountEnvironmentPath(account, env));
}

/**
 * Abre la sesión desatendida de un proyecto: escribe su registro y deja su
 * supervisor corriendo, desacoplado. Es el `launch` de `wake`.
 */
export async function launchUnattended({ root, account, step = null, motive = "work", wakeId = null, env = process.env, machine, now = new Date(), detach = detachNilo }) {
  const { provider } = parseAccount(account);
  const agent = EXTERNAL_AGENTS[provider];
  const remaining = await windowRemainingMs({ env, now });
  const limitMs = Math.min(machine.max_session_minutes * 60_000, remaining);
  if (limitMs <= 0) throw new Error("UNATTENDED-WINDOW-CLOSED: el periodo de activación no está activo: no se abre ninguna sesión");
  const sessionId = newUnattendedId();
  const directory = unattendedSessionDirectory(root, sessionId);
  await mkdir(directory, { recursive: true });
  const hostSession = provider === "claude" ? randomUUID() : null;
  const settings = join(directory, "settings.json");
  // Es el orchestrator: corre con el modelo y el esfuerzo del perfil del proyecto (P2, 22.5.0).
  const role = await projectRoleProfile(root, provider, "orchestrator");
  const launchModel = profileLaunch(provider, { model: role.model, effort: role.thinking });
  await writeFile(settings, `${JSON.stringify({ permissions: { deny: UNATTENDED_DENY }, ...launchModel.settings }, null, 2)}\n`, "utf8");
  // Lo que arregla la inspección es mantenimiento: su rama es la de esa initiative.
  const branch = switchToUnattendedBranch(root, motive === INSPECT_MOTIVE ? MAINTENANCE_INITIATIVE : step?.initiative ?? null);
  // Con API key hay gasto en dinero que acotar; con suscripción, el tope es el tiempo.
  const budget = provider === "claude" && machine.max_budget_usd && (await accountEnvironment(account, env)).ANTHROPIC_API_KEY ? machine.max_budget_usd : null;
  const at = now.toISOString();
  const record = { schema_version: "1.0.0", session_id: sessionId, wake_id: wakeId, project: root, account, provider, host_session: hostSession,
    command: [agent.command, ...HEADLESS[provider]({ hostSession, budget, settings: relativeToRoot(root, settings), model: launchModel.args })], timeout_ms: limitMs,
    profile: { name: role.profile, model: launchModel.model, effort: launchModel.effort, applied: launchModel.applied },
    ...(budget ? { max_budget_usd: budget } : {}), branch,
    step, motive, prompt: motive === INSPECT_MOTIVE ? INSPECT_PROMPT : WAKE_PROMPT, status: "RUNNING", started_at: at, heartbeat_at: at, runner: null };
  await writeUnattended(root, record);
  try {
    await detach(["unattended:supervise", "--run", sessionId, "--project", root], join(directory, "supervisor.log"), env, { unit: `nilo-unattended-${sessionId}` });
  } catch (error) {
    await writeUnattended(root, { ...record, status: "FAILED", error: `no arrancó su supervisor: ${error.message}`, finished_at: new Date().toISOString() });
    throw new Error(`UNATTENDED-SUPERVISOR-FAILED: la sesión ${sessionId} no arrancó su supervisor (${error.message})`);
  }
  return { session_id: sessionId, provider, account, motive, timeout_minutes: Math.round(limitMs / 60_000), ...(branch ? { branch: branch.name } : {}),
    record: relativeToRoot(root, sessionPath(root, sessionId)) };
}

/**
 * En cada latido: ¿debe seguir? Si el periodo se cerró (o terminó), el
 * propietario entró o, en la de inspección, apagó la inspección del proyecto
 * (I3, 21.7.0), no: la causa termina la sesión. Una sesión de trabajo de
 * initiatives no depende de la inspección.
 */
async function interruption(root, session, env, now) {
  const window = await autonomyWindow({ env, now });
  if (!window.active) return { by: "window", why: window.why };
  if (session.motive === INSPECT_MOTIVE && !(await projectInspection(root, env)).enabled) {
    return { by: "inspect-off", why: "el propietario apagó la inspección de este proyecto" };
  }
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
  const record = await writeUnattended(root, { ...session, runner: runnerOf(env), heartbeat_at: now().toISOString() });
  const supervisor = superviseProcess(record, { persist: (snapshot) => writeUnattended(root, snapshot), beatMs, onBeat: () => interruption(root, record, env, now()) });
  const [command, ...args] = session.command;
  const childEnv = { ...env, ...await accountEnvironment(session.account, env), [UNATTENDED_ENV]: sessionId };
  const result = await runCli(command, args, { cwd: root, env: childEnv, input: session.prompt, timeoutMs: session.timeout_ms, onSpawn: (child) => supervisor.attach(child) });
  return closeUnattended(root, await supervisor.stop(), result);
}

/**
 * Cierra la sesión: sus logs y por qué terminó (K1), en su registro. El
 * despertar que la lanzó lee de ahí su final (U5, 22.4.1). Una interrumpida por
 * el supervisor conserva su causa (`window`, `owner`, una señal).
 */
export async function closeUnattended(root, session, result) {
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
  // Lo que gastó va al registro de consumo (F2, 22.1.0) con la clave de la sesión del host: si su hook Stop también midió, cuenta una vez.
  const { duration_ms: reported, ...measured } = outputUsage(agent.output, agent.name, result.stdout ?? "");
  const elapsed = Date.parse(finished.finished_at) - Date.parse(session.started_at);
  await recordUsage(root, { source: "session", provider: session.provider, account: parseAccount(session.account).name, role: "orchestrator",
    profile: session.profile?.name ?? null, effort: session.profile?.effort ?? null, executor: `${session.provider}:unattended`,
    session_id: structured?.session_id ?? session.host_session ?? session.session_id, unattended_session: session.session_id, motive: session.motive ?? null,
    initiative: session.step?.initiative ?? null, ...measured, duration_ms: reported ?? (Number.isFinite(elapsed) ? elapsed : null), ending: finished.status,
    started_at: session.started_at ?? null });
  await releaseLease(root, { unattended: session.session_id });
  return finished;
}
