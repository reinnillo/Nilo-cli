import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gitResult } from "#core/git";
import { resolveProject } from "#core/paths";
import { scmProviderName } from "#core/scm";
import { HEARTBEAT_MS, superviseProcess } from "#core/processes";
import { detachNilo, runCli, runEnding, runnerOf } from "#agents/external-agents";
import { EXTERNAL_AGENTS, profileLaunch } from "#agents/external-catalog";
import { projectRoleProfile } from "#agents/model-profile";
import { shellRules } from "#agents/shell-tools";
import { t, toAgent } from "#core/texts";
import { redactSecrets } from "#execution/redact-secrets";
import { SECRET_READ_RULES, delicatePrefixes } from "#governance/delicate-actions";
import { parseStructured } from "#agents/external-failures";
import { recordProviderEnding } from "#agents/external-providers";
import { releaseLease, transferLeases, takeLease } from "#agents/relay-state";
import { REMOTE_SHELL_DENY, UNATTENDED_ENV, accountEnvironment, assertAttended, parseAccount, usableAccount } from "#autonomy/machine";
import { INSPECT_MOTIVE } from "#autonomy/inspection-schedule";
import { QUOTA_MOTIVE, unattendedAuthority } from "#autonomy/activation";
import { resumePrompt } from "#autonomy/resume";
import { scheduleResume } from "#autonomy/resume-store";
import { closeLostAgents } from "#core/lost-agents";
import { isAlive, listUnattended, liveUnattended, newUnattendedId, readUnattended, relativeToRoot, requestTakeover, requestedTakeover, sessionPath, unattendedSessionDirectory, writeUnattended } from "#autonomy/unattended-store";
import { outputUsage } from "#runtime/usage-formats";
import { readUsage, recordUsage } from "#runtime/usage-ledger";
import { agentPaths, completeDelegation, listDelegations, readDirectory } from "#agents/delegation-store";
import { releaseHolderClaims } from "#work/claims";
import { nextAction } from "#work/next";
import { SESSION_ENV } from "#work/planning-authority";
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
 * cierra con la taxonomía de finales de K1. Su tope de tiempo es el de la
 * máquina, y en cada latido relee lo que la autoriza y si el propietario pidió el
 * relevo: si se apagó o él lo pidió, la termina; que él escriba en su chat no la
 * detiene (AU4, 1.3.0). Cada despertar es una sesión que termina sola; no se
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
export const WAKE_PROMPT = toAgent(() => [
  t("Eres el orchestrator de Nilo en una sesión desatendida: la abrió `nilo wake` porque hay trabajo ejecutable y el propietario no está."),
  t("Sigue `nilo next` paso a paso hasta que no haya nada ejecutable sin el propietario. Lo que sea suyo va al Human-Gate de la initiative y se queda esperando: no lo decidas tú."),
  t("No publiques nada: ni push, ni despliegues, ni servicios, ni datos de producción. Eso espera a que él entre; Nilo y el proveedor lo niegan igualmente."),
  t("Cuando next no tenga nada ejecutable, termina: no esperes ni preguntes, nadie va a contestar."),
].join("\n"));

/**
 * El encargo de la sesión de inspección (I3, 21.7.0; AU2, 1.3.0): la lanza
 * `wake` con la inspección del proyecto encendida y vencida. Vigila y no
 * escribe código: sus permisos (`INSPECT_DENY`) le quitan editar y commitear, y
 * lo que encuentra espera la decisión del propietario.
 */
export const INSPECT_PROMPT = toAgent(() => [
  t("Eres el orchestrator de Nilo en una sesión desatendida de inspección: la abrió `nilo wake` para la vigilancia diaria del proyecto y el propietario no está."),
  t("Sólo vigilas: no edites ni crees ficheros del proyecto, no hagas commits y no trabajes initiatives. Lo que encuentres lo decide el propietario."),
  t("1. Corre `nilo inspect`: las comprobaciones del proyecto, sin modelo."),
  t("2. Corre `nilo inspect:explore` con tu sesión y sigue `nilo next` hasta terminar sus exploradores y su triage. Si no lanza nada, corre `nilo inspect:triage` con tu sesión: deja el resumen en .Nilo/exploration/INSPECCION.md."),
  t("Cuando el triage termine, termina tú: nadie va a contestar, y Nilo le plantea el resumen al propietario en su próxima conversación."),
].join("\n"));

