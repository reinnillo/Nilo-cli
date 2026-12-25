import { resolveProject } from "#core/paths";
import { MACHINE_DEFAULTS, MACHINE_TYPES, accountEnvironmentPath, assertAttended, assertTokenDate, inspectionOf, machinePaths, parseAccount, principalAccount, readMachine, readRegistry, removeMachine, sameRoot, tokenExpiry, wakeSwitch, writeMachine } from "#autonomy/machine";
import { systemRun } from "#core/system";
import { autonomyTimer, ensureLinger, installTimer, lingerState, timerInstalled, uninstallTimer } from "#autonomy/timer";
import { activateAutonomy, projectAutonomy } from "#autonomy/activation";
import { readResume } from "#autonomy/resume-store";
import { observeMachineType } from "#autonomy/probe";
import { exists } from "#core/paths";
import { resolveExecutable } from "#core/system";
import { observeSession } from "#agents/external-agents";
import { EXTERNAL_AGENTS } from "#agents/external-catalog";
import { PROVIDER_IDS } from "#agents/roles";
import { probeFailures, proveInstallation } from "#autonomy/install-probe";
import { listUnattended, liveUnattended, sessionEnding } from "#autonomy/unattended-store";
import { inspectionStatus } from "#autonomy/inspection-schedule";
import { either, p, t } from "#core/texts";

/**
 * `nilo autonomy:install|uninstall|status` (M1, 21.6.0): registrar un proyecto
 * de la máquina con su cuenta, el timer que corre `wake` y lo que hay.
 */

/** El PATH con que se instala (U2, 22.4.1): el de quien instala, que es el del propietario o el de su sesión de agente. */
const installPath = (env) => env.PATH ?? env.Path ?? null;

const timerFor = (machine, { env, platform, home }) => autonomyTimer({ platform, ...(home ? { home } : {}), niloHome: machinePaths(env).home, path: installPath(env),
  intervalMinutes: machine?.interval_minutes ?? MACHINE_DEFAULTS.interval_minutes });

/**
 * Registra el proyecto con su cuenta y escribe el timer. Reinstalar actualiza
 * el registro del proyecto y reescribe el timer: no duplica nada. No crea el
 * registro de activación: la autonomía sigue apagada hasta `autonomy:on`.
 */
export async function installAutonomy({ project = ".", type, account, tokenCreated, env = process.env, platform = process.platform, home, run = systemRun, prove = proveInstallation, now = new Date() } = {}) {
  assertAttended(env, t("instalar la autonomía"));
  const root = await resolveProject(project);
  const current = await readRegistry(env);
  const machineType = type ?? current?.type;
  if (!MACHINE_TYPES.includes(machineType)) throw new Error(t`AUTONOMY-TYPE-REQUIRED: --type ${MACHINE_TYPES.join("|")}: un servidor siempre encendido o una PC, que sólo trabaja inactiva y enchufada`);
  const { key } = parseAccount(account ?? current?.projects.find((entry) => sameRoot(entry.root, root))?.account);
  // Sin linger el timer de usuario no corre sin sesión iniciada: se activa, o falla antes de escribir nada (U2, 22.4.1).
  const linger = platform === "linux" ? ensureLinger({ env, run }) : null;
  const projects = (current?.projects ?? []).filter((entry) => !sameRoot(entry.root, root));
  const previous = current?.projects.find((entry) => sameRoot(entry.root, root));
  // La fecha del token de la cuenta, no el token (Q2): con ella se avisa antes de que caduque.
  const accounts = { ...(current?.accounts ?? {}), ...(tokenCreated === undefined ? {} : { [key]: { ...(current?.accounts?.[key] ?? {}), token_created_at: assertTokenDate(tokenCreated) } }) };
  const machine = { ...(current ?? {}), type: machineType, accounts, projects: [...projects, { root, account: key, registered_at: previous?.registered_at ?? now.toISOString(),
    // Reinstalar conserva la inspección que eligió el propietario; instalar no la enciende (E1, 21.7.0).
    ...(previous?.inspect ? { inspect: previous.inspect } : {}) }],
    // La cuenta que tenía sin autonomía la sustituye la que se registra ahora.
    ...(current?.project_accounts ? { project_accounts: current.project_accounts.filter((entry) => !(sameRoot(entry.root, root) && parseAccount(entry.account).provider === parseAccount(key).provider)) } : {}) };
  delete machine.updated_at;
  await writeMachine(machine, env);
  const timer = timerFor(machine, { env, platform, home });
  const commands = await installTimer(timer, { run });
  const probe = await recordProof(machine, timer, { env, run, prove });
  return { status: probe.ok ? "installed" : "probe-failed", probe,
    ...(probe.ok ? {} : { why: t`el timer quedó instalado pero lo que lanza no trabajaría: ${probeFailures(probe)}. Corrígelo y repite la prueba con nilo autonomy:install o nilo doctor --probe` }), machine: { type: machineType, projects: machine.projects.map(({ root: path, account: name }) => ({ root: path, account: name })) },
    timer: { kind: timer.kind, files: timer.files.map((file) => file.path), commands, ...(installPath(env) ? { path: installPath(env) } : {}), ...(linger ? { linger } : {}),
      ...(timer.note ? { note: timer.note } : {}) },
    autonomy: t("apagada: instalar no la activa. Actívala con nilo autonomy:on --initiatives ID[,ID…]"),
    account_environment: key.endsWith(":default") ? t("la cuenta default es la que la CLI tenga iniciada en esta máquina")
      : t`el token de ${key} va en ${machinePaths(env).accounts}: Nilo sólo lo lee al lanzar la sesión de esa cuenta` };
}

