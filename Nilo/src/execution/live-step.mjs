import { readJson } from "#core/json";
import { harnessPaths } from "#core/paths";
import { hostAlive } from "#core/process-owners";
import { t } from "#core/texts";
import { PROJECT_GATE } from "#work/human-gate";
import { commandAuthorization } from "#execution/authorized-command";
import { liveTargets, readDeployState } from "#execution/deploy";

/**
 * Qué recorrido declara el proyecto y si lo publicado lo espera (PP2, 1.8.0). Sólo
 * lee: es lo que consulta `next`. Correrlo es de `#execution/live-verification`.
 */

export const LIVE_AUTHORIZATION = { scope: "live", configPath: ["live_verification"] };
export const failure = (code, why) => Object.assign(new Error(`${code}: ${why}`), { code });

/** El recorrido declarado, `{ command, base_url, cleanup_command }`, o null. */
export async function livePlan(root) {
  const declared = (await readJson(harnessPaths(root).config).catch(() => null))?.live_verification;
  return declared ? checkedPlan(declared) : null;
}

export function checkedPlan({ command, base_url: address, cleanup_command: cleanup = null }) {
  if (typeof command !== "string" || !command.trim()) throw failure("LIVE-CONFIG-INVALID", t("falta --command, la prueba que recorre el sistema publicado"));
  const url = URL.canParse(String(address)) ? new URL(address) : null;
  if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password) throw failure("LIVE-CONFIG-INVALID", t("falta --url, la dirección del sistema publicado: http o https, sin usuario ni clave dentro"));
  if (cleanup !== null && typeof cleanup !== "string") throw failure("LIVE-CONFIG-INVALID", t("--cleanup es la orden que quita lo que la prueba creó"));
  return { command: command.trim(), base_url: String(address).trim(), cleanup_command: cleanup?.trim() || null };
}

export const planText = ({ command, base_url: address, cleanup_command: cleanup }) => t`probar: ${command}\nen: ${address}${cleanup ? t`\nlimpiar: ${cleanup}` : ""}`;
export const authorizationOf = (root, plan) => commandAuthorization(root, { ...LIVE_AUTHORIZATION, command: plan && planText(plan) });

/**
 * Lo que una prueba dejó en el sistema real (PP3, 1.8.0) y sigue allí. Mientras una
 * corre, lo suyo aún no es un resto: se apunta antes por si Nilo muere a medias.
 */
function leftoversBlocker(plan, { leftovers = [] }) {
  const left = leftovers.filter((entry) => !(entry.running && hostAlive({ pid: entry.running })));
  if (!left.length) return null;
  const why = left.at(-1).running ? t("la prueba se cortó antes de limpiar") : left.at(-1).reason;
  return { code: "LIVE-LEFTOVERS", detail: t`la prueba dejó datos en el sistema real sin limpiar (${left.length === 1 ? t("de una vez") : t`de ${left.length} veces`}): ${why}. Lo que creó está en ${left.map((entry) => entry.created).join(", ")}`,
    command: plan.cleanup_command ? "nilo verify:clean" : "nilo verify:config --cleanup TEXT" };
}

/** Lo que `next` dice del recorrido: el paso si algo publicado lo espera, y lo que lo retiene o quedó sin limpiar. Null si no hay nada. */
export async function liveStep(root) {
  const plan = await livePlan(root).catch(() => null);
  if (!plan) return null;
  const state = await readDeployState(root);
  const leftovers = leftoversBlocker(plan, state);
  const walk = await walkStep(root, plan, state);
  return leftovers || walk ? { step: walk?.step ?? null, blockers: [leftovers, walk?.blocker].filter(Boolean) } : null;
}

async function walkStep(root, plan, state) {
  const waiting = state.live ? state.unverified ?? [] : liveTargets(state);
  if (!waiting.length) return null;
  const { status } = await authorizationOf(root, plan);
  if (status === "denied") return null;
  if (status === "pending") {
    return { blocker: { code: "LIVE-AUTHORIZATION-PENDING", detail: t("lo publicado espera que se pruebe y el propietario no ha autorizado la prueba: pregúntalo en lote con el resto del Human-Gate"), command: `nilo human-gate:list --initiative ${PROJECT_GATE}` } };
  }
  const published = Date.parse(state.last?.passed ? state.last.at : state.unverified?.at(-1)?.at);
  if (state.live && !state.live.passed && Date.parse(state.live.at) >= published) {
    return { blocker: { code: "LIVE-FAILED", detail: t`la prueba del sistema publicado falló (código ${state.live.exit_code}): ${state.live.output.trim().split("\n").slice(-3).join(" | ").slice(0, 300)}. Lo que dejó está en ${state.live.evidence}`, command: "nilo verify:live" } };
  }
  return { step: { do: t("Probar lo publicado como un usuario"), command: "nilo verify:live",
    why: t("se publicó y nadie ha comprobado que funcione de verdad; el resultado queda en el registro de cada bloque publicado") } };
}
