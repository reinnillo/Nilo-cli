import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { cliEntry, temporaryCopy } from "#core/cli-entry";
import { exists } from "#core/paths";
import { systemRun } from "#core/system";
import { p, t } from "#core/texts";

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
 * Instalarlo no activa nada: `wake` sólo lanza los proyectos con una lista
 * autorizada mediante `autonomy:on`.
 */

export const TIMER_NAME = "nilo-wake";
const WINDOWS_TASK = "Nilo\\wake";
const LAUNCHD_LABEL = "dev.nilo.wake";
export const PROBE_NAME = `${TIMER_NAME}-probe`;
const WINDOWS_PROBE = "Nilo\\wake-probe";
const LAUNCHD_PROBE = "dev.nilo.wake-probe";
const RESUME_NAME = "nilo-resume";
const WINDOWS_RESUME = "Nilo\\resume";
const LAUNCHD_RESUME = "dev.nilo.resume";
const CHAT_NAME = "nilo-chat-listen";
const WINDOWS_CHAT = "Nilo\\chat";
const LAUNCHD_CHAT = "dev.nilo.chat";
const OWN_MARK = "Generado por nilo";
const GENERATED = ("# Generado por nilo autonomy:install. No editar: se reescribe al reinstalar.");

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
export function autonomyTimer({ platform = process.platform, home = homedir(), niloHome, path = null, node = process.execPath, cli = cliEntry(), intervalMinutes = 15, uid = process.getuid?.() ?? 0 } = {}) {
  if (!(Number.isInteger(intervalMinutes) && intervalMinutes > 0 && intervalMinutes <= 60)) throw new Error(t("AUTONOMY-INTERVAL: el intervalo es un entero de 1 a 60 minutos"));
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
      service(TIMER_NAME, t("Nilo wake: decide sin modelo si hay trabajo desatendido"), wake),
      { path: join(directory, `${TIMER_NAME}.timer`), content: [GENERATED, "[Unit]",
        t("Description=Nilo wake cada pocos minutos"), "", "[Timer]", `OnCalendar=*:0/${intervalMinutes}`, "Persistent=true",
        `Unit=${TIMER_NAME}.service`, "", "[Install]", "WantedBy=timers.target", ""].join("\n") },
      service(PROBE_NAME, t("Nilo wake --probe: prueba que lo que lanza el timer sobrevive y encuentra sus CLIs"), probe)],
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
      note: t("si NILO_HOME no es el de por defecto, defínelo como variable de entorno de tu usuario: la tarea la hereda") };
  }
  throw new Error(t`AUTONOMY-PLATFORM-UNSUPPORTED: no hay timer de Nilo para ${platform} (systemd en Linux, launchd en macOS, Programador de tareas en Windows)`);
}

/**
 * El temporizador de una sola cita (MC7, 1.7.3): corre `nilo resume:run` a la
 * hora `at` y, si el equipo estaba apagado, al encenderlo. Tiene la misma forma
 * que `autonomyTimer`, y poner otra hora reescribe el mismo.
 *
 * En macOS launchd termina un trabajo al volver a cargarlo, y esto se reprograma
 * desde dentro: ahí el agente mira cada cuarto de hora, sin modelo, si hay algo
 * vencido. En Windows la tarea va en XML: `schtasks` no sabe de otra forma
 * recuperar una hora perdida, y su `/SD` depende del idioma del sistema.
 */
