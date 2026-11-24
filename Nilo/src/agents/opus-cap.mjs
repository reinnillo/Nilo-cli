import { readHarnessConfig } from "#install/install";
import { DEFAULT_CLAIM_TTL_SECONDS, readLiveClaims } from "#work/claims";
import { listDelegations } from "#agents/delegation-store";
import { modelClass } from "#agents/roles";

/**
 * Tope de subagentes Opus vivos a la vez (A3, 20.1.0), en un solo sitio: lo
 * leen `delegation:add`, que rechaza la que lo pasaría, y `next`, que no la
 * propone. En #92 varias delegaciones Opus en paralelo agotaron el límite de la
 * cuenta y cada una esperó al resto.
 *
 * Cuenta el modelo pesado de cada proveedor (Opus en Claude), no el rol: una
 * bajada por riesgo (A1) deja de contar. Qué modelo es pesado lo declara su
 * clase en el catálogo (L1, 22.4.1); uno fuera del catálogo no cuenta.
 *
 * Una sola decisión de admisión (N2, 22.4.1): `admission`. `delegation:add` la
 * toma dentro del candado `control`, antes de escribir la delegación; `next` y
 * el lote la toman en lectura y descuentan lo que ya proponen. Hasta 22.4.0 la
 * comprobación iba fuera del candado y las preparadas no contaban: dos sesiones
 * a la vez (la desatendida y la del propietario) pasaban del tope.
 */

export const DEFAULT_MAX_PARALLEL_OPUS = 4;

/** ¿Es `model` de clase pesada en `provider`? */
export function heavyModel(provider, model) {
  return modelClass(provider, model) === "heavy";
}

/**
 * ¿Retiene todavía su sitio una delegación preparada? Lo que dura un claim
 * (`DEFAULT_CLAIM_TTL_SECONDS`): pasado ese plazo sin confirmarse, la
 * preparación se da por abandonada, deja de contar y `next` propone resolverla.
 */
export function preparationLive(delegation, at = Date.now()) {
  return delegation.status === "PREPARED" && Date.parse(delegation.prepared_at) + DEFAULT_CLAIM_TTL_SECONDS * 1000 > at;
}

/**
 * El tope (`agent_runtime.max_parallel_opus`, 4 por defecto; 0 lo desactiva) y
 * las delegaciones pesadas vivas, una por subagente: las `DISPATCHED` cuyo
 * subagente tiene un claim vigente (el claim vence, así que uno colgado no
 * retiene el tope para siempre) y las `PREPARED` cuya preparación no venció.
 * Sólo lee: se puede medir bajo el candado `control`.
 */
export async function opusCapacity(root, at = Date.now()) {
  const configured = (await readHarnessConfig(root).catch(() => null))?.agent_runtime?.max_parallel_opus;
  const limit = Number.isInteger(configured) && configured >= 0 ? configured : DEFAULT_MAX_PARALLEL_OPUS;
  if (limit === 0) return { limit, live: [], full: false, free: Infinity };
  const holders = new Set((await readLiveClaims(root, at)).map((claim) => claim.owner));
  const live = new Map();
  for (const delegation of await listDelegations(root)) {
    const dispatched = delegation.status === "DISPATCHED" && holders.has(delegation.agent_id);
    if (!dispatched && !preparationLive(delegation, at)) continue;
    if (!heavyModel(delegation.role_profile?.provider ?? "claude", delegation.model)) continue;
    if (live.get(delegation.agent_id)?.status === "DISPATCHED") continue;
    live.set(delegation.agent_id, { agent_id: delegation.agent_id, role: delegation.to_role, target: delegation.block ?? delegation.work_item_id,
      status: delegation.status });
  }
  const entries = [...live.values()].sort((left, right) => left.agent_id.localeCompare(right.agent_id));
  return { limit, live: entries, full: entries.length >= limit, free: Math.max(0, limit - entries.length) };
}

/** Las vivas, como se nombran en un rechazo o en la espera de `next`. */
export function describeLive(capacity) {
  return capacity.live.map((entry) => `${entry.agent_id} (${entry.role} de ${entry.target}${entry.status === "PREPARED" ? ", preparada" : ""})`).join(", ");
}

/**
 * La decisión de admitir otro subagente con `model` en `provider`, sobre una
 * medición del tope. Un modelo que no es pesado entra siempre; volver a delegar
 * al mismo agente vivo no suma otro; `reserved` descuenta lo que quien pregunta
 * ya propone en el mismo paso (el lote de `next`).
 */
export function admission(capacity, { provider, model, agentId = null, reserved = 0 }) {
  const heavy = heavyModel(provider, model);
  const base = { heavy, limit: capacity.limit, live: capacity.live };
  if (!heavy) return { ...base, admitted: true, free: capacity.free, why: null };
  if (agentId && capacity.live.some((entry) => entry.agent_id === agentId)) return { ...base, admitted: true, free: capacity.free, why: null };
  const free = Math.max(0, capacity.free - reserved);
  return { ...base, admitted: free > 0, free,
    why: free > 0 ? null : `hay ${capacity.live.length} subagentes Opus vivos y el tope es ${capacity.limit}: ${describeLive(capacity)}` };
}

/** `admission` sobre la medición de ahora. */
export async function admitDelegation(root, options) {
  return admission(await opusCapacity(root), options);
}
