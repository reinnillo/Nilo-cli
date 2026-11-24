import { resolveProject } from "#core/paths";
import { MACHINE_DEFAULTS, MACHINE_TYPES, assertAttended, assertTokenDate, inspectionOf, machinePaths, parseAccount, readMachine, removeMachine, sameRoot, tokenExpiry, wakeSwitch, writeMachine } from "#autonomy/machine";
import { systemRun } from "#core/system";
import { autonomyTimer, ensureLinger, installTimer, lingerState, timerInstalled, uninstallTimer } from "#autonomy/timer";
import { autonomyWindow } from "#autonomy/window";
import { probeFailures, proveInstallation } from "#autonomy/install-probe";
import { listUnattended, liveUnattended, sessionEnding } from "#autonomy/unattended-store";
import { inspectionStatus } from "#autonomy/inspection-schedule";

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
 * periodo de activación: la autonomía sigue apagada hasta `autonomy:on`.
 */
export async function installAutonomy({ project = ".", type, account, tokenCreated, env = process.env, platform = process.platform, home, run = systemRun, prove = proveInstallation, now = new Date() } = {}) {
  assertAttended(env, "instalar la autonomía");
  const root = await resolveProject(project);
  const current = await readMachine(env);
  const machineType = type ?? current?.type;
  if (!MACHINE_TYPES.includes(machineType)) throw new Error(`AUTONOMY-TYPE-REQUIRED: --type ${MACHINE_TYPES.join("|")}: un servidor siempre encendido o una PC, que sólo trabaja inactiva y enchufada`);
  const { key } = parseAccount(account ?? current?.projects.find((entry) => sameRoot(entry.root, root))?.account);
  // Sin linger el timer de usuario no corre sin sesión iniciada: se activa, o falla antes de escribir nada (U2, 22.4.1).
  const linger = platform === "linux" ? ensureLinger({ env, run }) : null;
  const projects = (current?.projects ?? []).filter((entry) => !sameRoot(entry.root, root));
  const previous = current?.projects.find((entry) => sameRoot(entry.root, root));
  // La fecha del token de la cuenta, no el token (Q2): con ella se avisa antes de que caduque.
  const accounts = { ...(current?.accounts ?? {}), ...(tokenCreated === undefined ? {} : { [key]: { ...(current?.accounts?.[key] ?? {}), token_created_at: assertTokenDate(tokenCreated) } }) };
  const machine = { ...(current ?? {}), type: machineType, accounts, projects: [...projects, { root, account: key, registered_at: previous?.registered_at ?? now.toISOString(),
    // Reinstalar conserva la inspección que eligió el propietario; instalar no la enciende (E1, 21.7.0).
    ...(previous?.inspect ? { inspect: previous.inspect } : {}) }] };
  delete machine.updated_at;
  await writeMachine(machine, env);
  const timer = timerFor(machine, { env, platform, home });
  const commands = await installTimer(timer, { run });
  const probe = await recordProof(machine, timer, { env, run, prove });
  return { status: probe.ok ? "installed" : "probe-failed", probe,
    ...(probe.ok ? {} : { why: `el timer quedó instalado pero lo que lanza no trabajaría: ${probeFailures(probe)}. Corrígelo y repite la prueba con nilo autonomy:install o nilo doctor --probe` }), machine: { type: machineType, projects: machine.projects.map(({ root: path, account: name }) => ({ root: path, account: name })) },
    timer: { kind: timer.kind, files: timer.files.map((file) => file.path), commands, ...(installPath(env) ? { path: installPath(env) } : {}), ...(linger ? { linger } : {}),
      ...(timer.note ? { note: timer.note } : {}) },
    autonomy: "apagada: instalar no la activa. Actívala por un periodo con nilo autonomy:on AAAA-MM-DD HH:MM AAAA-MM-DD HH:MM",
    account_environment: key.endsWith(":default") ? "la cuenta default es la que la CLI tenga iniciada en esta máquina"
      : `el token de ${key} va en ${machinePaths(env).accounts}: Nilo sólo lo lee al lanzar la sesión de esa cuenta` };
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
  assertAttended(env, "desinstalar la autonomía");
  const root = await resolveProject(project);
  const current = await readMachine(env);
  if (!current) return { status: "not-installed", why: "esta máquina no tiene registro de autonomía" };
  const projects = current.projects.filter((entry) => !sameRoot(entry.root, root));
  if (projects.length) {
    const machine = { ...current, projects };
    delete machine.updated_at;
    await writeMachine(machine, env);
    return { status: "project-removed", remaining: projects.map((entry) => entry.root), timer: "sigue: otros proyectos de la máquina lo usan" };
  }
  const timer = timerFor(current, { env, platform, home });
  const commands = await uninstallTimer(timer, { run });
  await removeMachine(env);
  return { status: "uninstalled", timer: { kind: timer.kind, removed: timer.files.map((file) => file.path), commands } };
}

