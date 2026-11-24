import { mkdir, rm, writeFile } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { exists } from "#core/paths";
import { systemRun } from "#core/system";

/**
 * El timer del sistema que corre `nilo wake` (M1, 21.6.0).
 *
 * Nilo no tiene un proceso residente que pueda caerse: el sistema ya sabe
 * despertar algo cada cierto tiempo y recuperar lo que se perdió con la máquina
 * apagada. `wake` termina en cada tick. Hay uno por sistema:
 * - Linux: un unit y un timer de usuario de systemd, con `Persistent=true` para
 *   que un tick perdido con la máquina apagada corra al encenderla;
 * - Windows: una tarea del Programador de tareas;
 * - macOS: un agente de launchd.
 *
 * Instalarlo no activa nada: `wake` no lanza fuera del periodo que el
 * propietario activa con `autonomy:on` (M2).
 */

export const TIMER_NAME = "nilo-wake";
const WINDOWS_TASK = "Nilo\\wake";
const LAUNCHD_LABEL = "dev.nilo.wake";
export const PROBE_NAME = `${TIMER_NAME}-probe`;
const WINDOWS_PROBE = "Nilo\\wake-probe";
const LAUNCHD_PROBE = "dev.nilo.wake-probe";
const GENERATED = "# Generado por nilo autonomy:install. No editar: se reescribe al reinstalar.";

export const NILO_CLI = fileURLToPath(new URL("../../bin/nilo.mjs", import.meta.url));

// En systemd, `%` abre un especificador también dentro de comillas: se dobla.
const systemdQuote = (value) => `"${String(value).replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%")}"`;
const xml = (value) => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/**
 * El timer de una plataforma como datos: los ficheros que escribe, los comandos
 * que lo activan, los que lo desactivan y cómo se comprueba que está. Es texto,
 * así que se valida en cualquier sistema sin crear nada.
 *
 * El timer corre con el entorno mínimo del sistema, no con el de quien lo
 * instala (U2, 22.4.1): sin el PATH del propietario no encuentra la CLI de su
 * cuenta (`~/.local/bin`), ni `nilo` (nvm, npm global), ni `git`. La unidad
 * lleva el PATH con que se instaló, y reinstalar lo actualiza. Nunca otras
 * variables: ahí puede haber secretos. `autonomy.env` sigue por encima.
 */
export function autonomyTimer({ platform = process.platform, home = homedir(), niloHome, path = null, node = process.execPath, cli = NILO_CLI, intervalMinutes = 15, uid = process.getuid?.() ?? 0 } = {}) {
  if (!(Number.isInteger(intervalMinutes) && intervalMinutes > 0 && intervalMinutes <= 60)) throw new Error("AUTONOMY-INTERVAL: el intervalo es un entero de 1 a 60 minutos");
  // La prueba de instalación (U3, 22.4.1) es la unidad hermana del timer: mismo entorno, mismo ejecutable, otro argumento.
  const wake = ["wake"];
  const probe = ["wake", "--probe"];
  if (platform === "linux") {
    const directory = join(home, ".config", "systemd", "user");
    const service = (name, description, args) => ({ path: join(directory, `${name}.service`), content: [GENERATED, "[Unit]", `Description=${description}`, "", "[Service]", "Type=oneshot",
      // El entorno del propietario (`autonomy.env`, el de cada cuenta) lo lee `wake`, igual en los tres sistemas.
      `Environment=${systemdQuote(`NILO_HOME=${niloHome}`)}`, ...(path ? [`Environment=${systemdQuote(`PATH=${path}`)}`] : []),
      `ExecStart=${[node, cli].map(systemdQuote).join(" ")} ${args.join(" ")}`, ""].join("\n") });
    return { kind: "systemd", files: [
      service(TIMER_NAME, "Nilo wake: decide sin modelo si hay trabajo desatendido", wake),
      { path: join(directory, `${TIMER_NAME}.timer`), content: [GENERATED, "[Unit]",
        "Description=Nilo wake cada pocos minutos", "", "[Timer]", `OnCalendar=*:0/${intervalMinutes}`, "Persistent=true",
        `Unit=${TIMER_NAME}.service`, "", "[Install]", "WantedBy=timers.target", ""].join("\n") },
      service(PROBE_NAME, "Nilo wake --probe: prueba que lo que lanza el timer sobrevive y encuentra sus CLIs", probe)],
      enable: [["systemctl", ["--user", "daemon-reload"]], ["systemctl", ["--user", "enable", "--now", `${TIMER_NAME}.timer`]]],
      disable: [["systemctl", ["--user", "disable", "--now", `${TIMER_NAME}.timer`]]],
      after_remove: [["systemctl", ["--user", "daemon-reload"]]],
      // Un servicio oneshot: `start` vuelve cuando `wake --probe` terminó, y systemd ya paró su cgroup.
      probe: [["systemctl", ["--user", "start", `${PROBE_NAME}.service`]]] };
  }
  if (platform === "darwin") {
    const agent = (label, args, schedule) => ({ path: join(home, "Library", "LaunchAgents", `${label}.plist`), content: ['<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      `<!-- ${GENERATED.slice(2)} -->`, '<plist version="1.0">', "<dict>",
      `  <key>Label</key><string>${label}</string>`,
      "  <key>ProgramArguments</key>", "  <array>", ...[node, cli, ...args].map((value) => `    <string>${xml(value)}</string>`), "  </array>",
      "  <key>EnvironmentVariables</key>", "  <dict>", `    <key>NILO_HOME</key><string>${xml(niloHome)}</string>`, ...(path ? [`    <key>PATH</key><string>${xml(path)}</string>`] : []), "  </dict>",
      ...schedule, "  <key>RunAtLoad</key><false/>", "</dict>", "</plist>", ""].join("\n") });
    const files = [agent(LAUNCHD_LABEL, wake, [`  <key>StartInterval</key><integer>${intervalMinutes * 60}</integer>`]), agent(LAUNCHD_PROBE, probe, [])];
    return { kind: "launchd", files,
      enable: files.map((file) => ["launchctl", ["load", "-w", file.path]]), disable: files.map((file) => ["launchctl", ["unload", "-w", file.path]]), after_remove: [],
      probe: [["launchctl", ["kickstart", `gui/${uid}/${LAUNCHD_PROBE}`]]] };
  }
  if (platform === "win32") {
    // La tarea corre con el usuario y su entorno, PATH incluido: NILO_HOME, si no es el de por defecto, va como variable de usuario.
    const action = (args) => `"${node}" "${cli}" ${args.join(" ")}`;
    return { kind: "schtasks", files: [],
      enable: [["schtasks", ["/Create", "/TN", WINDOWS_TASK, "/SC", "MINUTE", "/MO", String(intervalMinutes), "/TR", action(wake), "/F"]],
        // La de la prueba no tiene horario propio: sólo corre cuando install la arranca.
        ["schtasks", ["/Create", "/TN", WINDOWS_PROBE, "/SC", "ONCE", "/ST", "00:00", "/TR", action(probe), "/F"]]],
      disable: [["schtasks", ["/Delete", "/TN", WINDOWS_TASK, "/F"]], ["schtasks", ["/Delete", "/TN", WINDOWS_PROBE, "/F"]]], after_remove: [],
      query: ["schtasks", ["/Query", "/TN", WINDOWS_TASK]],
      probe: [["schtasks", ["/Run", "/TN", WINDOWS_PROBE]]],
      note: "si NILO_HOME no es el de por defecto, defínelo como variable de entorno de tu usuario: la tarea la hereda" };
  }
  throw new Error(`AUTONOMY-PLATFORM-UNSUPPORTED: no hay timer de Nilo para ${platform} (systemd en Linux, launchd en macOS, Programador de tareas en Windows)`);
}