export function resumeTimer({ platform = process.platform, home = homedir(), niloHome, path = null, node = process.execPath, cli = cliEntry(), at } = {}) {
  if (platform === "linux") {
    const directory = join(home, ".config", "systemd", "user");
    const when = `${at.toISOString().slice(0, 19).replace("T", " ")} UTC`;
    return { kind: "systemd", files: [
      { path: join(directory, `${RESUME_NAME}.service`), content: [GENERATED, "[Unit]", t("Description=Nilo sigue una conversación al volver su cupo"), "", "[Service]", "Type=oneshot",
        `Environment=${systemdQuote(`NILO_HOME=${niloHome}`)}`, ...(path ? [`Environment=${systemdQuote(`PATH=${path}`)}`] : []),
        `ExecStart=${[node, cli].map(systemdQuote).join(" ")} resume:run`, ""].join("\n") },
      { path: join(directory, `${RESUME_NAME}.timer`), content: [GENERATED, "[Unit]", t("Description=La hora en que vuelve el cupo"), "", "[Timer]", `OnCalendar=${when}`, "Persistent=true",
        `Unit=${RESUME_NAME}.service`, "", "[Install]", "WantedBy=timers.target", ""].join("\n") }],
      // `restart` y no `enable --now`: uno que ya está activo no relee su hora.
      enable: [["systemctl", ["--user", "daemon-reload"]], ["systemctl", ["--user", "enable", `${RESUME_NAME}.timer`]], ["systemctl", ["--user", "restart", `${RESUME_NAME}.timer`]]],
      disable: [["systemctl", ["--user", "disable", "--now", `${RESUME_NAME}.timer`]]], after_remove: [["systemctl", ["--user", "daemon-reload"]]] };
  }
  if (platform === "darwin") {
    const file = { path: join(home, "Library", "LaunchAgents", `${LAUNCHD_RESUME}.plist`), keep: true, content: ['<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">', `<!-- ${GENERATED.slice(2)} -->`, '<plist version="1.0">', "<dict>",
      `  <key>Label</key><string>${LAUNCHD_RESUME}</string>`, "  <key>ProgramArguments</key>", "  <array>", ...[node, cli, "resume:run"].map((value) => `    <string>${xml(value)}</string>`), "  </array>",
      "  <key>EnvironmentVariables</key>", "  <dict>", `    <key>NILO_HOME</key><string>${xml(niloHome)}</string>`, ...(path ? [`    <key>PATH</key><string>${xml(path)}</string>`] : []), "  </dict>",
      "  <key>StartInterval</key><integer>900</integer>", "  <key>RunAtLoad</key><false/>", "</dict>", "</plist>", ""].join("\n") };
    return { kind: "launchd", files: [file], enable: [["launchctl", ["load", "-w", file.path]]], disable: [["launchctl", ["unload", "-w", file.path]]], after_remove: [] };
  }
  if (platform === "win32") {
    const file = { path: join(niloHome, "resume-task.xml"), encoding: "utf16le", content: `\ufeff${['<?xml version="1.0" encoding="UTF-16"?>',
      '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">', t("  <RegistrationInfo><Description>Nilo sigue una conversación al volver su cupo</Description></RegistrationInfo>"),
      `  <Triggers><TimeTrigger><StartBoundary>${at.toISOString().slice(0, 19)}Z</StartBoundary><Enabled>true</Enabled></TimeTrigger></Triggers>`,
      "  <Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>",
      "    <StartWhenAvailable>true</StartWhenAvailable><ExecutionTimeLimit>PT15M</ExecutionTimeLimit></Settings>",
      `  <Actions><Exec><Command>${xml(node)}</Command><Arguments>${xml(`"${cli}" resume:run`)}</Arguments></Exec></Actions>`, "</Task>", ""].join("\r\n")}` };
    return { kind: "schtasks", files: [file], enable: [["schtasks", ["/Create", "/TN", WINDOWS_RESUME, "/XML", file.path, "/F"]]],
      disable: [["schtasks", ["/Delete", "/TN", WINDOWS_RESUME, "/F"]]], after_remove: [] };
  }
  throw new Error(t`AUTONOMY-PLATFORM-UNSUPPORTED: no hay temporizador de Nilo para ${platform} (systemd en Linux, launchd en macOS, Programador de tareas en Windows)`);
}

/**
 * El que mantiene a alguien escuchando los chats (CH3, 1.7.5): arranca cada minuto
 * `nilo chat:listen`, que se queda. Los tres sistemas dejan en paz al que sigue vivo,
 * así que sólo actúa cuando no hay ninguno. Existe mientras haya un canal conectado.
 *
 * En Windows una tarea con consola abriría una ventana: `conhost --headless` se la da
 * sin enseñarla, y dura lo que dura quien escucha. La tarea va en XML porque sólo así
 * no tiene tope de tiempo y corre con batería.
 */
