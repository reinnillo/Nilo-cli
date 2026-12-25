import { spawn } from "node:child_process";
import { readFileSync, readdirSync, readlinkSync } from "node:fs";
import { basename } from "node:path";
import { systemRun } from "#core/system";
import { t } from "#core/texts";

/**
 * La tabla de procesos del sistema (RC1, 1.8.0): quién es un proceso, más allá
 * de su número, que se reutiliza, y qué dejó vivo un comando al terminar. Sólo
 * lee; terminar es de `#core/processes`.
 *
 * Cada sistema lo sabe a su manera. En Linux, `/proc` trae el grupo, la hora de
 * arranque y el entorno, así que lo que lanzó un comando se reconoce por su marca
 * (`RUN_MARK`) aunque se haya separado. En macOS, por su grupo. En Windows, por el
 * pid de quien lo arrancó y la hora: lo arrancado por un pid mientras ese comando
 * lo tenía es suyo. Un hijo cuyo padre intermedio ya terminó no se puede atribuir
 * así, y sólo se reconoce si su línea de comandos nombra el árbol temporal.
 */

/** La variable con que un comando y todo lo que arranca se reconocen. Lleva también las marcas de quien lo contiene. */
export const RUN_MARK = "NILO_RUN_MARK";

/** El entorno de lo que Nilo separa a propósito para que siga vivo: sin marca, nadie lo cierra con quien lo lanzó. */
export function detachedEnvironment(env = process.env) {
  const { [RUN_MARK]: _mark, ...rest } = env;
  return rest;
}

const windows = process.platform === "win32";
const linux = process.platform === "linux";
const GONE = new Set(["ENOENT", "ESRCH", "EACCES", "EPERM"]);

function procFile(pid, name) {
  try { return readFileSync(`/proc/${pid}/${name}`, "latin1"); }
  catch (error) { if (GONE.has(error.code)) return null; throw error; }
}

/** Lo que dice `/proc/<pid>/stat`: el nombre va entre paréntesis y puede llevar espacios. */
function procStat(pid) {
  const text = procFile(pid, "stat");
  if (!text) return null;
  const close = text.lastIndexOf(")");
  const fields = text.slice(close + 2).split(" ");
  return { pid: Number(pid), name: text.slice(text.indexOf("(") + 1, close), state: fields[0], ppid: Number(fields[1]), group: Number(fields[2]), start: fields[19] };
}

export function pidExists(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; }
}

let boot;
/**
 * Quién es `pid`: un texto que cambia si el sistema reutiliza el número. `null`
 * si no existe o el sistema no lo dice sin preguntar a otro programa (Windows).
 */
export function processIdentity(pid) {
  if (linux) {
    const stat = procStat(pid);
    boot ??= readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    return stat && stat.state !== "Z" ? `${boot}:${stat.start}` : null;
  }
  if (windows) return null;
  const { code, stdout } = systemRun("ps", ["-o", "lstart=", "-p", String(pid)], { env: { PATH: process.env.PATH, LC_ALL: "C" } });
  return code === 0 && stdout.trim() ? stdout.trim() : null;
}

/** Lo que tarda un tick del reloj con que `/proc` cuenta el arranque: 100 por segundo en todos los Linux que corre Node. */
const TICKS_PER_SECOND = 100;

