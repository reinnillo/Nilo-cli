import { join } from "node:path";
import { writeManagedFile } from "#core/paths";
import { renderTemplate } from "#install/templates";
import { DEFAULT_LAUNCH_MEMORY, DEFAULT_MODEL_PROFILE, DELEGATE_ROLE_IDS, LAUNCH_MEMORY, defaultRoleExecutor, parseExecutor, providerRoleProfile, roleModelMatrix } from "#agents/roles";

/** Cómo se lee cada ejecutor de un rol (EJ1, 1.6.0). */
const EXECUTOR_LABEL = Object.freeze({ principal: "la sesión principal", other: "la CLI que no es la principal" });
/** Una lista se lee en su orden (MC6, 1.7.3): `claude:trabajo; si no, codex`. */
const executorLabel = (value) => (parseExecutor(value) ?? []).map((entry) => (entry.choice ? EXECUTOR_LABEL[entry.choice] : entry.account ? `${entry.provider}:${entry.account}` : entry.provider)).join("; si no, ");

/** La gama si el perfil la nombra (MD1, 1.6.1): el modelo vigente depende de la CLI de cada máquina, y este fichero no. Lo que el propietario asignó está en la config y se nombra (MD2). */
const modelName = (entry) => (entry.assigned_to ? `${entry.family} (${entry.assigned_to})` : entry.family ?? entry.model);

/**
 * ROLES.md es una vista del perfil efectivo, no otra tabla de modelos.
 * Instalación, cambio de perfil y migración comparten este render sin leer
 * la config anterior cuando todavía están preparando la siguiente.
 */
export async function renderRolesDocument({ profile = DEFAULT_MODEL_PROFILE, roles: overrides = {}, models: assigned = {}, launch_memory: launchMemory } = {}) {
  const matrix = roleModelMatrix((provider, role, options) => providerRoleProfile(provider, role, { ...options, overrides, assigned }), { profile });
  const rows = Object.entries(matrix.roles).flatMap(([role, providers]) => Object.entries(providers)
    .map(([provider, entry]) => `| ${role} | ${provider} | ${modelName(entry)} | ${entry.thinking} |`));
  const lowered = Object.entries(matrix.lowered_by_risk).flatMap(([role, entry]) => matrix.providers
    .filter((provider) => entry[provider]).map((provider) => `| ${role} | ${provider} | ${entry.up_to} | ${modelName(entry[provider])} | ${entry[provider].thinking} |`));
  const models = [`Perfil del proyecto: \`${profile}\`. Incluye los ajustes del propietario. En Codex se nombra la gama; su modelo vigente lo da \`nilo profile:show\`.`,
    "", "| Rol | Proveedor | Modelo | Esfuerzo |", "|---|---|---|---|", ...rows,
    "", "Bajada por riesgo (hasta el nivel indicado, incluido):", "",
    ...(lowered.length ? ["| Rol | Proveedor | Riesgo máximo | Modelo | Esfuerzo |", "|---|---|---|---|---|", ...lowered] : ["Sin bajadas efectivas en este perfil y sus ajustes."])];
  // La memoria que lleva el encargo de cada rol (RD5, 1.6.0), con el mismo valor por defecto que el lanzamiento.
  const memory = (LAUNCH_MEMORY.includes(launchMemory) ? launchMemory : DEFAULT_LAUNCH_MEMORY) === "full"
    ? "Memoria del encargo: `full`, la vista entera de la memoria en cada encargo (`nilo profile:set --launch-memory compact` la acota)."
    : "Memoria del encargo: `compact`, las entradas que citan lo que el rol va a escribir y el recuerdo de su objetivo; lo demás va nombrado y se lee con `nilo memory:show`.";
  // Quién ejecuta cada rol delegado (EJ1, 1.6.0): el ajuste del propietario o el reparto por defecto.
  const executors = ["", "| Rol | Lo ejecuta | Origen |", "|---|---|---|", ...DELEGATE_ROLE_IDS.map((role) => {
    const own = overrides?.[role]?.executor;
    return `| ${role} | ${executorLabel(own ?? defaultRoleExecutor(role))} | ${own ? "ajuste del propietario" : "por defecto"} |`;
  }), "", "Se cambia con `nilo profile:set --role ROL --executor principal|other|claude|codex`, con una cuenta concreta (`claude:trabajo`) o con una lista por orden de preferencia (`claude:trabajo,codex,principal`). Un proveedor que es el de la sesión corre como su subagente; si el ejecutor no puede correr, el rol va al subagente de la sesión con el motivo."];
  return (await renderTemplate("nilo/ROLES.md", {})).replace("{{ROLE_MODELS}}", [...models, ...executors].join("\n")).replace("{{LAUNCH_MEMORY}}", memory);
}

/** Reestampa la vista gestionada junto con el perfil que acaba de cambiar. */
export async function writeRolesDocument(root, runtime) {
  await writeManagedFile(join(root, ".Nilo", "ROLES.md"), await renderRolesDocument(runtime));
}
