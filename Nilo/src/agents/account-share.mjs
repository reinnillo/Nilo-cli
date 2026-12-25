import { admissionCapacity } from "#agents/admission";
import { listDelegations } from "#agents/delegation-store";
import { providerPause } from "#agents/external-providers";
import { DEFAULT_ACCOUNT, canonicalAccount, parseAccount, principalAccount, readRegistry, sessionAccount, sharedAccounts } from "#autonomy/machine";
import { t } from "#core/texts";
import { readAccountLimits } from "#runtime/account-limits";
import { readUsage, usageAccount } from "#runtime/usage-ledger";
import { totalTokens } from "#runtime/usage-formats";

/**
 * El reparto entre las cuentas que ofreció el propietario (CU2, 1.7.4): con
 * `nilo account:share` dice una vez cuáles entran, y aquí se ordenan para cada
 * agente. Quién va delante lo decide el margen de cada una, no un turno: una
 * revisión pequeña y una unit de tres horas no gastan lo mismo.
 *
 * Aquí sólo se ordena. Si una cuenta puede trabajar ahora lo sigue diciendo el
 * recorrido de `#agents/role-executor`, igual que con una lista escrita a mano.
 */

const HOUR = 3_600_000;
/** Lo que se mira de lo ya gastado cuando falta alguna lectura de cupo. */
const MEASURED_DAYS = 7;
/** A una ventana a punto de renovarse se le cuenta al menos esta parte de su duración: cerca de cero el margen se dispararía. */
const LEAST_LEFT = 0.05;

/**
 * El margen de una cuenta: en su ventana más apretada, la parte del cupo que le
 * queda entre la parte del tiempo que falta para que se renueve. 1 es ir justo; con
 * más de 1 sobra cupo. Null si no hay lectura. Medirlo en partes de cada ventana
 * es lo que deja comparar una de cinco horas con una semanal.
 */
export function accountMargin(limits, now = Date.now()) {
  const windows = (limits?.windows ?? []).filter((window) => window.minutes > 0 && (window.renewed || Number.isFinite(window.used_percent))).map((window) => {
    const until = Date.parse(window.resets_at ?? "") - now;
    const left = window.renewed || Number.isNaN(until) ? 1 : Math.min(1, Math.max(LEAST_LEFT, until / (window.minutes * 60_000)));
    const free = window.renewed ? 1 : Math.max(0, 1 - window.used_percent / 100);
    return { minutes: window.minutes, free, hours: window.renewed || Number.isNaN(until) ? null : Math.max(0, until / HOUR), margin: free / left };
  });
  return windows.sort((left, right) => left.margin - right.margin)[0] ?? null;
}

/**
 * Las cuentas en el orden en que deben trabajar. Cada una trae `{ key, limits,
 * live, spent, full }`: su lectura de cupo, los agentes que ya tiene, lo que Nilo le
 * ha medido y si no le caben más. Pura: con lo mismo, lo mismo. Con un empate gana
 * la que el propietario nombró antes.
 */
export function rankAccounts(accounts, now = Date.now()) {
  const measured = accounts.map((account) => ({ ...account, tight: accountMargin(account.limits, now) }));
  // Un porcentaje y unos tokens no se comparan: si a una le falta la lectura, se comparan todas por lo gastado.
  const byLimits = measured.every((account) => account.tight);
  const score = (account) => (byLimits ? account.tight.margin / (account.live + 1) : 1 / ((account.spent + 1) * (account.live + 1)));
  const last = (account) => (account.tight?.free === 0 ? 2 : account.full ? 1 : 0);
  return { by: byLimits ? "limits" : "spent",
    accounts: measured.map((account) => ({ ...account, score: score(account) })).sort((left, right) => last(left) - last(right) || right.score - left.score) };
}

const span = (hours) => (hours === null ? "" : hours < 1 ? t(", que vuelve en menos de una hora") : hours < 48 ? t`, que vuelve en ${Math.round(hours)} h` : t`, que vuelve en ${Math.round(hours / 24)} días`);
const windowName = (minutes) => (minutes === 300 ? t("sus 5 horas") : minutes === 10_080 ? t("su semana") : t`su ventana de ${Math.round(minutes / 60)} h`);
const busy = (live) => (live ? t` y ${live === 1 ? t("1 agente en marcha") : t`${live} agentes en marcha`}` : "");
const millions = (tokens) => `${(tokens / 1_000_000).toFixed(1).replace(".", ",")} M`;

/** El porqué del orden, con los números que lo decidieron: lo que guarda cada delegación. Va en cada `next`, así que nombra a la elegida y a la siguiente. */
export function shareWhy({ by, accounts }) {
  if (by === "limits") {
    return accounts.slice(0, 2).map(({ key, tight, live }) => t`a ${key} le queda el ${Math.round(tight.free * 100)} % de ${windowName(tight.minutes)}${span(tight.hours)}${busy(live)}`).join("; ");
  }
  const missing = accounts.filter((account) => !account.tight).map((account) => account.key).join(", ");
  return t`falta la lectura del cupo de ${missing}, así que se compara lo gastado en ${MEASURED_DAYS} días: ${accounts.slice(0, 2).map(({ key, spent, live }) => t`${key}, ${millions(spent)} de tokens${busy(live)}`).join("; ")}`;
}