/**
 * Las reglas del proveedor con que se lanza (L1): lo que publica o toca lo que
 * vive fuera del repo se niega ahí, no en la prompt. En Claude, reglas de
 * denegación de sus permisos (`--settings`); en Codex, su sandbox de escritura
 * sin red (`sandbox_workspace_write.network_access=false`), que deja fuera el
 * push, los despliegues y las migraciones contra una base remota.
 */
export const UNATTENDED_DENY = Object.freeze([...new Set([
  // Publicar
  ...shellRules("git push", "nilo deploy"),
  // Lo que es del propietario: su autonomía, su timer y sus prioridades
  ...shellRules("nilo autonomy", "nilo resume", "nilo initiative:priority"),
  // Servicios
  ...shellRules("systemctl", "service", "docker", "docker-compose", "kubectl", "pm2"),
  // Migraciones y datos
  ...shellRules("prisma migrate", "npx prisma migrate", "supabase db push", "npx supabase db push",
    "knex migrate", "npx knex migrate", "alembic upgrade", "rails db:migrate", "python manage.py migrate"),
  // Otra máquina (X1, 22.0.0): ningún Nilo trabaja sobre otra por ssh
  ...REMOTE_SHELL_DENY,
  // Todo lo que con el propietario delante se le pregunta (PX1, 1.8.0): aquí no hay a quién.
  ...shellRules(...delicatePrefixes()), ...SECRET_READ_RULES,
])]);

/**
 * Lo que además se niega a la sesión de inspección (AU2, 1.3.0): escribir
 * código y commitear. Lo que registra (hallazgos, pasadas, el resumen) lo
 * escriben los comandos de Nilo, no sus herramientas de edición. En Codex el
 * sandbox no distingue rutas dentro del proyecto: ahí lo sostienen su encargo y
 * la rama, que no cambia.
 */
export const INSPECT_DENY = Object.freeze(["Edit", "Write", "MultiEdit", "NotebookEdit",
  ...shellRules("git commit", "git add", "git switch", "git checkout", "git reset", "git stash", "git merge", "git rebase")]);

/** La línea del host sin interfaz por proveedor: la de la CLI de su catálogo, con la cuenta que trae el entorno. */
const HEADLESS = Object.freeze({
  claude: ({ hostSession, budget, settings, model, resume }) => ["-p", "--output-format", "json", "--permission-mode", "acceptEdits", resume ? "--resume" : "--session-id", hostSession,
    "--settings", settings, ...model, ...(budget ? ["--max-budget-usd", String(budget)] : [])],
  // Con `resume` sigue la misma conversación (MC7, 1.7.3). `exec resume` no admite --sandbox ni --color: van por -c.
  codex: ({ model, resume }) => resume ? ["exec", "resume", "--skip-git-repo-check", "--json", "-c", "sandbox_mode=workspace-write", "-c", "sandbox_workspace_write.network_access=false", ...model, resume, "-"]
    : ["exec", "--skip-git-repo-check", "--color", "never", "--json", "--sandbox", "workspace-write", "-c", "sandbox_workspace_write.network_access=false", ...model, "-"],
});

/** El id de una conversación va en la línea de comandos: sólo lo que es un id. */
const SAFE_SESSION = /^[A-Za-z0-9][A-Za-z0-9-]*$/;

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
  if (from.exit_code !== 0) throw new Error(t`UNATTENDED-BRANCH: no se pudo leer la rama actual (${String(from.stderr).trim()})`);
  const current = String(from.stdout).trim();
  if (current !== name) {
    const exists = gitResult(root, ["rev-parse", "--verify", "--quiet", `refs/heads/${name}`]).exit_code === 0;
    const switched = gitResult(root, exists ? ["switch", name] : ["switch", "-c", name]);
    if (switched.exit_code !== 0) throw new Error(t`UNATTENDED-BRANCH: no se pudo pasar a ${name} (${String(switched.stderr).trim()}); no se abrió la sesión`);
  }
  return { name, from: current };
}

