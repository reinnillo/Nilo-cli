import { readJson } from "#core/json";
import { harnessPaths, resolveProject, writeManagedJson } from "#core/paths";
import { readUsage } from "#runtime/usage-ledger";
import { writeRolesDocument } from "#agents/roles-document";
import { DEFAULT_LAUNCH_MEMORY, DEFAULT_MODEL_PROFILE, DELEGATE_ROLE_IDS, LAUNCH_MEMORY, ROLE_EXECUTOR_CHOICES, defaultRoleExecutor, MODEL_PROFILES, PROVIDER_IDS, ROLE_IDS, providerRoleProfile } from "#agents/roles";
import { PROVIDER_EFFORTS, acceptsModel, providerFamilies, readModelCatalog } from "#agents/model-catalog";

/**
 * El perfil de modelos de un proyecto (P1, 22.5.0): `agent_runtime.profile`
 * (`economico`, `equilibrado`, `maxima-calidad`) y los ajustes del propietario
 * por rol (`agent_runtime.roles.<rol>.model` y `.effort`). La tabla de los
 * perfiles es de `#agents/roles`; aquí está lo que el proyecto eligió, su
 * validación y los comandos que lo muestran y lo cambian.
 *
 * Un ajuste del propietario sobrevive a un cambio de perfil: son dos decisiones.
 * `agent_runtime.launch_memory` (LP1, 1.5.0) dice qué memoria lleva el encargo de
 * cada rol: `compact` (por defecto desde RD5, 1.6.0: lo que cita su write-set y
 * el recuerdo del encargo) o `full` (la vista entera, el valor hasta 1.5.0).
 * Un modelo es una gama (`opus`, `sol`) o, en Codex, uno concreto que el
 * propietario fija (`gpt-6.2-sol`). Vale en el proveedor que tiene esa gama; en
 * el otro, el rol sigue su perfil.
 */

export { DEFAULT_LAUNCH_MEMORY, LAUNCH_MEMORY };

/** Los problemas de `profile`, `launch_memory` y `roles` en un `agent_runtime` (vacío si es válido). */
export function modelProfileProblems(agentRuntime = {}) {
  const problems = [];
  if (agentRuntime.profile !== undefined && !MODEL_PROFILES.includes(agentRuntime.profile)) {
    problems.push(`profile es uno de ${MODEL_PROFILES.join(", ")} (no ${JSON.stringify(agentRuntime.profile)})`);
  }
  if (agentRuntime.launch_memory !== undefined && !LAUNCH_MEMORY.includes(agentRuntime.launch_memory)) {
    problems.push(`launch_memory es uno de ${LAUNCH_MEMORY.join(", ")} (no ${JSON.stringify(agentRuntime.launch_memory)})`);
  }
  const roles = agentRuntime.roles;
  if (roles === undefined) return problems;
  if (!roles || typeof roles !== "object" || Array.isArray(roles)) return [...problems, "roles es un objeto { <rol>: { model?, effort?, executor? } }"];
  const models = PROVIDER_IDS.flatMap((provider) => providerFamilies(provider));
  const efforts = [...new Set(PROVIDER_IDS.flatMap((provider) => PROVIDER_EFFORTS[provider]))];
  for (const [role, entry] of Object.entries(roles)) {
    if (!ROLE_IDS.includes(role)) { problems.push(`roles.${role}: no es un rol (${ROLE_IDS.join(", ")})`); continue; }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) { problems.push(`roles.${role} es { model?, effort?, executor? }`); continue; }
    for (const key of Object.keys(entry)) if (!["model", "effort", "executor"].includes(key)) problems.push(`roles.${role}.${key}: sólo model, effort y executor`);
    // Quién lo ejecuta (EJ1, 1.6.0); el orchestrator es la sesión misma.
    if (entry.executor !== undefined && role === "orchestrator") problems.push("roles.orchestrator.executor: el orchestrator es la sesión principal, no se delega");
    else if (entry.executor !== undefined && !ROLE_EXECUTOR_CHOICES.includes(entry.executor)) {
      problems.push(`roles.${role}.executor: ${JSON.stringify(entry.executor)} no es un ejecutor (${ROLE_EXECUTOR_CHOICES.join(", ")})`);
    }
    if (entry.model !== undefined && !PROVIDER_IDS.some((provider) => acceptsModel(provider, entry.model))) problems.push(`roles.${role}.model: ${JSON.stringify(entry.model)} no es un modelo admitido (${models.join(", ")}, o un modelo concreto de Codex de una de sus gamas, como gpt-6.2-sol)`);
    if (entry.effort !== undefined && !efforts.includes(entry.effort)) problems.push(`roles.${role}.effort: ${JSON.stringify(entry.effort)} no es un esfuerzo admitido (${efforts.join(", ")})`);
    // El orchestrator es la sesión principal: su esfuerzo va en effortLevel de Claude Code, que no admite max.
    if (role === "orchestrator" && entry.effort === "max") problems.push("roles.orchestrator.effort: max no lo admite la sesión de Claude Code (effortLevel); usa high");
  }
  return problems;
}

