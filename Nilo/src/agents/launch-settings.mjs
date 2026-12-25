import { assertString } from "#core/json";
import { projectRoleProfile } from "#agents/model-profile";
import { installedNativeProfile } from "#agents/native-profiles";
import { providerRoleProfile } from "#agents/roles";
import { t } from "#core/texts";

/**
 * Los argumentos que admite la herramienta de lanzamiento de cada superficie,
 * contrastados con una versión del host, como `HOST_EVENTS` (L2, 22.4.1). Lo
 * que no está aquí no se pasa: un esfuerzo que el host no admite al lanzar no
 * se registra como aplicado. La colaboración de Codex hereda modelo y esfuerzo
 * del padre, así que no se le pasa ninguno. `fixed` son los argumentos que toda
 * llamada lleva con el mismo valor: el subagente de Codex nace sin la
 * conversación de la sesión que lo lanza (`fork_turns: "none"`, RD6, 1.6.0),
 * porque su encargo es autosuficiente; sin él, Codex la copia entera.
 */
export const HOST_LAUNCH = Object.freeze({
  "claude-code": Object.freeze({ verified: "2.1.330", source: t("esquema de la herramienta Agent de Claude Code 2.1.330"),
    arguments: Object.freeze(["subagent_type", "prompt", "description", "model", "effort"]) }),
  collaboration: Object.freeze({ verified: "0.159.0", source: t("esquema de spawn_agent (multi_agents_v2) de Codex 0.159.0"),
    arguments: Object.freeze(["task_name", "message", "fork_turns"]), fixed: Object.freeze({ fork_turns: "none" }) }),
});

/**
 * El perfil del rol declara modelo y nivel de razonamiento. `model` es opcional
 * porque el caso normal es que el orchestrator no lo repita; si lo pasa, no
 * puede contradecir el perfil. Un proveedor sin mapeo no tiene modelo declarado
 * contra el que comprobar, así que tampoco puede aceptarse uno arbitrario: se
 * rechaza igual, con el motivo explícito, en vez de registrar un modelo que el
 * perfil no respalda.
 */
function assertDelegationModel(profile, requested) {
  if (requested === undefined || requested === null || requested === "") return profile.model;
  assertString(requested, "model");
  if (profile.model === null) {
    throw new Error(`DELEGATION-MODEL-MISMATCH provider=${profile.provider} role=${profile.role} requested=${requested} profile=none reason=no-provider-mapping`);
  }
  if (requested !== profile.model) {
    throw new Error(`DELEGATION-MODEL-MISMATCH provider=${profile.provider} role=${profile.role} requested=${requested} profile=${profile.model}`);
  }
  return profile.model;
}

/**
 * Qué corre de verdad el subagente y qué tiene que pasar el lanzamiento para
 * que sea lo que registra la delegación (L2, 22.4.1). Se contrasta con el
 * `nilo-<rol>.md` instalado (`installed`), no con la matriz: hasta 22.4.0 el
 * modelo se comparaba con la matriz y el esfuerzo nunca se pasaba, así que la
 * UI/UX de riesgo `low` corría Sonnet con el esfuerzo `high` del frontmatter.
 *
 * - Perfil generado (o, sin `installed`, el que generaría la matriz): se pasa
 *   `model` o `effort` sólo si lo que registra la delegación difiere del
 *   frontmatter (`launch-override`); si no, manda el perfil (`native-profile`).
 * - Perfil del propietario: manda y no se sobrescribe; lo que registra la
 *   delegación es su modelo y su esfuerzo (`owner-profile`), o `inherited`
 *   si su frontmatter no los fija.
 * - Colaboración de Codex: modelo y esfuerzo heredados del padre.
 *
 * Un esfuerzo que el host contrastado no admite al lanzar (`HOST_LAUNCH`) no se
 * pasa: la delegación registra el del perfil, que es el que corre, y
 * `effort_applied: false` dice que el pedido no se aplicó.
 */
export function launchSettings(profile, { installed, expected = providerRoleProfile("claude", profile.role), host = HOST_LAUNCH[profile.surface] } = {}) {
  if (profile.surface === "collaboration") {
    return { model: null, effort: null, model_source: "inherited", effort_source: "inherited", effort_applied: true, overrides: {} };
  }
  if (installed?.owner === "owner") {
    return { model: installed.model, effort: installed.effort, model_source: installed.model ? "owner-profile" : "inherited",
      effort_source: installed.effort ? "owner-profile" : "inherited", effort_applied: true, overrides: {} };
  }
  // Sin perfil instalado, lo que el perfil nativo del proyecto diría.
  const native = installed ?? { model: expected.model, effort: expected.thinking };
  const supports = (argument) => (host?.arguments ?? []).includes(argument);
  const overrides = {};
  const settings = { model: native.model, effort: native.effort, model_source: native.model ? "native-profile" : "inherited",
    effort_source: native.effort ? "native-profile" : "inherited", effort_applied: true };
  if (profile.model && profile.model !== native.model) {
    overrides.model = profile.model;
    Object.assign(settings, { model: profile.model, model_source: "launch-override" });
  }
  if (profile.thinking && profile.thinking !== native.effort) {
    if (supports("effort")) {
      overrides.effort = profile.thinking;
      Object.assign(settings, { effort: profile.thinking, effort_source: "launch-override" });
    } else settings.effort_applied = false;
  }
  return { ...settings, overrides };
}

/**
 * Lo que lanzaría una delegación de `role` con `risk` desde una sesión de
 * `provider` en `surface`: el perfil del rol, el modelo pedido contra él y lo
 * que corre de verdad contra el perfil nativo instalado (L2). Es la misma
 * resolución para `delegation:add` y para la admisión que `next` comprueba
 * antes de proponerla (N2, 22.4.1).
 */
export async function effectiveLaunch(root, { provider, surface, role, risk = null, model }) {
  const roleProfile = await projectRoleProfile(root, provider, role, { risk });
  const inherited = provider === "codex" && surface === "collaboration";
  if (inherited && model !== undefined) throw new Error(t("DELEGATION-MODEL-UNSUPPORTED: esta superficie hereda el modelo del padre"));
  const resolvedModel = inherited ? null : assertDelegationModel(roleProfile, model);
  const installed = provider === "claude" ? await installedNativeProfile(root, role) : null;
  const launchProfile = { ...roleProfile, model: resolvedModel, surface };
  const expected = provider === "claude" ? await projectRoleProfile(root, "claude", role) : undefined;
  return { roleProfile, inherited, installed, launchProfile, settings: launchSettings(launchProfile, { installed, ...(expected ? { expected } : {}) }) };
}