/** Lo que hay en la máquina: su tipo, sus proyectos con su cuenta, el timer, el apagado de administrador y el periodo de activación. */
export async function autonomyStatus({ env = process.env, platform = process.platform, home, run = systemRun, now = new Date() } = {}) {
  const machine = await readMachine(env);
  const switched = await wakeSwitch(env);
  const window = await autonomyWindow({ env, now });
  if (!machine) {
    return { installed: false, window, ...(switched.disabled ? { disabled: switched } : {}),
      install: "nilo autonomy:install --type server|pc --account PROVEEDOR:CUENTA --project PATH" };
  }
  const timer = timerFor(machine, { env, platform, home });
  const projects = [];
  for (const project of machine.projects) {
    const { root, account } = project;
    const live = await liveUnattended(root, { now: now.getTime() });
    // La última sesión desatendida con su final y su duración (U5, 22.4.1), leídos de su registro.
    const last = live ? null : (await listUnattended(root)).at(-1) ?? null;
    const token = tokenExpiry(machine, account, now);
    projects.push({ root, account, inspection: await inspectionStatus(project, window, { env, now }), ...(token ? { token } : {}), ...(live ? { unattended: { session_id: live.session_id, started_at: live.started_at, heartbeat_at: live.heartbeat_at, ...(live.runner?.unit ? { unit: live.runner.unit } : {}) } } : {}),
      ...(last ? { last_unattended: sessionEnding(last, now.getTime()) } : {}) });
  }
  return { installed: true, window, owner_zone: machine.owner_zone ?? null, type: machine.type, projects, probe: machine.probe ?? null,
    timer: { kind: timer.kind, installed: await timerInstalled(timer, { run }), interval_minutes: machine.interval_minutes,
      ...(platform === "linux" ? { linger: lingerState({ env, run }).linger } : {}) },
    limits: { max_session_minutes: machine.max_session_minutes, ...(machine.type === "pc" ? { idle_minutes: machine.idle_minutes } : {}) },
    ...(switched.disabled ? { disabled: { ...switched, why: "el apagado de administrador está puesto: wake no lanza nada" } } : {}) };
}

/**
 * `nilo autonomy:inspect:on|off [--project PATH]` (E1, 21.7.0): enciende o apaga
 * la inspección diaria de un proyecto registrado. Activar la autonomía no la
 * enciende: el periodo dice cuándo puede trabajar lo desatendido y esto, si en
 * este proyecto se inspecciona. Apagarla no borra lo que ya creó (sus hallazgos
 * y la initiative de mantenimiento): eso es trabajo como cualquier otro.
 */
export async function setInspection({ project = ".", enabled, env = process.env, now = new Date() } = {}) {
  if (typeof enabled !== "boolean") throw new Error("AUTONOMY-INSPECT-INVALID: la inspección se enciende (on) o se apaga (off)");
  assertAttended(env, `${enabled ? "encender" : "apagar"} la inspección`);
  const root = await resolveProject(project);
  const current = await readMachine(env);
  const entry = current?.projects.find((candidate) => sameRoot(candidate.root, root));
  if (!entry) {
    throw new Error(`AUTONOMY-NOT-REGISTERED: ${root} no está registrado en esta máquina; regístralo antes con `
      + `nilo autonomy:install --type server|pc --account PROVEEDOR:CUENTA --project ${root}`);
  }
  const before = inspectionOf(entry);
  const changed = before.enabled !== enabled;
  const inspect = { enabled, changed_at: !changed && before.changed_at ? before.changed_at : now.toISOString() };
  const machine = { ...current, projects: current.projects.map((candidate) => (candidate === entry ? { ...candidate, inspect } : candidate)) };
  delete machine.updated_at;
  await writeMachine(machine, env);
  const window = await autonomyWindow({ env, now });
  const described = await inspectionStatus({ ...entry, inspect }, window, { env, now });
  return { status: enabled ? "on" : "off", project: root, changed, inspection: described,
    why: enabled ? described.why
      : "apagada: wake no la lanza y la sesión de inspección en curso termina en el siguiente latido de su supervisor; "
        + "los hallazgos y la initiative de mantenimiento ya creados se quedan" };
}
