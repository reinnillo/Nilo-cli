import { readHarnessConfig } from "#install/install";
import { listClaims } from "#work/claims";
import { listDelegations } from "#agents/delegation-store";
import { modelClass, providerRoleProfile } from "#agents/roles";

/**
 * Tope de subagentes Opus vivos a la vez (A3, 20.1.0), en un solo sitio: lo
 * leen `delegation:add`, que rechaza la que lo pasaría, y `next`, que no la
 * propone. En #92 varias delegaciones Opus en paralelo agotaron el límite de la
 * cuenta y cada una esperó al resto.
 *
 * Una delegación está viva mientras su subagente tiene un claim vigente: el
 * claim vence, así que un subagente colgado no retiene el tope para siempre.
 * Cuenta el modelo pesado de cada proveedor (Opus en Claude), no el rol: una
 * bajada por riesgo (A1) deja de contar. Qué modelo es pesado lo declara su
 * clase en el catálogo (L1, 22.4.1); uno fuera del catálogo no cuenta.
 */

export const DEFAULT_MAX_PARALLEL_OPUS = 4;

/** ¿Es `model` de clase pesada en `provider`? */
export function heavyModel(provider, model) {
  return modelClass(provider, model) === "heavy";
}

/** ¿Lanzaría `role` con `risk` el modelo pesado? */
export function heavyLaunch(provider, role, risk = null) {
  return heavyModel(provider, providerRoleProfile(provider, role, { risk }).model);
}

/**
 * El tope (`agent_runtime.max_parallel_opus`, 4 por defecto; 0 lo desactiva) y
 * las delegaciones pesadas vivas, una por subagente.
 */
export async function opusCapacity(root) {
  const configured = (await readHarnessConfig(root).catch(() => null))?.agent_runtime?.max_parallel_opus;
  const limit = Number.isInteger(configured) && configured >= 0 ? configured : DEFAULT_MAX_PARALLEL_OPUS;
  if (limit === 0) return { limit, live: [], full: false, free: Infinity };
  const holders = new Set((await listClaims(root)).map((claim) => claim.owner));
  const live = new Map();
  for (const delegation of await listDelegations(root)) {
    if (delegation.status !== "DISPATCHED" || !holders.has(delegation.agent_id)) continue;
    if (!heavyModel(delegation.role_profile?.provider ?? "claude", delegation.model)) continue;
    live.set(delegation.agent_id, { agent_id: delegation.agent_id, role: delegation.to_role, target: delegation.block ?? delegation.work_item_id });
  }
  const entries = [...live.values()].sort((left, right) => left.agent_id.localeCompare(right.agent_id));
  return { limit, live: entries, full: entries.length >= limit, free: Math.max(0, limit - entries.length) };
}

/** Las vivas, como se nombran en un rechazo o en la espera de `next`. */
export function describeLive(capacity) {
  return capacity.live.map((entry) => `${entry.agent_id} (${entry.role} de ${entry.target})`).join(", ");
}