/** Lo que Nilo ha medido en este proyecto por cuenta, en los últimos días. */
async function measuredTokens(root, registry, now) {
  const spent = new Map();
  for (const entry of await readUsage(root, { since: new Date(now - MEASURED_DAYS * 24 * HOUR).toISOString() })) {
    if (!entry.account) continue;
    const key = canonicalAccount(registry, usageAccount(entry));
    spent.set(key, (spent.get(key) ?? 0) + (totalTokens(entry.tokens) ?? 0));
  }
  return spent;
}

/** La cuenta donde ya trabajó este rol lo mismo, o null: ahí se puede reanudar en vez de empezar de cero. */
async function previousAccount(root, { role, unit, block }) {
  if (!unit && !block) return null;
  const last = (await listDelegations(root, { includeArchived: false })).filter((delegation) => delegation.to_role === role && delegation.executor?.account
    && (unit ? delegation.work_item_id === unit : delegation.block === block))
    .sort((left, right) => String(left.prepared_at).localeCompare(String(right.prepared_at))).at(-1);
  return last ? `${last.executor.provider}:${last.executor.account}` : null;
}

/**
 * El reparto para un agente, o null si el propietario no lo activó: `{ accounts,
 * mine, why }`, con las cuentas en orden y la de la sesión que delega (`mine`, null si
 * no consta o no hay sesión). `capacity` y `reserved` son lo que ya midió quien
 * pregunta y lo que ya propone: así un lote se reparte entero.
 */
export async function accountShare(root, { role, principal, unit = null, block = null, detached = false, now = Date.now(), env = process.env, capacity = null, reserved = null }) {
  const registry = await readRegistry(env).catch(() => null);
  const offered = sharedAccounts(registry);
  if (!offered.length) return null;
  const own = detached ? null : await sessionAccount(principal, env);
  const mine = own ? canonicalAccount(registry, `${principal}:${own}`) : null;
  // La conversación gasta también: es un agente vivo de su cuenta, o de la principal si no consta cuál es la suya.
  const talking = detached ? null : mine ?? canonicalAccount(registry, `${principal}:${principalAccount(registry, principal) ?? DEFAULT_ACCOUNT}`);
  const [limits, measure, previous] = await Promise.all([readAccountLimits({ env, now: new Date(now) }), capacity ? capacity() : admissionCapacity(root, now, { unattended: false }),
    previousAccount(root, { role, unit, block })]);
  const readings = new Map([...limits].filter(([, entry]) => entry.limits).map(([key, entry]) => [canonicalAccount(registry, key), entry.limits]));
  const spent = offered.every((key) => accountMargin(readings.get(key), now)) ? new Map() : await measuredTokens(root, registry, now);
  const accounts = offered.map((key) => {
    const { provider, name } = parseAccount(key);
    const external = measure.external[provider] ?? { limit: 0, live: [] };
    const runs = external.live.filter((run) => canonicalAccount(registry, `${provider}:${run.account ?? name}`) === key).length + (reserved?.accounts?.[key] ?? 0);
    const subagents = key === mine ? (measure.subagents[provider]?.live.length ?? 0) + (reserved?.subagents ?? 0) : 0;
    const limit = key === mine ? measure.subagents[provider]?.limit ?? 0 : external.limit;
    return { key, limits: readings.get(key) ?? null, spent: spent.get(key) ?? 0, live: runs + subagents + (key === talking ? 1 : 0),
      full: limit > 0 && (key === mine ? subagents : runs) >= limit };
  });
  const ranked = rankAccounts(accounts, now);
  // Con una cuenta agotada, las condiciones de OpenAI no dejan seguir en otra del mismo dueño: ese proveedor espera entero.
  const exhausted = new Set();
  for (const { key, tight } of ranked.accounts) {
    const { provider, name } = parseAccount(key);
    if (provider !== "claude" && (tight?.free === 0 || (await providerPause(root, provider, { now, account: name, env }))?.reason === "EXHAUSTED")) exhausted.add(key);
  }
  const barred = (key) => !exhausted.has(key) && [...exhausted].some((spentKey) => parseAccount(spentKey).provider === parseAccount(key).provider);
  const allowed = ranked.accounts.filter(({ key }) => !barred(key));
  const kept = previous ? allowed.find(({ key, tight }) => key === canonicalAccount(registry, previous) && tight?.free !== 0) : null;
  return { mine, accounts: [...(kept ? [kept] : []), ...allowed.filter((account) => account !== kept)].map(({ key }) => key),
    why: `${kept ? t`ya trabajó esto en ${kept.key}, y ahí puede seguir donde lo dejó` : shareWhy({ ...ranked, accounts: allowed })}` };
}