/**
 * La prueba de instalación (U3, 22.4.1) a través del propio timer, guardada en
 * el registro de la máquina: la leen `autonomy:status` y `doctor`.
 */
async function recordProof(machine, timer, { env, run, prove }) {
  const probe = await prove(timer, { env, run });
  const current = await readMachine(env);
  const updated = { ...(current ?? machine), probe };
  delete updated.updated_at;
  await writeMachine(updated, env);
  return probe;
}

/** `nilo doctor --probe`: repite la prueba con el timer instalado. */
export async function reproveAutonomy({ env = process.env, platform = process.platform, home, run = systemRun, prove = proveInstallation } = {}) {
  const machine = await readMachine(env);
  if (!machine) return null;
  return recordProof(machine, timerFor(machine, { env, platform, home }), { env, run, prove });
}

/**
 * Quita el proyecto del registro. Sin proyectos, quita también el timer y el
 * registro: la máquina queda como antes de instalar.
 */
export async function uninstallAutonomy({ project = ".", env = process.env, platform = process.platform, home, run = systemRun } = {}) {
  assertAttended(env, t("desinstalar la autonomía"));
  const root = await resolveProject(project);
  const current = await readMachine(env);
  if (!current) return { status: "not-installed", why: t("esta máquina no tiene registro de autonomía") };
  const projects = current.projects.filter((entry) => !sameRoot(entry.root, root));
  if (projects.length) {
    const machine = { ...current, projects };
    delete machine.updated_at;
    await writeMachine(machine, env);
    return { status: "project-removed", remaining: projects.map((entry) => entry.root), timer: t("sigue: otros proyectos de la máquina lo usan") };
  }
  const timer = timerFor(current, { env, platform, home });
  const commands = await uninstallTimer(timer, { run });
  await removeMachine(env);
  return { status: "uninstalled", timer: { kind: timer.kind, removed: timer.files.map((file) => file.path), commands } };
}