/** Escribe el timer y lo activa. Reinstalar reescribe los mismos ficheros y la misma tarea: no duplica. */
export async function installTimer(timer, { run = systemRun } = {}) {
  for (const file of timer.files) {
    await mkdir(dirname(file.path), { recursive: true });
    await writeFile(file.path, file.content, "utf8");
  }
  const commands = [];
  for (const [command, args] of timer.enable) {
    const result = run(command, args);
    commands.push({ command: [command, ...args].join(" "), code: result.code });
    if (result.code !== 0) {
      throw new Error(`AUTONOMY-TIMER-FAILED: \`${[command, ...args].join(" ")}\` salió con ${result.code}: ${String(result.stderr || result.stdout).trim().slice(0, 300)}`);
    }
  }
  return commands;
}

/** Desactiva el timer y borra sus ficheros: la máquina queda como estaba antes de instalarlo. */
export async function uninstallTimer(timer, { run = systemRun } = {}) {
  const commands = [];
  for (const [command, args] of timer.disable) commands.push({ command: [command, ...args].join(" "), code: run(command, args).code });
  for (const file of timer.files) await rm(file.path, { force: true });
  for (const [command, args] of timer.after_remove) commands.push({ command: [command, ...args].join(" "), code: run(command, args).code });
  return commands;
}

/** ¿Está instalado? Sus ficheros, o la tarea en Windows. */
export async function timerInstalled(timer, { run = systemRun } = {}) {
  if (timer.query) return run(timer.query[0], timer.query[1]).code === 0;
  return (await Promise.all(timer.files.map((file) => exists(file.path)))).every(Boolean);
}

/** El usuario de la sesión que instala: el linger es suyo. */
const currentUser = (env) => env.USER ?? env.LOGNAME ?? userInfo().username;

/** `loginctl show-user U -p Linger` da `Linger=yes` o `Linger=no`; cualquier otra cosa, null. */
export function parseLinger(stdout) {
  const match = /^Linger=(yes|no)$/m.exec(String(stdout));
  return match ? match[1] === "yes" : null;
}

/** ¿Tiene linger el usuario? Sin él, su gestor de systemd sólo vive mientras haya una sesión iniciada. null si no se pudo leer. */
export function lingerState({ env = process.env, run = systemRun } = {}) {
  const user = currentUser(env);
  const result = run("loginctl", ["show-user", user, "-p", "Linger"]);
  return { user, linger: result.code === 0 ? parseLinger(result.stdout) : null };
}

/**
 * En Linux, el timer de usuario sólo corre sin sesión iniciada con linger
 * (U2, 22.4.1): Nilo lo lee y, si falta, lo activa (polkit lo concede a uno
 * mismo en la mayoría de sistemas). Si el sistema lo niega, falla con el único
 * comando que lo arregla, en vez de dejar un timer que no correrá.
 */
export function ensureLinger({ env = process.env, run = systemRun } = {}) {
  const { user, linger } = lingerState({ env, run });
  if (linger) return { user, linger: "active" };
  const enabled = run("loginctl", ["enable-linger", user]);
  if (enabled.code === 0 && lingerState({ env, run }).linger !== false) return { user, linger: "enabled" };
  throw new Error(`AUTONOMY-LINGER: el timer de usuario no corre sin una sesión iniciada y el sistema no dejó activar el linger de ${user}`
    + `${String(enabled.stderr || enabled.stdout).trim() ? ` (${String(enabled.stderr || enabled.stdout).trim().slice(0, 200)})` : ""}; actívalo con: sudo loginctl enable-linger ${user}`);
}