/** Lo que el proyecto eligió: su perfil (`equilibrado` si no eligió), sus ajustes por rol y la memoria del encargo (`compact` si no eligió). */
export async function projectModelProfile(root) {
  const runtime = (await readJson(harnessPaths(root).config).catch(() => null))?.agent_runtime ?? {};
  return { profile: MODEL_PROFILES.includes(runtime.profile) ? runtime.profile : DEFAULT_MODEL_PROFILE,
    overrides: runtime.roles && typeof runtime.roles === "object" && !Array.isArray(runtime.roles) ? runtime.roles : {},
    launch_memory: LAUNCH_MEMORY.includes(runtime.launch_memory) ? runtime.launch_memory : DEFAULT_LAUNCH_MEMORY, declared: runtime.profile !== undefined };
}

/** El perfil efectivo de un rol en el proyecto: el único camino con que lo leen el lanzamiento, los perfiles nativos y la sesión. */
export async function projectRoleProfile(root, provider, role, { risk = null } = {}) {
  const { profile, overrides } = await projectModelProfile(root);
  return providerRoleProfile(provider, role, { risk, profile, overrides, catalog: await readModelCatalog(provider) });
}

/** Lo que un proveedor no deja fijar al rol: en Codex los subagentes heredan el modelo de la sesión. */
const PROVIDER_NOTES = Object.freeze({
  codex: "los subagentes de Codex heredan el modelo de la sesión: en la sesión interactiva es una recomendación; en los runs que lanza Nilo se fija por argumentos",
});

/**
 * La sesión interactiva de Codex (P2, 22.5.0): Nilo no escribe `model` en
 * `.codex/config.toml` (el `~/.codex/config.toml` del propietario fija el suyo y
 * lo pisaría). Recomienda el del perfil y dice el que observó en la última
 * sesión de Codex medida, si difiere.
 */
async function codexSessionAdvice(root, recommended) {
  const sessions = await readUsage(root, { source: "session", provider: "codex" }).catch(() => []);
  const last = sessions.filter((entry) => entry.model).sort((left, right) => String(left.recorded_at).localeCompare(String(right.recorded_at))).at(-1) ?? null;
  return { recommended: { model: recommended.model, effort: recommended.effort }, observed: last ? { model: last.model, at: last.recorded_at ?? null } : null,
    ...(last && last.model !== recommended.model ? { diverges: true, why: `la última sesión de Codex corrió ${last.model} y el perfil recomienda ${recommended.model}: cámbialo en tu configuración de Codex (model) si quieres seguirlo` } : {}) };
}