/**
 * Abre la sesión desatendida de un proyecto: escribe su registro y deja su
 * supervisor corriendo, desacoplado. Es el `launch` de `wake` y, con `resume`, el
 * de `resume:run`: sigue la conversación que se cortó en vez de abrir otra.
 */
export async function launchUnattended({ root, account: wanted, step = null, motive = "work", wakeId = null, env = process.env, machine, now = new Date(), detach = detachNilo, resume = null }) {
  const { provider, name, key: account } = await usableAccount(wanted, env);
  const agent = EXTERNAL_AGENTS[provider];
  const authority = await unattendedAuthority(root, { env, session: { session_id: "launch", motive, step } });
  if (!authority.active) throw new Error(t`UNATTENDED-NOT-AUTHORIZED: ${authority.why}: no se abre ninguna sesión`);
  const inspecting = motive === INSPECT_MOTIVE;
  const limitMs = machine.max_session_minutes * 60_000;
  const sessionId = newUnattendedId();
  const directory = unattendedSessionDirectory(root, sessionId);
  await mkdir(directory, { recursive: true });
  if (resume && !SAFE_SESSION.test(resume.session_id)) throw new Error(t`UNATTENDED-RESUME-SESSION: ${JSON.stringify(resume.session_id)} no es una conversación que se pueda reanudar`);
  const hostSession = resume?.session_id ?? (provider === "claude" ? randomUUID() : null);
  const settings = join(directory, "settings.json");
  // Es el orchestrator: corre con el modelo y el esfuerzo del perfil del proyecto (P2, 22.5.0).
  const role = await projectRoleProfile(root, provider, "orchestrator");
  const launchModel = profileLaunch(provider, { model: role.model, effort: role.thinking });
  await writeFile(settings, `${JSON.stringify({ permissions: { deny: inspecting ? [...UNATTENDED_DENY, ...INSPECT_DENY] : UNATTENDED_DENY }, ...launchModel.settings }, null, 2)}\n`, "utf8");
  // La inspección no escribe código: no necesita rama propia y no cambia la del propietario.
  const branch = inspecting ? null : switchToUnattendedBranch(root, step?.initiative ?? null);
  // Con API key hay gasto en dinero que acotar; con suscripción, el tope es el tiempo.
  const budget = provider === "claude" && machine.max_budget_usd && (await accountEnvironment(provider, name, env)).env.ANTHROPIC_API_KEY ? machine.max_budget_usd : null;
  const at = now.toISOString();
  const record = { schema_version: "1.0.0", session_id: sessionId, wake_id: wakeId, project: root, account, provider, host_session: hostSession,
    command: [agent.command, ...HEADLESS[provider]({ hostSession, budget, settings: relativeToRoot(root, settings), model: launchModel.args, resume: resume?.session_id ?? null })], timeout_ms: limitMs,
    profile: { name: role.profile, model: launchModel.model, effort: launchModel.effort, applied: launchModel.applied },
    ...(budget ? { max_budget_usd: budget } : {}), branch,
    ...(resume ? { resumed: { session_id: resume.session_id, attempts: resume.attempts + 1 } } : {}),
    step, motive, prompt: inspecting ? INSPECT_PROMPT : resume ? resumePrompt(step.initiative) : WAKE_PROMPT, status: "RUNNING", started_at: at, heartbeat_at: at, runner: null };
  await writeUnattended(root, record);
  try {
    await detach(["unattended:supervise", "--run", sessionId, "--project", root], join(directory, "supervisor.log"), env, { unit: `nilo-unattended-${sessionId}` });
  } catch (error) {
    await writeUnattended(root, { ...record, status: "FAILED", error: t`no arrancó su supervisor: ${error.message}`, finished_at: new Date().toISOString() });
    throw new Error(t`UNATTENDED-SUPERVISOR-FAILED: la sesión ${sessionId} no arrancó su supervisor (${error.message})`);
  }
  return { session_id: sessionId, provider, account, motive, timeout_minutes: Math.round(limitMs / 60_000), ...(branch ? { branch: branch.name } : {}),
    record: relativeToRoot(root, sessionPath(root, sessionId)) };
}

