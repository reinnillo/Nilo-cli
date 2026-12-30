import { join } from "node:path";
import { writeManagedFile } from "#core/paths";
import { forAgent, t, toAgent } from "#core/texts";
import { renderTemplate } from "#install/templates";
import { DEFAULT_LAUNCH_MEMORY, DELEGATE_ROLE_IDS, LAUNCH_MEMORY, PROFILE_RISKS, chosenExecutor, defaultRoleExecutor, parseExecutor, providerRoleProfile, roleModelMatrix } from "#agents/roles";
import { resolveModelProfile } from "#agents/profile-store";

/** Cómo se lee cada ejecutor de un rol (EJ1, 1.6.0). */
const executorNames = forAgent(() => Object.freeze({ principal: t("la sesión principal"), other: t("la CLI que no es la principal") }));
/** Una lista se lee en su orden (MC6, 1.7.3): `claude:trabajo; si no, codex`. */
const executorLabel = (value) => (parseExecutor(value) ?? []).map((entry) => (entry.choice ? executorNames()[entry.choice] : entry.account ? `${entry.provider}:${entry.account}` : entry.provider)).join(t("; si no, "));

/** La gama si el perfil la nombra (MD1, 1.6.1): el modelo vigente depende de la CLI de cada máquina, y este fichero no. Lo que el propietario asignó está en la config y se nombra (MD2). */
const modelName = (entry) => (entry.assigned_to ? `${entry.family} (${entry.assigned_to})` : entry.family ?? entry.model);

/**
 * ROLES.md es una vista del perfil efectivo, no otra tabla de modelos.
 * Instalación, cambio de perfil y migración comparten este render sin leer
 * la config anterior cuando todavía están preparando la siguiente.
 */
export async function renderRolesDocument(runtime = {}) { return toAgent(async () => {
  const { roles: overrides = {}, models: assigned = {}, launch_memory: launchMemory } = runtime;
  const profile = await resolveModelProfile(runtime);
  const matrix = roleModelMatrix((provider, role, options) => providerRoleProfile(provider, role, { ...options, overrides, assigned }), { profile });
  const rows = Object.entries(matrix.roles).flatMap(([role, providers]) => Object.entries(providers)
    .map(([provider, entry]) => `| ${role} | ${provider} | ${modelName(entry)} | ${entry.thinking} |`));
  const byRisk = Object.entries(matrix.by_risk).flatMap(([role, tiers]) => PROFILE_RISKS.flatMap((tier) => Object.entries(tiers[tier] ?? {})
    .map(([provider, entry]) => `| ${role} | ${provider} | ${tier} | ${modelName(entry)} | ${entry.thinking} |`)));
  const models = [t`Perfil del proyecto: \`${profile.name}\`${profile.source === "nilo" ? "" : t` (parte de \`${profile.base}\`)`}. Incluye los ajustes del propietario. En Codex se nombra la gama; su modelo vigente lo da \`nilo profile:show\`.`,
    "", t("| Rol | Proveedor | Modelo | Esfuerzo |"), "|---|---|---|---|", ...rows,
    "", t("Según el riesgo de la tarea (`low` incluye `docs`; `high`, `critical` y `l5`), sólo donde cambia:"), "",
    ...(byRisk.length ? [t("| Rol | Proveedor | Riesgo | Modelo | Esfuerzo |"), "|---|---|---|---|---|", ...byRisk] : [t("No cambia con el riesgo en este perfil y sus ajustes.")])];
  // La memoria que lleva el encargo de cada rol (RD5, 1.6.0), con el mismo valor por defecto que el lanzamiento.
  const memory = (LAUNCH_MEMORY.includes(launchMemory) ? launchMemory : DEFAULT_LAUNCH_MEMORY) === "full"
    ? t("Memoria del encargo: `full`, la vista entera de la memoria en cada encargo (`nilo profile:set --launch-memory compact` la acota).")
    : t("Memoria del encargo: `compact`, las entradas que citan lo que el rol va a escribir y el recuerdo de su objetivo; lo demás va nombrado y se lee con `nilo memory:show`.");
  // Quién ejecuta cada rol delegado (EJ1, 1.6.0): el ajuste del propietario o el reparto por defecto.
  const executors = ["", t("| Rol | Lo ejecuta | Origen |"), "|---|---|---|", ...DELEGATE_ROLE_IDS.flatMap((role) => [null, ...PROFILE_RISKS].map((risk) => [risk, chosenExecutor(role, { profile, overrides, risk })])
    .filter(([risk, chosen], _, [[, always]]) => !risk || chosen?.executor !== always?.executor).map(([risk, chosen]) => `| ${role}${risk ? t` (riesgo ${risk})` : ""} | ${executorLabel(chosen?.executor ?? defaultRoleExecutor(role))} | ${chosen ? (chosen.source === "owner" ? t("ajuste del propietario") : "perfil") : t("por defecto")} |`)), "", t("Se cambia con `nilo profile:set --role ROL --executor principal|other|claude|codex`, con una cuenta concreta (`claude:trabajo`) o con una lista por orden de preferencia (`claude:trabajo,codex,principal`). Un proveedor que es el de la sesión corre como su subagente; si el ejecutor no puede correr, el rol va al subagente de la sesión con el motivo.")];
  return (await renderTemplate("nilo/ROLES.md", {})).replace("{{ROLE_MODELS}}", [...models, ...executors].join("\n")).replace("{{LAUNCH_MEMORY}}", memory);
}); }

/** Reestampa la vista gestionada junto con el perfil que acaba de cambiar. */
export async function writeRolesDocument(root, runtime) {
  await writeManagedFile(join(root, ".Nilo", "ROLES.md"), await renderRolesDocument(runtime));
}
