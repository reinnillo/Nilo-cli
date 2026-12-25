import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { systemRun } from "#core/system";
import { either, t } from "#core/texts";

/**
 * Lo que una PC dice de sí misma antes de trabajar sola (W1, 21.6.0): cuántos
 * minutos lleva sin que nadie la toque y si está enchufada. El propietario
 * decidió que en una PC sólo se trabaja inactiva y con corriente; en un
 * servidor no se pregunta (no tiene escritorio que medir).
 *
 * Cada sistema lo lee distinto. Lo que no se puede leer es `null`, y `wake` lo
 * trata como «no»: sin saber que está inactiva, no lanza.
 */

const WINDOWS_PROBE = `Add-Type -TypeDefinition @"
using System; using System.Runtime.InteropServices;
public static class NiloIdle {
  [StructLayout(LayoutKind.Sequential)] struct Info { public uint cbSize; public uint dwTime; }
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref Info info);
  public static long Ms() { Info info = new Info(); info.cbSize = (uint)Marshal.SizeOf(info); if (!GetLastInputInfo(ref info)) return -1; return (long)((uint)Environment.TickCount - info.dwTime); }
}
"@
$battery = @(Get-CimInstance Win32_Battery -ErrorAction SilentlyContinue)
$ac = if ($battery.Count -eq 0) { $true } else { @($battery | Where-Object { $_.BatteryStatus -in 2,6,7,8,9 }).Count -gt 0 }
[pscustomobject]@{ idle_ms = [NiloIdle]::Ms(); on_ac = $ac } | ConvertTo-Json -Compress`;

/** La salida de la sonda de Windows: `{ idle_ms, on_ac }`. */
export function parseWindowsProbe(stdout) {
  try {
    const value = JSON.parse(String(stdout).trim());
    return { idle_minutes: Number.isFinite(value.idle_ms) && value.idle_ms >= 0 ? Math.floor(value.idle_ms / 60_000) : null,
      on_ac: typeof value.on_ac === "boolean" ? value.on_ac : null };
  } catch { return { idle_minutes: null, on_ac: null }; }
}

/** `ioreg -c IOHIDSystem` da `HIDIdleTime` en nanosegundos; `pmset -g batt`, de dónde sale la corriente. */
export function parseMacProbe(ioreg, pmset) {
  const idle = /"HIDIdleTime"\s*=\s*(\d+)/.exec(String(ioreg));
  const source = /Now drawing from '([^']+)'/.exec(String(pmset));
  return { idle_minutes: idle ? Math.floor(Number(idle[1]) / 60e9) : null,
    on_ac: source ? source[1] === "AC Power" : null };
}

/**
 * En Linux: la inactividad la da `xprintidle` (milisegundos) en una sesión
 * gráfica; la corriente, `/sys/class/power_supply`: una fuente `Mains` en línea,
 * o ninguna batería (un sobremesa).
 */
export function parseLinuxProbe(xprintidle, supplies) {
  const idle = /^\s*(\d+)\s*$/.exec(String(xprintidle ?? ""));
  const mains = supplies.filter((supply) => supply.type === "Mains");
  const batteries = supplies.filter((supply) => supply.type === "Battery");
  const onAc = mains.length ? mains.some((supply) => supply.online === "1") : batteries.length ? false : true;
  return { idle_minutes: idle ? Math.floor(Number(idle[1]) / 60_000) : null, on_ac: onAc };
}

async function linuxSupplies(base = "/sys/class/power_supply") {
  const names = await readdir(base).catch(() => []);
  return Promise.all(names.map(async (name) => ({ name,
    type: (await readFile(join(base, name, "type"), "utf8").catch(() => "")).trim(),
    online: (await readFile(join(base, name, "online"), "utf8").catch(() => "")).trim() })));
}

/** La sonda de esta máquina. */
export async function probeMachine({ platform = process.platform, run = systemRun } = {}) {
  if (platform === "win32") {
    const result = run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_PROBE]);
    return result.code === 0 ? parseWindowsProbe(result.stdout) : { idle_minutes: null, on_ac: null };
  }
  if (platform === "darwin") {
    return parseMacProbe(run("ioreg", ["-c", "IOHIDSystem"]).stdout, run("pmset", ["-g", "batt"]).stdout);
  }
  const idle = run("xprintidle", []);
  return parseLinuxProbe(idle.code === 0 ? idle.stdout : null, await linuxSupplies());
}

/**
 * Qué es la máquina (I1, 22.7.0), sobre lo observado: Windows y macOS son
 * `pc`; un Linux con batería o con sesión gráfica es `pc`, y si no, `server`.
 * Devuelve el tipo y por qué, para que la propuesta lo diga y el propietario lo
 * corrija si se equivoca.
 */
export function detectMachineType({ platform, supplies = [], env = {} }) {
  if (platform === "win32" || platform === "darwin") return { type: "pc", why: t`${either(platform === "win32", "Windows", "macOS")}: una PC de escritorio o portátil` };
  if (supplies.some((supply) => supply.type === "Battery")) return { type: "pc", why: t("Linux con batería: un portátil") };
  if (env.DISPLAY || env.WAYLAND_DISPLAY || ["x11", "wayland"].includes(env.XDG_SESSION_TYPE)) return { type: "pc", why: t("Linux con sesión gráfica") };
  return { type: "server", why: t("Linux sin batería ni sesión gráfica: un servidor") };
}

/** El tipo de esta máquina, observado. */
export async function observeMachineType({ platform = process.platform, env = process.env } = {}) {
  return detectMachineType({ platform, supplies: platform === "linux" ? await linuxSupplies() : [], env });
}