/**
 * En cada latido: ¿debe seguir? Si se apagó la autonomía, el propietario tomó
 * el relevo o, en la de inspección, apagó la inspección del proyecto (I3,
 * 21.7.0), no: la causa termina la sesión. Una sesión de trabajo de
 * initiatives no depende de la inspección.
 */
async function interruption(root, session, env, now) {
  const authority = await unattendedAuthority(root, { env, session });
  if (!authority.active) return { by: authority.motive === INSPECT_MOTIVE ? "inspect-off" : authority.motive === QUOTA_MOTIVE ? "resume-off" : "autonomy", why: authority.why };
  // El relevo (AU4, 1.3.0): el propietario pidió seguir él con su trabajo. Escribir en su chat ya no la interrumpe.
  const takeover = await requestedTakeover(root, session.session_id);
  if (takeover) return { by: "takeover", why: t`el propietario tomó el relevo desde su sesión ${takeover.by}` };
  return null;
}

/**
 * `nilo unattended:supervise --run ID` (interno): el dueño de la vida de una
 * sesión desatendida. Se nombra en `runner`, late, corre el host con la cuenta
 * y su tope, la termina si se apaga la autonomía o el propietario toma el relevo, y la
 * cierra con su final.
 */
export async function superviseUnattended({ project = ".", sessionId, env = process.env, now = () => new Date(), beatMs = HEARTBEAT_MS, system = {} } = {}) {
  const root = await resolveProject(project);
  const session = await readUnattended(root, sessionId);
  if (session.status !== "RUNNING" || session.runner) {
    throw new Error(t`UNATTENDED-SESSION-SUPERVISED: la sesión ${sessionId} ${session.runner ? t`ya tiene supervisor (pid ${session.runner.pid})` : t`terminó ${session.status}`}`);
  }
  const record = await writeUnattended(root, { ...session, runner: runnerOf(env), heartbeat_at: now().toISOString() });
  const supervisor = superviseProcess(record, { root, persist: (snapshot) => writeUnattended(root, snapshot), beatMs, onBeat: () => interruption(root, record, env, now()) });
  const [command, ...args] = session.command;
  const { provider, name } = parseAccount(session.account);
  // Lo que lance es suyo: la sesión que la mandó no va en su entorno (RC3, 1.8.0).
  const { [SESSION_ENV]: _launcher, ...account } = (await accountEnvironment(provider, name, env)).env;
  const childEnv = { ...account, [UNATTENDED_ENV]: sessionId };
  const result = await runCli(command, args, { cwd: root, env: childEnv, input: session.prompt, timeoutMs: session.timeout_ms, onSpawn: (child) => supervisor.attach(child) });
  return closeUnattended(root, await supervisor.stop(), result, { env: childEnv, system });
}

/**
 * Cierra la sesión: sus logs y por qué terminó (K1), en su registro. El
 * despertar que la lanzó lee de ahí su final (U5, 22.4.1). Una interrumpida por
 * el supervisor conserva su causa (`autonomy`, `owner`, una señal).
 */
