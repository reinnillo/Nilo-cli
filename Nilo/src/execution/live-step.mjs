import { readJson } from "#core/json";
import { harnessPaths } from "#core/paths";
import { PROJECT_GATE } from "#work/human-gate";
import { commandAuthorization } from "#execution/authorized-command";
import { liveTargets, readDeployState } from "#execution/deploy";

/**
 * Qué recorrido declara el proyecto y si lo publicado lo espera (PP2, 1.8.0). Sólo
 * lee: es lo que consulta `next`. Correrlo es de `#execution/live-verification`.
 */

export const LIVE_AUTHORIZATION = { scope: "live", configPath: ["live_verification"] };
export const failure = (code, why) => Object.assign(new Error(`${code}: ${why}`), { code });

/** El recorrido declarado, `{ command, base_url }`, o null. */
export async function livePlan(root) {
  const declared = (await readJson(harnessPaths(root).config).catch(() => null))?.live_verification;
  return declared ? checkedPlan(declared) : null;
}

export function checkedPlan({ command, base_url: address }) {
  if (typeof command !== "string" || !command.trim()) throw failure("LIVE-CONFIG-INVALID", "falta --command, la prueba que recorre el sistema publicado");
  const url = URL.canParse(String(address)) ? new URL(address) : null;
  if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password) throw failure("LIVE-CONFIG-INVALID", "falta --url, la dirección del sistema publicado: http o https, sin usuario ni clave dentro");
  return { command: command.trim(), base_url: String(address).trim() };
}

export const planText = ({ command, base_url: address }) => `probar: ${command}\nen: ${address}`;
export const authorizationOf = (root, plan) => commandAuthorization(root, { ...LIVE_AUTHORIZATION, command: plan && planText(plan) });

/** Lo que `next` dice del recorrido: el paso si algo publicado lo espera, o lo que lo retiene. Null si no hay nada. */
export async function liveStep(root) {
  const plan = await livePlan(root).catch(() => null);
  if (!plan) return null;
  const state = await readDeployState(root);
  const waiting = state.live ? state.unverified ?? [] : liveTargets(state);
  if (!waiting.length) return null;
  const { status } = await authorizationOf(root, plan);
  if (status === "denied") return null;
  if (status === "pending") {
    return { blocker: { code: "LIVE-AUTHORIZATION-PENDING", detail: "lo publicado espera que se pruebe y el propietario no ha autorizado la prueba: pregúntalo en lote con el resto del Human-Gate", command: `nilo human-gate:list --initiative ${PROJECT_GATE}` } };
  }
  const published = Date.parse(state.last?.passed ? state.last.at : state.unverified?.at(-1)?.at);
  if (state.live && !state.live.passed && Date.parse(state.live.at) >= published) {
    return { blocker: { code: "LIVE-FAILED", detail: `la prueba del sistema publicado falló (código ${state.live.exit_code}): ${state.live.output.trim().split("\n").slice(-3).join(" | ").slice(0, 300)}. Lo que dejó está en ${state.live.evidence}`, command: "nilo verify:live" } };
  }
  return { step: { do: "Probar lo publicado como un usuario", command: "nilo verify:live",
    why: "se publicó y nadie ha comprobado que funcione de verdad; el resultado queda en el registro de cada bloque publicado" } };
}