export function chatTimer({ platform = process.platform, home = homedir(), niloHome, path = null, node = process.execPath, cli = cliEntry(), uid = process.getuid?.() ?? 0, systemRoot = process.env.SystemRoot ?? "C:\\Windows" } = {}) {
  if (platform === "linux") {
    const directory = join(home, ".config", "systemd", "user");
    return { kind: "systemd", files: [
      { path: join(directory, `${CHAT_NAME}.service`), content: [GENERATED, "[Unit]", t("Description=Nilo escucha tus chats"), "", "[Service]", "Type=exec",
        `Environment=${systemdQuote(`NILO_HOME=${niloHome}`)}`, ...(path ? [`Environment=${systemdQuote(`PATH=${path}`)}`] : []),
        `ExecStart=${[node, cli].map(systemdQuote).join(" ")} chat:listen`, ""].join("\n") },
      { path: join(directory, `${CHAT_NAME}.timer`), content: [GENERATED, "[Unit]", t("Description=Que siempre haya quien escuche los chats de Nilo"), "", "[Timer]", "OnCalendar=*:0/1", "AccuracySec=5s",
        `Unit=${CHAT_NAME}.service`, "", "[Install]", "WantedBy=timers.target", ""].join("\n") }],
      // Reponerlo no corta al que escucha: `start` sobre uno vivo no hace nada.
      enable: [["systemctl", ["--user", "daemon-reload"]], ["systemctl", ["--user", "enable", "--now", `${CHAT_NAME}.timer`]], ["systemctl", ["--user", "start", "--no-block", `${CHAT_NAME}.service`]]],
      disable: [["systemctl", ["--user", "disable", "--now", `${CHAT_NAME}.timer`]], ["systemctl", ["--user", "stop", `${CHAT_NAME}.service`]]], after_remove: [["systemctl", ["--user", "daemon-reload"]]] };
  }
  if (platform === "darwin") {
    const file = { path: join(home, "Library", "LaunchAgents", `${LAUNCHD_CHAT}.plist`), content: ['<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">', `<!-- ${GENERATED.slice(2)} -->`, '<plist version="1.0">', "<dict>",
      `  <key>Label</key><string>${LAUNCHD_CHAT}</string>`, "  <key>ProgramArguments</key>", "  <array>", ...[node, cli, "chat:listen"].map((value) => `    <string>${xml(value)}</string>`), "  </array>",
      "  <key>EnvironmentVariables</key>", "  <dict>", `    <key>NILO_HOME</key><string>${xml(niloHome)}</string>`, ...(path ? [`    <key>PATH</key><string>${xml(path)}</string>`] : []), "  </dict>",
      "  <key>StartInterval</key><integer>60</integer>", "  <key>RunAtLoad</key><true/>", "</dict>", "</plist>", ""].join("\n") };
    // Uno ya cargado no relee su fichero: se descarga antes, y que no lo estuviera no es un fallo.
    return { kind: "launchd", files: [file], prepare: [["launchctl", ["unload", file.path]]], enable: [["launchctl", ["load", "-w", file.path]], ["launchctl", ["kickstart", `gui/${uid}/${LAUNCHD_CHAT}`]]],
      disable: [["launchctl", ["unload", "-w", file.path]]], after_remove: [] };
  }
  if (platform === "win32") {
    const file = { path: join(niloHome, "chat-task.xml"), encoding: "utf16le", content: `\ufeff${['<?xml version="1.0" encoding="UTF-16"?>',
      '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">', t("  <RegistrationInfo><Description>Nilo escucha tus chats</Description></RegistrationInfo>"),
      "  <Triggers><TimeTrigger><Repetition><Interval>PT1M</Interval></Repetition><StartBoundary>2026-01-01T00:00:00</StartBoundary><Enabled>true</Enabled></TimeTrigger></Triggers>",
      "  <Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>",
      "    <StartWhenAvailable>true</StartWhenAvailable><Hidden>true</Hidden><ExecutionTimeLimit>PT0S</ExecutionTimeLimit></Settings>",
      `  <Actions><Exec><Command>${xml(`${systemRoot}\\System32\\conhost.exe`)}</Command><Arguments>${xml(`--headless "${node}" "${cli}" chat:listen`)}</Arguments></Exec></Actions>`, "</Task>", ""].join("\r\n")}` };
    return { kind: "schtasks", files: [file], query: ["schtasks", ["/Query", "/TN", WINDOWS_CHAT]],
      enable: [["schtasks", ["/Create", "/TN", WINDOWS_CHAT, "/XML", file.path, "/F"]], ["schtasks", ["/Run", "/TN", WINDOWS_CHAT]]],
      disable: [["schtasks", ["/End", "/TN", WINDOWS_CHAT]], ["schtasks", ["/Delete", "/TN", WINDOWS_CHAT, "/F"]]], after_remove: [] };
  }
  throw new Error(t`AUTONOMY-PLATFORM-UNSUPPORTED: no hay temporizador de Nilo para ${platform} (systemd en Linux, launchd en macOS, Programador de tareas en Windows)`);
}