export async function closeUnattended(root, session, result, { env = process.env, system = {} } = {}) {
  const directory = unattendedSessionDirectory(root, session.session_id);
  await writeFile(join(directory, "stdout.log"), redactSecrets(result.stdout ?? ""), "utf8");
  await writeFile(join(directory, "stderr.log"), redactSecrets(result.stderr ?? ""), "utf8");
  const agent = EXTERNAL_AGENTS[session.provider];
  const structured = parseStructured(agent.output?.format ?? null, result.stdout ?? "");
  const ending = session.status === "INTERRUPTED" ? { status: "INTERRUPTED" }
    : await runEnding(agent, { access: "read", result, structured, env });
  const finished = { ...session, status: ending.status, exit_code: result.code, error: result.error ?? null, finished_at: session.finished_at ?? new Date().toISOString(),
    ...(ending.message ? { ending_message: ending.message } : {}), ...(ending.resets_at !== undefined ? { resets_at: ending.resets_at } : {}),
    ...(structured?.last_message ? { last_message: structured.last_message.slice(0, 4_000) } : {}) };
  // Un cupo agotado o una sesión caída es un estado de la cuenta, no de la tarea (Q1): la pausa como a un run (K3) y nadie la relanza mientras dure.
  const paused = await recordProviderEnding(root, { run_id: session.session_id, provider: session.provider, account: parseAccount(session.account).name,
    status: finished.status, resets_at: finished.resets_at ?? null });
  if (paused) finished.account_paused = paused;
  // La conversación reanudada que se vuelve a agotar deja otra cita (MC7, 1.7.3), con su cuenta de intentos.
  if (session.resumed && finished.status === "EXHAUSTED") {
    const { provider, name } = parseAccount(session.account);
    const appointment = await scheduleResume(root, { provider, account: name, session_id: session.resumed.session_id, resets_at: paused?.until ?? finished.resets_at ?? null,
      initiative: session.step.initiative, attempts: session.resumed.attempts }, { env, ...system });
    if (appointment) finished.resumes_at = appointment.due_at;
  }
  const orphans = await releaseUnattendedWork(root, session.session_id, finished.status);
  if (orphans.units.length || orphans.delegations.length) finished.released = orphans;
  await writeUnattended(root, finished);
  // Lo que gastó va al registro de consumo (F2, 22.1.0) con la clave de la sesión del host: si su hook Stop también midió, cuenta una vez.
  const { duration_ms: reported, ...measured } = outputUsage(agent.output, agent.name, result.stdout ?? "");
  const elapsed = Date.parse(finished.finished_at) - Date.parse(session.started_at);
  // El consumo de una conversación es acumulado y lo mide su propio hook: lo de este tramo, que es una parte, no lo sustituye.
  const cumulative = session.resumed && (await readUsage(root, { source: "session" })).some((entry) => entry.session_id === session.resumed.session_id && !entry.unmeasured);
  if (!cumulative) await recordUsage(root, { source: "session", provider: session.provider, account: parseAccount(session.account).name, role: "orchestrator",
    profile: session.profile?.name ?? null, effort: session.profile?.effort ?? null, executor: `${session.provider}:unattended`,
    session_id: structured?.session_id ?? session.host_session ?? session.session_id, unattended_session: session.session_id, motive: session.motive ?? null,
    initiative: session.step?.initiative ?? null, ...measured, duration_ms: reported ?? (Number.isFinite(elapsed) ? elapsed : null), ending: finished.status,
    started_at: session.started_at ?? null });
  await releaseLease(root, { unattended: session.session_id });
  return finished;
}

/**
 * Las sesiones que perdieron a su supervisor (AG1, 1.8.0): nadie escribiría su final
 * ni soltaría su trabajo. Se cierra a su agente, y con él fuera la sesión queda
 * INTERRUPTED. Si el supervisor sigue vivo o no consta quién era el agente, no se toca.
 */
export async function closeLostUnattended(root, { env = process.env, now = new Date() } = {}) {
  const closed = [];
  for (const session of await listUnattended(root, { includeArchived: false })) {
    if (session.status !== "RUNNING" || !session.child_pid || isAlive(session, now.getTime())) continue;
    const [lost] = await closeLostAgents({ run: session.session_id, env });
    if (!["closed", "gone"].includes(lost?.outcome)) continue;
    const orphans = await releaseUnattendedWork(root, session.session_id, "INTERRUPTED");
    await writeUnattended(root, { ...session, status: "INTERRUPTED", finished_at: now.toISOString(),
      interrupted: { by: "heartbeat", last_heartbeat: session.heartbeat_at ?? null, agent: lost.outcome }, ...(orphans.units.length || orphans.delegations.length ? { released: orphans } : {}) });
    await releaseLease(root, { unattended: session.session_id });
    closed.push(session.session_id);
  }
  return closed;
}