/** `nilo profile:show`: el perfil efectivo por proveedor y rol, y de dónde sale cada valor. */
export async function showModelProfile({ project = "." } = {}) {
  const root = await resolveProject(project);
  const { profile, overrides, declared, launch_memory: launchMemory } = await projectModelProfile(root);
  const catalogs = Object.fromEntries(await Promise.all(PROVIDER_IDS.map(async (provider) => [provider, await readModelCatalog(provider)])));
  // La gama y de dónde sale su modelo, sólo donde lo resuelve Nilo (MD1, 1.6.1): en Claude el alias es la gama.
  const named = ({ model, thinking, family, resolved_from: from }) => ({ model, effort: thinking, ...(family ? { family, resolved_from: from } : {}) });
  const matrix = Object.fromEntries(PROVIDER_IDS.map((provider) => [provider, Object.fromEntries(ROLE_IDS.map((role) => {
    const resolved = providerRoleProfile(provider, role, { profile, overrides, catalog: catalogs[provider] });
    return [role, { ...named(resolved), source: resolved.source }];
  }))]));
  const lowered = Object.fromEntries(PROVIDER_IDS.map((provider) => [provider, Object.fromEntries(DELEGATE_ROLE_IDS.map((role) => {
    const resolved = providerRoleProfile(provider, role, { profile, overrides, risk: "low", catalog: catalogs[provider] });
    return resolved.lowered_by_risk ? [role, { up_to: "low", ...named(resolved) }] : null;
  }).filter(Boolean))]));
  // Quién ejecuta cada rol delegado (EJ1, 1.6.0) y de dónde sale: el ajuste del propietario o el reparto por defecto.
  const executors = Object.fromEntries(DELEGATE_ROLE_IDS.map((role) => [role, overrides[role]?.executor
    ? { executor: overrides[role].executor, source: "owner" } : { executor: defaultRoleExecutor(role), source: "default" }]));
  return { profile, ...(declared ? {} : { profile_source: "por defecto: el proyecto no eligió" }), profiles: MODEL_PROFILES, overrides, launch_memory: launchMemory, matrix, lowered_by_risk: lowered, executors,
    codex_session: await codexSessionAdvice(root, matrix.codex.orchestrator), notes: PROVIDER_NOTES };
}

/**
 * `nilo profile:set --profile P [--role R --model M --effort E --executor X] [--clear] [--launch-memory full|compact]`:
 * cambia el perfil, el ajuste de un rol (con quién lo ejecuta, EJ1) o la memoria del encargo. Valida antes de escribir; un ajuste
 * de rol no se toca al cambiar el perfil.
 */
export async function setModelProfile({ project = ".", profile, role, model, effort, executor, clear = false, launchMemory } = {}) {
  const root = await resolveProject(project);
  if (profile === undefined && role === undefined && launchMemory === undefined) {
    throw new Error(`PROFILE-SET-EMPTY: di --profile (${MODEL_PROFILES.join(", ")}), --role ROL con --model, --effort, --executor o --clear, o --launch-memory (${LAUNCH_MEMORY.join(", ")})`);
  }
  if (role !== undefined && !clear && model === undefined && effort === undefined && executor === undefined) {
    throw new Error(`PROFILE-SET-EMPTY: --role ${role} necesita --model, --effort, --executor (${ROLE_EXECUTOR_CHOICES.join(", ")}) o --clear`);
  }
  const path = harnessPaths(root).config;
  const config = await readJson(path);
  const runtime = { ...(config.agent_runtime ?? {}) };
  if (profile !== undefined) runtime.profile = profile;
  if (launchMemory !== undefined) runtime.launch_memory = launchMemory;
  if (role !== undefined) {
    const roles = { ...(runtime.roles ?? {}) };
    const entry = clear ? {} : { ...(roles[role] ?? {}), ...(model !== undefined ? { model } : {}), ...(effort !== undefined ? { effort } : {}), ...(executor !== undefined ? { executor } : {}) };
    if (Object.keys(entry).length) roles[role] = entry; else delete roles[role];
    if (Object.keys(roles).length) runtime.roles = roles; else delete runtime.roles;
  }
  const problems = modelProfileProblems(runtime);
  if (problems.length) throw new Error(`PROFILE-INVALID: ${problems.join("; ")}`);
  // Un cambio gobernado de la config no es deriva: la vía común lo reestampa en el manifest.
  await writeManagedJson(path, { ...config, agent_runtime: runtime });
  await writeRolesDocument(root, runtime);
  return { status: "configured", ...await showModelProfile({ project: root }) };
}