/**
 * El fichero que ocupa el sitio de uno de Nilo sin ser suyo, o null (1.7.5). El nombre de un servicio es de todo el
 * sistema: otro programa puede usar el mismo, y no se pisa, ni se para, ni cuenta como el de Nilo.
 */
async function foreignFile(timer) {
  for (const file of timer.files.filter((entry) => entry.content.includes(OWN_MARK))) {
    if (await exists(file.path) && !(await readFile(file.path, "utf8")).includes(OWN_MARK)) return file.path;
  }
  return null;
}

/** Escribe el timer y lo activa. Reinstalar reescribe los mismos ficheros y la misma tarea: no duplica. */
export async function installTimer(timer, { run = systemRun, cli = cliEntry() } = {}) {
  // Uno que arrancara la copia de npx se quedaría sin programa al limpiarse su caché, sin decir nada.
  if (temporaryCopy(cli)) throw new Error(t("AUTONOMY-TIMER-TEMPORARY: esta copia de Nilo es temporal (npx) y dejaría de arrancar. Instálalo con npm install -g nilo-cli y repite con la orden nilo"));
  const foreign = await foreignFile(timer);
  if (foreign) throw new Error(t`AUTONOMY-TIMER-TAKEN: ${foreign} es de otro programa y no lo he tocado: cámbiale el nombre y repite`);
  // El que se reprograma desde dentro de su propio trabajo se deja como está si ya existe (macOS, MC7).
  if (timer.files.some((file) => file.keep) && (await Promise.all(timer.files.map((file) => exists(file.path)))).every(Boolean)) return [];
  for (const file of timer.files) {
    await mkdir(dirname(file.path), { recursive: true });
    await writeFile(file.path, file.content, file.encoding ?? "utf8");
  }
  for (const [command, args] of timer.prepare ?? []) run(command, args);
  const commands = [];
  for (const [command, args] of timer.enable) {
    const result = run(command, args);
    commands.push({ command: [command, ...args].join(" "), code: result.code });
    if (result.code !== 0) {
      throw new Error(t`AUTONOMY-TIMER-FAILED: \`${[command, ...args].join(" ")}\` salió con ${result.code}: ${String(result.stderr || result.stdout).trim().slice(0, 300)}`);
    }
  }
  return commands;
}

/** Desactiva el timer y borra sus ficheros: la máquina queda como estaba antes de instalarlo. */
export async function uninstallTimer(timer, { run = systemRun } = {}) {
  if (await foreignFile(timer)) return [];
  const commands = [];
  for (const [command, args] of timer.disable) commands.push({ command: [command, ...args].join(" "), code: run(command, args).code });
  for (const file of timer.files) await rm(file.path, { force: true });
  for (const [command, args] of timer.after_remove) commands.push({ command: [command, ...args].join(" "), code: run(command, args).code });
  return commands;
}

/** ¿Está instalado? Sus ficheros, o la tarea en Windows. */
export async function timerInstalled(timer, { run = systemRun } = {}) {
  if (timer.query) return run(timer.query[0], timer.query[1]).code === 0;
  return !(await foreignFile(timer)) && (await Promise.all(timer.files.map((file) => exists(file.path)))).every(Boolean);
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
  throw new Error(t(p`AUTONOMY-LINGER: el timer de usuario no corre sin una sesión iniciada y el sistema no dejó activar el linger de ${user}`,
    p`${String(enabled.stderr || enabled.stdout).trim() ? ` (${String(enabled.stderr || enabled.stdout).trim().slice(0, 200)})` : ""}; actívalo con: sudo loginctl enable-linger ${user}`));
}