/** El proveedor cuyo programa es este proceso (`claude`, `codex`), o `null`: por su nombre o por el paquete que corre, no por lo que nombre después. */
export function agentProgram({ name, argv = [] }) {
  const words = [name, ...argv.slice(0, 2)].map((word) => (word ?? "").replaceAll("\\", "/"));
  // La aplicación de escritorio de Claude se llama igual y no es un agente: los suyos corren desde `claude-code/`.
  if (words.some((word) => /\/(AnthropicClaude|WindowsApps\/Claude_[^/]*)\//i.test(word) && !/\/claude-code\//.test(word))) return null;
  const is = (provider) => words.some((word) => new RegExp(`^${provider}(\\.js|\\.exe)?$`, "i").test(basename(word)));
  if (is("claude") || words.some((word) => /\/claude-code\//.test(word))) return "claude";
  return is("codex") || words.some((word) => /\/@openai\/codex\//.test(word)) ? "codex" : null;
}

/** Quién arrancó `pid`, quién a ése, y así hasta arriba. Sólo en Linux; fuera, vacío. */
export function ancestors(pid) {
  const found = [];
  for (let stat = linux ? procStat(pid) : null; stat && stat.ppid > 0; stat = found.at(-1)) {
    const parent = procStat(stat.ppid);
    if (!parent) break;
    found.push({ ...parent, argv: procArguments(parent.pid) });
  }
  return found;
}

const procArguments = (pid) => (procFile(pid, "cmdline") ?? "").split("\0").filter(Boolean).map((entry) => Buffer.from(entry, "latin1").toString("utf8"));

/**
 * Los procesos vivos de este usuario (RC3, 1.8.0), cada uno con su padre, su
 * programa y las variables de `names` con que arrancó; `null` donde el sistema no
 * deja leer el entorno de otro proceso (Windows) o no está comprobado (macOS).
 */
export function userProcesses(names) {
  if (!linux) return null;
  const uptime = Number(readFileSync("/proc/uptime", "utf8").split(" ")[0]);
  const found = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
    const stat = procStat(name);
    const environment = stat && stat.state !== "Z" ? procFile(name, "environ") : null;
    if (environment === null) continue;
    const env = {};
    for (const entry of environment.split("\0")) {
      const at = entry.indexOf("=");
      if (names.includes(entry.slice(0, at))) env[entry.slice(0, at)] = entry.slice(at + 1);
    }
    found.push({ pid: stat.pid, ppid: stat.ppid, name: stat.name, identity: processIdentity(stat.pid), argv: procArguments(name), env,
      age_seconds: Math.max(0, Math.round(uptime - Number(stat.start) / TICKS_PER_SECOND)) });
  }
  return found;
}

/** De un proceso de Linux, lo que cuesta mirar: su memoria, su carpeta y los puertos TCP que escucha. */
export function processDetail(pid) {
  const rss = /^VmRSS:\s+(\d+) kB/m.exec(procFile(pid, "status") ?? "");
  const link = (path) => { try { return readlinkSync(path); } catch (error) { if (GONE.has(error.code)) return null; throw error; } };
  let descriptors = [];
  try { descriptors = readdirSync(`/proc/${pid}/fd`); } catch (error) { if (!GONE.has(error.code)) throw error; }
  const sockets = new Set(descriptors.map((fd) => /^socket:\[(\d+)\]$/.exec(link(`/proc/${pid}/fd/${fd}`) ?? "")?.[1]).filter(Boolean));
  const ports = new Set();
  if (sockets.size) {
    for (const table of ["net/tcp", "net/tcp6"]) {
      for (const line of (procFile(pid, table) ?? "").split("\n").slice(1)) {
        const fields = line.trim().split(/\s+/);
        if (fields[3] === "0A" && sockets.has(fields[9])) ports.add(parseInt(fields[1].split(":")[1], 16));
      }
    }
  }
  return { memory_mb: rss ? Math.round(Number(rss[1]) / 1024) : 0, cwd: link(`/proc/${pid}/cwd`), ports: [...ports].sort((left, right) => left - right) };
}

/** En Linux, los procesos vivos con esa marca o en ese grupo. */
function linuxFamily({ group, mark }) {
  const found = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
    const stat = procStat(name);
    if (!stat || stat.state === "Z") continue;
    if ((group && stat.group === group) || (mark && procFile(name, "environ")?.split("\0").some((entry) => entry.startsWith(`${RUN_MARK}=`) && entry.slice(RUN_MARK.length + 1).split(",").includes(mark)))) {
      found.push({ pid: stat.pid, name: stat.name });
    }
  }
  return found;
}

function groupFamily(group) {
  if (!group) return [];
  const { stdout } = systemRun("ps", ["-axo", "pid=,pgid=,stat=,comm="], { env: { PATH: process.env.PATH, LC_ALL: "C" } });
  return stdout.split("\n").map((line) => /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line)).filter((match) => match && Number(match[2]) === group && !match[3].startsWith("Z"))
    .map((match) => ({ pid: Number(match[1]), name: match[4].split("/").at(-1) }));
}

/** Lo que imprime una línea por proceso: pid, padre, arranque en milisegundos, memoria en MB, nombre y línea de comandos. */
const WINDOWS_LISTING = "[Console]::OutputEncoding=[Text.Encoding]::UTF8;$null=[Console]::In.ReadLine();"
  + "foreach($p in ([wmisearcher]'Select ProcessId,ParentProcessId,CreationDate,WorkingSetSize,Name,CommandLine from Win32_Process').Get()){"
  + "if($p.CreationDate){$t=[Management.ManagementDateTimeConverter]::ToDateTime($p.CreationDate).ToUniversalTime();"
  + "[Console]::Out.WriteLine(('{0}|{1}|{2}|{3}|{4}|{5}' -f $p.ProcessId,$p.ParentProcessId,[int64]($t-[datetime]'1970-01-01').TotalMilliseconds,[int64]($p.WorkingSetSize/1MB),$p.Name,($p.CommandLine -replace '[\\r\\n]',' ')))}}";

/**
 * El listado de Windows, que cuesta alrededor de un segundo y casi todo es
 * arrancar PowerShell: se arranca con el comando y espera a que termine para
 * mirar. `list()` devuelve los procesos; `cancel()`, si ya no hace falta.
 */
function windowsListing() {
  const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_LISTING], { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
  child.unref(); child.stdout.unref?.(); child.stdin.unref?.();
  let text = "";
  let failure = null;
  child.stdout.setEncoding("utf8").on("data", (chunk) => { text += chunk; });
  child.stdin.on("error", () => {});
  const closed = new Promise((resolve) => { child.once("error", (error) => { failure = error; resolve(null); }); child.once("close", resolve); });
  return {
    async list() {
      child.ref(); child.stdout.ref?.();
      child.stdin.end("\n");
      const code = await closed;
      if (failure || code !== 0) throw new Error(t`PROCESS-LIST-FAILED: no se pudieron listar los procesos: ${failure?.message ?? t`powershell salió ${code}`}`);
      return text.split(/\r?\n/).filter(Boolean).map((line) => {
        const [pid, ppid, start, memory, name, ...rest] = line.split("|");
        const command = rest.join("|");
        return { pid: Number(pid), ppid: Number(ppid), start: Number(start), memory_mb: Number(memory), name, command,
          argv: (command.match(/"[^"]*"|\S+/g) ?? []).map((word) => word.replace(/^"|"$/g, "")) };
      }).filter((entry) => entry.pid !== child.pid);
    },
    cancel() { child.stdin.destroy(); child.kill(); },
  };
}

/** El reloj de quien arranca un proceso y el del sistema no se leen a la vez. */
const CLOCK_MARGIN_MS = 1_500;
/** La consola que Windows pone a un programa: se cierra con él. */
const SYSTEM_CHILD = /^conhost\.exe$/i;

/** De un listado de Windows, lo que arrancó `pid` entre `from` y `to`, lo que arrancó eso a su vez y lo que nombra `tree`. */
export function windowsFamily(processes, { pid, from, to, tree = null }) {
  const needle = tree?.toLowerCase();
  const family = new Map();
  const add = (entry) => { if (!family.has(entry.pid) && entry.pid !== process.pid && !SYSTEM_CHILD.test(entry.name)) { family.set(entry.pid, entry); queue.push(entry); } };
  const queue = [];
  for (const entry of processes) {
    if (entry.pid === pid) continue;
    if (entry.ppid === pid && entry.start >= from - CLOCK_MARGIN_MS && entry.start <= to + CLOCK_MARGIN_MS) add(entry);
    else if (needle && entry.command.toLowerCase().replaceAll("/", "\\").includes(needle)) add(entry);
  }
  for (let entry = queue.shift(); entry; entry = queue.shift()) {
    for (const child of processes) if (child.ppid === entry.pid && child.start >= entry.start) add(child);
  }
  return [...family.values()].map(({ pid: found, name }) => ({ pid: found, name }));
}

/**
 * Quien va a preguntar qué dejó vivo un comando. Se pide al arrancarlo, porque en
 * Windows el listado se prepara entonces; `find()` lo pregunta cuando terminó.
 */
export function familyWatch({ mark, tree = null }) {
  if (!windows) {
    return { find: async ({ pid }) => (linux ? linuxFamily({ group: pid, mark }) : groupFamily(pid)), cancel() {} };
  }
  const listing = windowsListing();
  return { find: async ({ pid, from, to }) => windowsFamily(await listing.list(), { pid, from, to, tree }), cancel: () => listing.cancel() };
}

/** Los procesos de Windows, ahora. */
export async function windowsProcesses() {
  return windowsListing().list();
}