/**
 * Lo que una sesión desatendida deja a medias al cerrarse (AU3, 1.3.0): los
 * claims de sus subagentes y sus delegaciones abiertas. Si el host entero muere
 * (cupo agotado, tope, caída) su SubagentStop no corre, y esos claims seguían
 * vivos hasta su TTL: `next` veía la initiative en curso y la siguiente sesión
 * abría otra. Sólo se suelta lo que nació de esta sesión, por su registro (las
 * sesiones de orchestrator que guardaron su id); su unit vuelve a su estado y la
 * siguiente sesión la retoma.
 */
async function releaseUnattendedWork(root, unattendedId, status) {
  const sessions = new Set((await readDirectory(agentPaths(root).sessions)).filter((entry) => entry.unattended === unattendedId).map((entry) => entry.session_id));
  const open = (await listDelegations(root, { includeArchived: false }))
    .filter((entry) => sessions.has(entry.session_id) && ["PREPARED", "DISPATCHED"].includes(entry.status));
  const units = await releaseHolderClaims({ project: root, agentIds: open.map((entry) => entry.runtime_agent_id), owners: open.map((entry) => entry.agent_id),
    via: "unattended-closed" });
  for (const entry of open) {
    // El agente terminó, pero la delegación despachada puede firmar otra ronda.
    // releaseHolderClaims ya la marcó parada; sólo se cierra lo que nunca arrancó.
    if (entry.status === "DISPATCHED") continue;
    await completeDelegation({ project: root, delegationId: entry.delegation_id, outcome: "BLOCKED",
      evidence: [t`la sesión desatendida ${unattendedId} terminó (${status}) antes de que entregara: se retoma en la siguiente`] });
  }
  return { units, delegations: open.map((entry) => entry.delegation_id) };
}

/**
 * `nilo autonomy:takeover --session-id ID` (AU4, 1.3.0): el propietario sigue él
 * con lo que hacía la sesión desatendida. Su supervisor la termina en el
 * siguiente latido (`by: "takeover"`); lo que dejó a medias se suelta como al
 * morir (AU3), para que la sesión del chat lo retome con sus propios
 * subagentes; sus initiatives pasan a la sesión del chat, y `next` le dice
 * dónde quedó. Se niega en una sesión desatendida y sin una desatendida viva.
 */
export async function takeoverUnattended({ project = ".", sessionId, env = process.env, now = new Date() } = {}) {
  assertAttended(env, t("tomar el relevo de la sesión desatendida"));
  if (typeof sessionId !== "string" || !sessionId.trim()) throw new Error(t("AUTONOMY-TAKEOVER-SESSION: di la sesión del chat que toma el relevo con --session-id"));
  const root = await resolveProject(project);
  const live = await liveUnattended(root, { now: now.getTime() });
  if (!live) throw new Error(t("AUTONOMY-TAKEOVER-NONE: no hay ninguna sesión desatendida trabajando en este proyecto"));
  await requestTakeover(root, live.session_id, { by: sessionId, at: now.toISOString() });
  const released = await releaseUnattendedWork(root, live.session_id, "TAKEOVER");
  let initiatives = await transferLeases(root, { unattended: live.session_id, to: sessionId, now });
  const initiative = live.step?.initiative ?? null;
  if (!initiatives.length && initiative && (await takeLease(root, sessionId, { initiative, now })).held) initiatives = [initiative];
  const payload = await nextAction({ project: root, sessionId });
  return { status: "taken-over", session: live.session_id, by: sessionId, initiatives, released,
    stops: t("su supervisor la termina en el siguiente latido"), ...(payload?.next ? { next: payload.next } : {}),
    ...(payload?.active ? { active: { unit_id: payload.active.unit_id ?? null, initiative_id: payload.active.initiative_id ?? null, status: payload.active.status ?? null } } : {}) };
}
