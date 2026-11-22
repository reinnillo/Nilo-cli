import { spawnSync } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { exists } from "#core/paths";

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

export const NILO_CLI = fileURLToPath(new URL("../../bin/nilo.mjs", import.meta.url));

/** Ejecuta un comando del sistema sin shell; lo que se prueba lo sustituye. */
export function systemRun(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8", windowsHide: true });
  return { code: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? (result.error?.message ?? "") };
}

const systemdQuote = (value) => `"${String(value).replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
const xml = (value) => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/**
 * El timer de una plataforma como datos: los ficheros que escribe, los comandos
 * que lo activan, los que lo desactivan y cómo se comprueba que está. Es texto,
 * así que se valida en cualquier sistema sin crear nada.
 */
export function autonomyTimer({ platform = process.platform, home = homedir(), niloHome, node = process.execPath, cli = NILO_CLI, intervalMinutes = 15 } = {}) {
  if (!(Number.isInteger(intervalMinutes) && intervalMinutes > 0 && intervalMinutes <= 60)) throw new Error("AUTONOMY-INTERVAL: el intervalo es un entero de 1 a 60 minutos");
  if (platform === "linux") {
    const directory = join(home, ".config", "systemd", "user");
    const service = join(directory, `${TIMER_NAME}.service`);
    const timer = join(directory, `${TIMER_NAME}.timer`);
    return { kind: "systemd", files: [
      { path: service, content: ["# Generado por nilo autonomy:install. No editar: se reescribe al reinstalar.", "[Unit]",
        "Description=Nilo wake: decide sin modelo si hay trabajo desatendido", "", "[Service]", "Type=oneshot",
        // El entorno del propietario (`autonomy.env`, el de cada cuenta) lo lee `wake`, igual en los tres sistemas.
        `Environment=${systemdQuote(`NILO_HOME=${niloHome}`)}`,
        `ExecStart=${systemdQuote(node)} ${systemdQuote(cli)} wake`, ""].join("\n") },
      { path: timer, content: ["# Generado por nilo autonomy:install. No editar: se reescribe al reinstalar.", "[Unit]",
        "Description=Nilo wake cada pocos minutos", "", "[Timer]", `OnCalendar=*:0/${intervalMinutes}`, "Persistent=true",
        `Unit=${TIMER_NAME}.service`, "", "[Install]", "WantedBy=timers.target", ""].join("\n") }],
      enable: [["systemctl", ["--user", "daemon-reload"]], ["systemctl", ["--user", "enable", "--now", `${TIMER_NAME}.timer`]]],
      disable: [["systemctl", ["--user", "disable", "--now", `${TIMER_NAME}.timer`]]],
      after_remove: [["systemctl", ["--user", "daemon-reload"]]],
      note: "un timer de usuario sólo corre sin sesión iniciada si el usuario tiene linger: sudo loginctl enable-linger $USER" };
  }
  if (platform === "darwin") {
    const plist = join(home, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
    return { kind: "launchd", files: [{ path: plist, content: ['<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      "<!-- Generado por nilo autonomy:install. No editar: se reescribe al reinstalar. -->", '<plist version="1.0">', "<dict>",
      `  <key>Label</key><string>${LAUNCHD_LABEL}</string>`,
      "  <key>ProgramArguments</key>", "  <array>", `    <string>${xml(node)}</string>`, `    <string>${xml(cli)}</string>`, "    <string>wake</string>", "  </array>",
      "  <key>EnvironmentVariables</key>", "  <dict>", `    <key>NILO_HOME</key><string>${xml(niloHome)}</string>`, "  </dict>",
      `  <key>StartInterval</key><integer>${intervalMinutes * 60}</integer>`, "  <key>RunAtLoad</key><false/>", "</dict>", "</plist>", ""].join("\n") }],
      enable: [["launchctl", ["load", "-w", plist]]], disable: [["launchctl", ["unload", "-w", plist]]], after_remove: [] };
  }
  if (platform === "win32") {
    // La tarea corre con el usuario y su entorno: NILO_HOME, si no es el de por defecto, va como variable de usuario.
    const action = `"${node}" "${cli}" wake`;
    return { kind: "schtasks", files: [],
      enable: [["schtasks", ["/Create", "/TN", WINDOWS_TASK, "/SC", "MINUTE", "/MO", String(intervalMinutes), "/TR", action, "/F"]]],
      disable: [["schtasks", ["/Delete", "/TN", WINDOWS_TASK, "/F"]]], after_remove: [],
      query: ["schtasks", ["/Query", "/TN", WINDOWS_TASK]],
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