/** Lo que hay en la máquina: tipo, proyectos, cuentas, timer y activación. */
export async function autonomyStatus({ env = process.env, platform = process.platform, home, run = systemRun, now = new Date() } = {}) {
  const machine = await readMachine(env);
  const switched = await wakeSwitch(env);
  // Lo que sigue solo al volver el cupo (MC7, 1.7.3): no depende de tener instalada la autonomía.
  const store = await readResume(env);
  const resume = store.projects.length || store.appointments.length ? { resume: { projects: store.projects.map((project) => project.root), appointments: store.appointments, last: store.history.at(-1) ?? null,
    ...(store.timer_error ? { timer_error: store.timer_error } : {}), off: "nilo resume:off" } } : {};
  if (!machine) {
    const state = await projectAutonomy(".", { env });
    return { installed: false, autonomy: state, ...resume, ...(switched.disabled ? { disabled: switched } : {}),
      install: t("nilo autonomy:install --type server|pc --account PROVEEDOR:CUENTA --project PATH") };
  }
  const timer = timerFor(machine, { env, platform, home });
  const projects = [];
  for (const project of machine.projects) {
    const { root, account } = project;
    const live = await liveUnattended(root, { now: now.getTime() });
    // La última sesión desatendida con su final y su duración (U5, 22.4.1), leídos de su registro.
    const last = live ? null : (await listUnattended(root)).at(-1) ?? null;
    const token = tokenExpiry(machine, account, now);
    projects.push({ root, account, autonomy: await projectAutonomy(root, { env }), inspection: await inspectionStatus(project, { env, now }), ...(token ? { token } : {}), ...(live ? { unattended: { session_id: live.session_id, started_at: live.started_at, heartbeat_at: live.heartbeat_at, ...(live.runner?.unit ? { unit: live.runner.unit } : {}) } } : {}),
      ...(last ? { last_unattended: sessionEnding(last, now.getTime()) } : {}) });
  }
  return { installed: true, type: machine.type, projects, ...resume, probe: machine.probe ?? null,
    timer: { kind: timer.kind, installed: await timerInstalled(timer, { run }), interval_minutes: machine.interval_minutes,
      ...(platform === "linux" ? { linger: lingerState({ env, run }).linger } : {}) },
    limits: { max_session_minutes: machine.max_session_minutes, ...(machine.type === "pc" ? { idle_minutes: machine.idle_minutes } : {}) },
    ...(switched.disabled ? { disabled: { ...switched, why: t("el apagado de administrador está puesto: wake no lanza nada") } } : {}) };
}

/**
 * `nilo autonomy:inspect:on|off [--project PATH]` (E1, 21.7.0): enciende o apaga
 * la inspección diaria de un proyecto registrado. Activar la autonomía no la
 * enciende: la lista autoriza trabajo desatendido y esto decide si en
 * este proyecto se inspecciona. Apagarla no borra lo que ya creó (sus hallazgos
 * y la initiative de mantenimiento): eso es trabajo como cualquier otro.
 */
export async function setInspection({ project = ".", enabled, env = process.env, now = new Date() } = {}) {
  if (typeof enabled !== "boolean") throw new Error(t("AUTONOMY-INSPECT-INVALID: la inspección se enciende (on) o se apaga (off)"));
  assertAttended(env, t`${either(enabled, "encender", "apagar")} la inspección`);
  const root = await resolveProject(project);
  const current = await readMachine(env);
  const entry = current?.projects.find((candidate) => sameRoot(candidate.root, root));
  if (!entry) {
    throw new Error(t(p`AUTONOMY-NOT-REGISTERED: ${root} no está registrado en esta máquina; regístralo antes con `,
      p`nilo autonomy:install --type server|pc --account PROVEEDOR:CUENTA --project ${root}`));
  }
  const before = inspectionOf(entry);
  const changed = before.enabled !== enabled;
  const inspect = { enabled, changed_at: !changed && before.changed_at ? before.changed_at : now.toISOString() };
  const machine = { ...current, projects: current.projects.map((candidate) => (candidate === entry ? { ...candidate, inspect } : candidate)) };
  delete machine.updated_at;
  await writeMachine(machine, env);
  const described = await inspectionStatus({ ...entry, inspect }, { env, now });
  return { status: enabled ? "on" : "off", project: root, changed, inspection: described,
    why: enabled ? described.why
      : t("apagada: wake no la lanza y la sesión de inspección en curso termina en el siguiente latido de su supervisor; ",
        "los hallazgos y la initiative de mantenimiento ya creados se quedan") };
}

/**
 * ¿Puede trabajar la cuenta? (I1, 22.7.0): su CLI se encuentra con el PATH que
 * llevará el timer y, si la CLI lo dice sin gastar modelo, tiene la sesión
 * iniciada. Una cuenta con nombre necesita su fichero de entorno, que hace `account:connect`. Devuelve
 * `{ ok, why, checked }`; `checked: false` es que no se pudo saber.
 */
