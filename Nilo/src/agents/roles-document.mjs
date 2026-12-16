import { join } from "node:path";
import { writeManagedFile } from "#core/paths";
import { renderTemplate } from "#install/templates";
import { DEFAULT_LAUNCH_MEMORY, DEFAULT_MODEL_PROFILE, LAUNCH_MEMORY, providerRoleProfile, roleModelMatrix } from "#agents/roles";

/**
 * ROLES.md es una vista del perfil efectivo, no otra tabla de modelos.
 * Instalación, cambio de perfil y migración comparten este render sin leer
 * la config anterior cuando todavía están preparando la siguiente.
 */
export async function renderRolesDocument({ profile = DEFAULT_MODEL_PROFILE, roles: overrides = {}, launch_memory: launchMemory } = {}) {
  const matrix = roleModelMatrix((provider, role, options) => providerRoleProfile(provider, role, { ...options, overrides }), { profile });
  const rows = Object.entries(matrix.roles).flatMap(([role, providers]) => Object.entries(providers)
    .map(([provider, entry]) => `| ${role} | ${provider} | ${entry.model} | ${entry.thinking} |`));
  const lowered = Object.entries(matrix.lowered_by_risk).flatMap(([role, entry]) => matrix.providers
    .filter((provider) => entry[provider]).map((provider) => `| ${role} | ${provider} | ${entry.up_to} | ${entry[provider].model} | ${entry[provider].thinking} |`));
  const models = [`Perfil del proyecto: \`${profile}\`. Incluye los ajustes del propietario.`,
    "", "| Rol | Proveedor | Modelo | Esfuerzo |", "|---|---|---|---|", ...rows,
    "", "Bajada por riesgo (hasta el nivel indicado, incluido):", "",
    ...(lowered.length ? ["| Rol | Proveedor | Riesgo máximo | Modelo | Esfuerzo |", "|---|---|---|---|---|", ...lowered] : ["Sin bajadas efectivas en este perfil y sus ajustes."])];
  // La memoria que lleva el encargo de cada rol (RD5, 1.6.0), con el mismo valor por defecto que el lanzamiento.
  const memory = (LAUNCH_MEMORY.includes(launchMemory) ? launchMemory : DEFAULT_LAUNCH_MEMORY) === "full"
    ? "Memoria del encargo: `full`, la vista entera de la memoria en cada encargo (`nilo profile:set --launch-memory compact` la acota)."
    : "Memoria del encargo: `compact`, las entradas que citan lo que el rol va a escribir y el recuerdo de su objetivo; lo demás va nombrado y se lee con `nilo memory:show`.";
  return (await renderTemplate("nilo/ROLES.md", {})).replace("{{ROLE_MODELS}}", models.join("\n")).replace("{{LAUNCH_MEMORY}}", memory);
}

/** Reestampa la vista gestionada junto con el perfil que acaba de cambiar. */
export async function writeRolesDocument(root, runtime) {
  await writeManagedFile(join(root, ".Nilo", "ROLES.md"), await renderRolesDocument(runtime));
}
