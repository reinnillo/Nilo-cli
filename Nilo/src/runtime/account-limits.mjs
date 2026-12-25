import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { exists } from "#core/paths";
import { machinePaths } from "#autonomy/machine";
import { t } from "#core/texts";

/**
 * Cuánto cupo lleva gastado cada cuenta (MC5, 1.7.3): la última lectura que dio
 * su proveedor, con su hora y de dónde salió. La da Claude Code a la barra de estado
 * y Codex a su registro de sesión; hasta 1.7.2 las dos se tiraban. Donde no hay barra
 * (VS Code, un agente en otra cuenta) nadie la daba, y desde 1.7.4 (CU1) un comando se
 * la pide a la cuenta (`#agents/account-quota`). La que no contesta lo dice.
 *
 * El cupo es de la cuenta y no de un proyecto, así que vive en `NILO_HOME`. Nunca
 * se estima: sin lectura no hay dato, y una ventana que ya se renovó desde que se
 * leyó lo dice en vez de enseñar un porcentaje viejo.
 */

/** De dónde sale una lectura, con las palabras que ve el propietario. */
export const LIMIT_SOURCES = Object.freeze({ statusline: t("la barra de estado"), asked: t("preguntado a la cuenta"), "session-log": t("el registro de la sesión") });

const directory = (env) => join(machinePaths(env).home, "limits");
const limitsPath = (provider, account, env) => join(directory(env), `${provider}@${account}.json`);
const FILE = /^([a-z]+)@([A-Za-z0-9._-]+)\.json$/;
/** Una lectura igual se vuelve a guardar sólo para refrescar su hora, y la barra se repinta cada pocos segundos. */
const REFRESH_MS = 5 * 60_000;
/** Cuánto vale una lectura antes de volver a preguntar, y cuánto se deja tranquila a la cuenta que no contestó. */
const ASK_AFTER_MS = 10 * 60_000;
const RETRY_AFTER_MS = 30 * 60_000;
/** La que gastó al preguntar no se repite cada media hora. */
const SPENT_RETRY_MS = 24 * 60 * 60_000;

const saved = async (provider, account, env) => {
  const path = limitsPath(provider, account, env);
  return (await exists(path)) ? readJson(path).catch(() => null) : null;
};

/** Guarda la última lectura de una cuenta. Sin cuenta conocida no se sabe de quién es, y no se guarda. */
export async function recordAccountLimits({ provider, account, windows, source }, { env = process.env, now = new Date() } = {}) {
  if (!account || !windows?.length) return null;
  const previous = await saved(provider, account, env);
  if (previous && !previous.problem && previous.source === source && JSON.stringify(previous.windows) === JSON.stringify(windows)
    && now.getTime() - Date.parse(previous.at) < REFRESH_MS) return previous;
  await mkdir(directory(env), { recursive: true });
  const reading = { schema_version: "1.0.0", provider, account, at: now.toISOString(), source, windows };
  await writeJsonAtomic(limitsPath(provider, account, env), reading);
  return reading;
}

/** Anota que la cuenta no dio su cupo y por qué, sin perder la última lectura que hubiera. */
export async function recordLimitsProblem({ provider, account, why, spent = false }, { env = process.env, now = new Date() } = {}) {
  const previous = await saved(provider, account, env);
  await mkdir(directory(env), { recursive: true });
  const problem = { at: now.toISOString(), why, retry_at: new Date(now.getTime() + (spent ? SPENT_RETRY_MS : RETRY_AFTER_MS)).toISOString() };
  await writeJsonAtomic(limitsPath(provider, account, env), { schema_version: "1.0.0", provider, account, at: null, windows: [], ...previous, problem });
  return problem;
}

/** ¿Toca preguntarle a la cuenta? No, si su lectura es reciente o si hace poco no contestó. */
export async function limitsDue(provider, account, { env = process.env, now = new Date() } = {}) {
  const previous = await saved(provider, account, env);
  if (previous?.problem && Date.parse(previous.problem.retry_at) > now.getTime()) return false;
  return !(now.getTime() - Date.parse(previous?.at ?? "") < ASK_AFTER_MS);
}

/** Lo más gastado de las ventanas vigentes de una cuenta, en tanto por ciento, o null sin lectura: lo que decide si se ahorra (PF2, 1.7.3). */
export async function accountUsedPercent(provider, account, options = {}) {
  const used = ((await readAccountLimits(options)).get(`${provider}:${account}`)?.limits?.windows ?? []).map((window) => window.used_percent).filter(Number.isFinite);
  return used.length ? Math.max(...used) : null;
}

/**
 * Lo que se sabe del cupo de cada cuenta de la máquina: `proveedor:nombre` → `{ limits, limits_problem? }`. `limits` es su
 * última lectura (`{ at, source, windows }`) o null; una ventana ya renovada no lleva porcentaje. `limits_problem` es
 * por qué no contestó la última vez que se le preguntó.
 */
export async function readAccountLimits({ env = process.env, now = new Date() } = {}) {
  const limits = new Map();
  for (const name of (await exists(directory(env))) ? (await readdir(directory(env))).sort() : []) {
    const [, provider, account] = FILE.exec(name) ?? [];
    const reading = provider ? await saved(provider, account, env) : null;
    if (!Array.isArray(reading?.windows)) continue;
    limits.set(`${provider}:${account}`, { limits: reading.windows.length ? { at: reading.at, ...(reading.source ? { source: reading.source } : {}), windows: reading.windows.map((window) => {
      const renewed = Boolean(window.resets_at) && Date.parse(window.resets_at) <= now.getTime();
      return { minutes: window.minutes, used_percent: renewed ? null : window.used_percent, resets_at: window.resets_at ?? null, renewed };
    }) } : null, ...(reading.problem ? { limits_problem: { at: reading.problem.at, why: reading.problem.why } } : {}) });
  }
  return limits;
}