export async function checkAccount(account, { env = process.env } = {}) {
  const { provider, name, key } = parseAccount(account);
  const agent = EXTERNAL_AGENTS[provider];
  try { await resolveExecutable(agent.command, env); } catch {
    return { ok: false, why: t`${agent.command} no está en el PATH de esta terminal: instálalo o corre setup desde una terminal donde funcione` };
  }
  if (name !== "default") {
    const path = accountEnvironmentPath(key, env);
    if (!(await exists(path))) return { ok: false, why: t`la cuenta ${key} no está conectada (falta ${path}): conéctala con nilo account:connect ${name}, o usa ${provider}:default, la sesión ya iniciada de la CLI` };
    return { ok: true, checked: false, why: t`el token de ${key} está en su fichero; el primer despertar comprobará que vale` };
  }
  const loggedIn = await observeSession(provider, { env });
  if (loggedIn === false) return { ok: false, why: t`la sesión de ${agent.name} no está iniciada en esta máquina: inicia sesión (${agent.auth?.login ?? agent.command}) y repite` };
  return loggedIn === true ? { ok: true, checked: true, why: t`la sesión de ${agent.name} está iniciada` }
    : { ok: true, checked: false, why: t`${agent.name} no dice sin interacción si su sesión está iniciada: el primer despertar lo verificará` };
}

/**
 * `nilo autonomy:setup --initiatives ID[,ID…] [--type server|pc]
 * [--account P:N]`: todo lo de la
 * máquina en un paso (I1, 22.7.0), idempotente y negado a una sesión
 * desatendida. Compone sin duplicar: el tipo (el dado o el detectado), la
 * cuenta (la dada, la principal o `<proveedor de la sesión>:default`, comprobada antes de
 * instalar nada), `installAutonomy` con su PATH, su linger y su prueba (una
 * prueba que falla detiene el setup) y la lista de initiatives autorizadas.
 * Responde con lo que la sesión le cuenta al propietario.
 */
export async function setupAutonomy({ project = ".", initiatives, daily = null, positionals = [], zone, type, account, env = process.env, platform = process.platform, home,
  run = systemRun, prove = proveInstallation, observeType = observeMachineType, verifyAccount = checkAccount, now = new Date() } = {}) {
  assertAttended(env, t("instalar la autonomía"));
  if (daily || zone !== undefined || positionals.length) throw new Error(t("AUTONOMY-SCHEDULE-RETIRED: usa nilo autonomy:setup --initiatives ID[,ID…]"));
  if (!initiatives || (Array.isArray(initiatives) && !initiatives.length)) throw new Error(t("AUTONOMY-INITIATIVES-INVALID: indica --initiatives ID[,ID…]"));
  const detected = type ? { type, why: t("lo dijo el propietario") } : await observeType({ platform, env });
  const provider = account ? parseAccount(account).provider : env.NILO_PROVIDER;
  if (!account && !PROVIDER_IDS.includes(provider)) throw new Error(t("AUTONOMY-SETUP-ACCOUNT: no sé con qué CLI corre esta sesión: di la cuenta con --account claude:default o codex:default"));
  const key = account ?? `${provider}:${principalAccount(await readRegistry(env), provider) ?? "default"}`;
  const verified = await verifyAccount(key, { env });
  if (!verified.ok) throw new Error(t`AUTONOMY-SETUP-ACCOUNT: ${verified.why}; no se instaló nada`);
  const installed = await installAutonomy({ project, type: detected.type, account: key, env, platform, home, run, prove, now });
  if (installed.status !== "installed") throw new Error(t`AUTONOMY-SETUP-PROBE: ${installed.why}; la autonomía no se activó`);
  const activated = await activateAutonomy({ project, initiatives, env, now });
  return { status: "ready", type: { value: detected.type, why: detected.why }, account: { key, why: verified.why }, project: installed.machine.projects.at(-1)?.root ?? null,
    timer: installed.timer, probe: installed.probe, autonomy: activated.autonomy,
    commands: { status: "nilo autonomy:status", off: "nilo autonomy:off" },
    why: t(p`Autonomía lista en esta máquina (${detected.type}: ${detected.why}), con la cuenta ${key}. ${activated.why} `,
      "Desde aquí sólo te quedan dos comandos: nilo autonomy:status para ver qué hace y nilo autonomy:off para apagarla; para reactivarla, pídeselo a la sesión.") };
}
