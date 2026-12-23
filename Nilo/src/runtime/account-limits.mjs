import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { exists } from "#core/paths";
import { machinePaths } from "#autonomy/machine";

/**
 * Cuánto cupo lleva gastado cada cuenta (MC5, 1.7.3): la última lectura que dio
 * su proveedor, con su hora. La da Claude Code a la barra de estado y Codex a su
 * registro de sesión; hasta 1.7.2 las dos se tiraban.
 *
 * El cupo es de la cuenta y no de un proyecto, así que vive en `NILO_HOME`. Nunca
 * se estima: sin lectura no hay dato, y una ventana que ya se renovó desde que se
 * leyó lo dice en vez de enseñar un porcentaje viejo.
 */

const directory = (env) => join(machinePaths(env).home, "limits");
const FILE = /^([a-z]+)@([A-Za-z0-9._-]+)\.json$/;
/** Una lectura igual se vuelve a guardar sólo para refrescar su hora, y la barra se repinta cada pocos segundos. */
const REFRESH_MS = 5 * 60_000;

/** Guarda la última lectura de una cuenta. Sin cuenta conocida no se sabe de quién es, y no se guarda. */
export async function recordAccountLimits({ provider, account, windows }, { env = process.env, now = new Date() } = {}) {
  if (!account || !windows?.length) return null;
  const path = join(directory(env), `${provider}@${account}.json`);
  const previous = (await exists(path)) ? await readJson(path).catch(() => null) : null;
  if (previous && JSON.stringify(previous.windows) === JSON.stringify(windows) && now.getTime() - Date.parse(previous.at) < REFRESH_MS) return previous;
  await mkdir(directory(env), { recursive: true });
  const reading = { schema_version: "1.0.0", provider, account, at: now.toISOString(), windows };
  await writeJsonAtomic(path, reading);
  return reading;
}

/** Lo más gastado de las ventanas vigentes de una cuenta, en tanto por ciento, o null sin lectura: lo que decide si se ahorra (PF2, 1.7.3). */
export async function accountUsedPercent(provider, account, options = {}) {
  const used = ((await readAccountLimits(options)).get(`${provider}:${account}`)?.windows ?? []).map((window) => window.used_percent).filter(Number.isFinite);
  return used.length ? Math.max(...used) : null;
}

/** La última lectura de cada cuenta de la máquina: `proveedor:nombre` → `{ at, windows }`. Una ventana ya renovada no lleva porcentaje. */
export async function readAccountLimits({ env = process.env, now = new Date() } = {}) {
  const limits = new Map();
  for (const name of (await exists(directory(env))) ? (await readdir(directory(env))).sort() : []) {
    const [, provider, account] = FILE.exec(name) ?? [];
    const reading = provider ? await readJson(join(directory(env), name)).catch(() => null) : null;
    if (!Array.isArray(reading?.windows)) continue;
    limits.set(`${provider}:${account}`, { at: reading.at, windows: reading.windows.map((window) => {
      const renewed = Boolean(window.resets_at) && Date.parse(window.resets_at) <= now.getTime();
      return { minutes: window.minutes, used_percent: renewed ? null : window.used_percent, resets_at: window.resets_at ?? null, renewed };
    }) });
  }
  return limits;
}
