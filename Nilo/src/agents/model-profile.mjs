import { readJson } from "#core/json";
import { harnessPaths, resolveProject, writeManagedJson } from "#core/paths";
import { readUsage } from "#runtime/usage-ledger";
import { writeRolesDocument } from "#agents/roles-document";
import { DEFAULT_LAUNCH_MEMORY, DEFAULT_MODEL_PROFILE, DELEGATE_ROLE_IDS, LAUNCH_MEMORY, ON_EXHAUSTED, ROLE_EXECUTOR_CHOICES, defaultRoleExecutor, parseExecutor, MODEL_PROFILES, PROVIDER_IDS, ROLE_IDS, providerRoleProfile } from "#agents/roles";
import { DEFAULT_ACCOUNT, namedAccounts } from "#autonomy/machine";
import { PROVIDER_EFFORTS, acceptsModel, assignedModelProblems, modelNotice, newFamilies, providerFamilies, readModelCatalog, visibleModels } from "#agents/model-catalog";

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
 * el otro, el rol sigue su perfil. `agent_runtime.models` (MD2, 1.6.1) dice a qué
 * asignó el propietario una gama que cambió de nombre, o declara una nueva.
 */

export { DEFAULT_LAUNCH_MEMORY, LAUNCH_MEMORY };

/** Los problemas de `profile`, `launch_memory`, `models` y `roles` en un `agent_runtime` (vacío si es válido). */
export function modelProfileProblems(agentRuntime = {}) {
  const problems = [];
  if (agentRuntime.profile !== undefined && !MODEL_PROFILES.includes(agentRuntime.profile)) {
    problems.push(`profile es uno de ${MODEL_PROFILES.join(", ")} (no ${JSON.stringify(agentRuntime.profile)})`);
  }
  if (agentRuntime.launch_memory !== undefined && !LAUNCH_MEMORY.includes(agentRuntime.launch_memory)) {
    problems.push(`launch_memory es uno de ${LAUNCH_MEMORY.join(", ")} (no ${JSON.stringify(agentRuntime.launch_memory)})`);
  }
  problems.push(...onExhaustedProblems(agentRuntime.on_exhausted));
  const assignedProblems = assignedModelProblems(agentRuntime.models);
  problems.push(...assignedProblems);
  const assigned = assignedProblems.length ? {} : agentRuntime.models ?? {};
  const roles = agentRuntime.roles;
  if (roles === undefined) return problems;
  if (!roles || typeof roles !== "object" || Array.isArray(roles)) return [...problems, "roles es un objeto { <rol>: { model?, effort?, executor? } }"];
  const models = PROVIDER_IDS.flatMap((provider) => [...new Set([...providerFamilies(provider), ...Object.keys(assigned[provider] ?? {})])]);
  const efforts = [...new Set(PROVIDER_IDS.flatMap((provider) => PROVIDER_EFFORTS[provider]))];
  for (const [role, entry] of Object.entries(roles)) {
    if (!ROLE_IDS.includes(role)) { problems.push(`roles.${role}: no es un rol (${ROLE_IDS.join(", ")})`); continue; }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) { problems.push(`roles.${role} es { model?, effort?, executor? }`); continue; }
    for (const key of Object.keys(entry)) if (!["model", "effort", "executor"].includes(key)) problems.push(`roles.${role}.${key}: sólo model, effort y executor`);
    // Quién lo ejecuta (EJ1, 1.6.0); el orchestrator es la sesión misma.
    if (entry.executor !== undefined && role === "orchestrator") problems.push("roles.orchestrator.executor: el orchestrator es la sesión principal, no se delega");
    else if (entry.executor !== undefined && !parseExecutor(entry.executor)) {
      problems.push(`roles.${role}.executor: ${JSON.stringify(entry.executor)} no es un ejecutor (${ROLE_EXECUTOR_CHOICES.join(", ")}, una cuenta como claude:trabajo, o una lista por orden de preferencia separada por comas)`);
    }
    if (entry.model !== undefined && !PROVIDER_IDS.some((provider) => acceptsModel(provider, entry.model, assigned))) problems.push(`roles.${role}.model: ${JSON.stringify(entry.model)} no es un modelo admitido (${models.join(", ")}, o un modelo concreto de Codex de una de sus gamas, como gpt-6.2-sol); una gama nueva se declara antes con nilo profile:set --provider P --family G --model M`);
    if (entry.effort !== undefined && !efforts.includes(entry.effort)) problems.push(`roles.${role}.effort: ${JSON.stringify(entry.effort)} no es un esfuerzo admitido (${efforts.join(", ")})`);
    // El orchestrator es la sesión principal: su esfuerzo va en effortLevel de Claude Code, que no admite max.
    if (role === "orchestrator" && entry.effort === "max") problems.push("roles.orchestrator.effort: max no lo admite la sesión de Claude Code (effortLevel); usa high");
  }
  return problems;
}

/** Los problemas de `agent_runtime.on_exhausted` (MC6, 1.7.3); vacío si es válido. */
function onExhaustedProblems(value) {
  if (value === undefined) return [];
  if (!value || typeof value !== "object" || Array.isArray(value)) return ["on_exhausted es un objeto { claude?, codex? }"];
  return Object.entries(value).flatMap(([provider, choice]) => (!ON_EXHAUSTED[provider] ? [`on_exhausted.${provider}: no es un proveedor (${PROVIDER_IDS.join(", ")})`]
    : ON_EXHAUSTED[provider].includes(choice) ? []
      : choice === "any-account" ? [`on_exhausted.${provider}: any-account no se ofrece, porque las condiciones de OpenAI prohíben eludir sus límites de uso y saltar a otra cuenta tuya al agotar una lo haría; usa wait u other-provider, y any-account sólo con --provider claude`]
        : [`on_exhausted.${provider} es uno de ${ON_EXHAUSTED[provider].join(", ")} (no ${JSON.stringify(choice)})`]));
}

const ANY_ACCOUNT_NOTICE = "any-account sigue con otra cuenta tuya de Claude cuando la elegida se agota. Anthropic prohíbe eludir sus medidas de protección y no aclara si un límite de uso lo es: lo activas tú, bajo tu criterio, y sólo con cuentas tuyas. Se quita con nilo profile:set --on-exhausted wait --provider claude";

/** Las cuentas de un ejecutor que esta máquina no tiene conectadas: el ajuste vale, pero aquí no correrán. */
async function unknownAccounts(executor) {
  const known = new Set((await namedAccounts()).map((account) => account.key));
  return parseExecutor(executor).filter((entry) => entry.account && entry.account !== DEFAULT_ACCOUNT && !known.has(`${entry.provider}:${entry.account}`))
    .map((entry) => `${entry.provider}:${entry.account} no está conectada en esta máquina: hasta que lo esté se usa la siguiente (nilo account:connect ${entry.account}${entry.provider === "claude" ? "" : ` --provider ${entry.provider}`})`);
}

/** Lo que el proyecto eligió: su perfil (`equilibrado` si no eligió), sus ajustes por rol, sus gamas asignadas y la memoria del encargo (`compact` si no eligió). */
export async function projectModelProfile(root) {
  const runtime = (await readJson(harnessPaths(root).config).catch(() => null))?.agent_runtime ?? {};
  return { profile: MODEL_PROFILES.includes(runtime.profile) ? runtime.profile : DEFAULT_MODEL_PROFILE,
    overrides: runtime.roles && typeof runtime.roles === "object" && !Array.isArray(runtime.roles) ? runtime.roles : {},
    assigned: runtime.models && assignedModelProblems(runtime.models).length === 0 ? runtime.models : {},
    on_exhausted: onExhaustedProblems(runtime.on_exhausted).length === 0 ? runtime.on_exhausted ?? {} : {},
    launch_memory: LAUNCH_MEMORY.includes(runtime.launch_memory) ? runtime.launch_memory : DEFAULT_LAUNCH_MEMORY, declared: runtime.profile !== undefined };
}

/** El perfil efectivo de un rol en el proyecto: el único camino con que lo leen el lanzamiento, los perfiles nativos y la sesión. */
export async function projectRoleProfile(root, provider, role, { risk = null } = {}) {
  const { profile, overrides, assigned } = await projectModelProfile(root);
  return providerRoleProfile(provider, role, { risk, profile, overrides, assigned, catalog: await readModelCatalog(provider) });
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
    ...(last && recommended.model && last.model !== recommended.model ? { diverges: true, why: `la última sesión de Codex corrió ${last.model} y el perfil recomienda ${recommended.model}: cámbialo en tu configuración de Codex (model) si quieres seguirlo` } : {}) };
}

const NOTICE_TEXT = Object.freeze({
  "family-missing": ({ family, model }) => `la gama ${family} ya no está entre los modelos que ofrece Codex: ${model ? `corre con ${model}` : "corre con el modelo por defecto de su CLI"}`,
  "model-retiring": ({ model, retires_at: at }) => `Codex retira ${model}${at ? ` el ${at.slice(0, 10)}` : ""}`,
  "model-unlisted": ({ model }) => `${model} no está entre los modelos que ofrece Codex: puede no lanzarse`,
});

/**
 * Lo que el catálogo de un proveedor dice de los modelos que usa el proyecto y
 * el propietario debe decidir (MD2, 1.6.1): una gama que ya no se ofrece, un
 * modelo que se retira o uno que no existe, con el comando que lo arregla. Con
 * `launched`, sólo los de roles que puede ejecutar esa CLI.
 */
export async function modelNotices(root, { launched = false } = {}) {
  const { profile, overrides, assigned } = await projectModelProfile(root);
  const notices = new Map();
  for (const provider of PROVIDER_IDS) {
    const catalog = await readModelCatalog(provider);
    if (!catalog) continue;
    const roles = launched ? DELEGATE_ROLE_IDS.filter((role) => (parseExecutor(overrides[role]?.executor ?? defaultRoleExecutor(role)) ?? []).some((entry) => entry.choice === "other" || entry.provider === provider)) : ROLE_IDS;
    for (const role of roles) {
      const resolved = providerRoleProfile(provider, role, { profile, overrides, assigned, catalog });
      const found = modelNotice(resolved, catalog);
      if (!found) continue;
      const { suggestion, ...rest } = found;
      const key = resolved.family ?? `${role}:${resolved.model}`;
      const target = resolved.family ? `--provider ${provider} --family ${resolved.family}` : `--role ${role}`;
      const notice = notices.get(key) ?? { ...rest, provider, ...(resolved.family ? { family: resolved.family } : {}), model: resolved.model, roles: [],
        detail: NOTICE_TEXT[found.kind]({ ...resolved, ...rest }), offered: visibleModels(catalog).map((entry) => entry.id),
        ...(suggestion ? { command: `nilo profile:set ${target} --model ${suggestion}` } : {}) };
      notice.roles.push(role);
      notices.set(key, notice);
    }
  }
  return [...notices.values()];
}

/** Las gamas que ofrece un proveedor y Nilo no usa todavía: se informan en `profile:show`, no piden nada. */
async function offeredFamilies(assigned) {
  const found = await Promise.all(PROVIDER_IDS.map(async (provider) => newFamilies(provider, await readModelCatalog(provider), assigned)
    .map((family) => ({ provider, family, command: `nilo profile:set --provider ${provider} --family ${family} --model ${family}` }))));
  return found.flat();
}

/** `nilo profile:show`: el perfil efectivo por proveedor y rol, y de dónde sale cada valor. */
export async function showModelProfile({ project = "." } = {}) {
  const root = await resolveProject(project);
  const { profile, overrides, assigned, declared, launch_memory: launchMemory, on_exhausted: onExhausted } = await projectModelProfile(root);
  const catalogs = Object.fromEntries(await Promise.all(PROVIDER_IDS.map(async (provider) => [provider, await readModelCatalog(provider)])));
  // La gama y de dónde sale su modelo, sólo donde lo resuelve Nilo (MD1, 1.6.1): en Claude el alias es la gama.
  const named = ({ model, thinking, family, resolved_from: from }) => ({ model, effort: thinking, ...(family ? { family, resolved_from: from } : {}) });
  const matrix = Object.fromEntries(PROVIDER_IDS.map((provider) => [provider, Object.fromEntries(ROLE_IDS.map((role) => {
    const resolved = providerRoleProfile(provider, role, { profile, overrides, assigned, catalog: catalogs[provider] });
    return [role, { ...named(resolved), source: resolved.source }];
  }))]));
  const lowered = Object.fromEntries(PROVIDER_IDS.map((provider) => [provider, Object.fromEntries(DELEGATE_ROLE_IDS.map((role) => {
    const resolved = providerRoleProfile(provider, role, { profile, overrides, assigned, risk: "low", catalog: catalogs[provider] });
    return resolved.lowered_by_risk ? [role, { up_to: "low", ...named(resolved) }] : null;
  }).filter(Boolean))]));
  // Quién ejecuta cada rol delegado (EJ1, 1.6.0) y de dónde sale: el ajuste del propietario o el reparto por defecto.
  const executors = Object.fromEntries(DELEGATE_ROLE_IDS.map((role) => [role, overrides[role]?.executor
    ? { executor: overrides[role].executor, source: "owner" } : { executor: defaultRoleExecutor(role), source: "default" }]));
  const notices = await modelNotices(root);
  const families = await offeredFamilies(assigned);
  return { profile, ...(declared ? {} : { profile_source: "por defecto: el proyecto no eligió" }), profiles: MODEL_PROFILES, overrides, ...(Object.keys(assigned).length ? { models: assigned } : {}),
    ...(notices.length ? { model_notices: notices } : {}), ...(families.length ? { new_families: families } : {}), launch_memory: launchMemory, ...(Object.keys(onExhausted).length ? { on_exhausted: onExhausted } : {}), matrix, lowered_by_risk: lowered, executors,
    codex_session: await codexSessionAdvice(root, matrix.codex.orchestrator), notes: PROVIDER_NOTES };
}

/**
 * `nilo profile:set --profile P [--role R --model M --effort E --executor X] [--clear] [--launch-memory full|compact]`:
 * cambia el perfil, el ajuste de un rol (con quién lo ejecuta, EJ1) o la memoria del encargo. Valida antes de escribir; un ajuste
 * de rol no se toca al cambiar el perfil. `--on-exhausted` dice qué hacer al agotarse la cuenta elegida, en los dos
 * proveedores o en el de `--provider` (MC6, 1.7.3). Con `--provider P --family G`, `--model` asigna la gama y `--clear` la devuelve a la suya (MD2).
 */
export async function setModelProfile({ project = ".", profile, role, model, effort, executor, clear = false, launchMemory, provider, family, onExhausted } = {}) {
  const root = await resolveProject(project);
  if (family !== undefined || (provider !== undefined && onExhausted === undefined)) {
    if (!family || !provider || role !== undefined || (!clear && !model)) throw new Error("PROFILE-SET-FAMILY: una gama se asigna con --provider P --family G y --model M o --clear, sin --role");
  }
  if (profile === undefined && role === undefined && launchMemory === undefined && family === undefined && onExhausted === undefined) {
    throw new Error(`PROFILE-SET-EMPTY: di --profile (${MODEL_PROFILES.join(", ")}), --role ROL con --model, --effort, --executor o --clear, --provider P --family G con --model o --clear, --on-exhausted (${ON_EXHAUSTED.claude.join(", ")}), o --launch-memory (${LAUNCH_MEMORY.join(", ")})`);
  }
  if (role !== undefined && !clear && model === undefined && effort === undefined && executor === undefined) {
    throw new Error(`PROFILE-SET-EMPTY: --role ${role} necesita --model, --effort, --executor (${ROLE_EXECUTOR_CHOICES.join(", ")}) o --clear`);
  }
  const path = harnessPaths(root).config;
  const config = await readJson(path);
  const runtime = { ...(config.agent_runtime ?? {}) };
  if (profile !== undefined) runtime.profile = profile;
  if (launchMemory !== undefined) runtime.launch_memory = launchMemory;
  if (onExhausted !== undefined) runtime.on_exhausted = { ...(runtime.on_exhausted ?? {}), ...Object.fromEntries((provider ? [provider] : PROVIDER_IDS).map((entry) => [entry, onExhausted])) };
  if (family !== undefined) {
    const own = { ...(runtime.models?.[provider] ?? {}) };
    if (clear) delete own[family]; else own[family] = model;
    const models = { ...(runtime.models ?? {}), [provider]: own };
    if (!Object.keys(own).length) delete models[provider];
    if (Object.keys(models).length) runtime.models = models; else delete runtime.models;
  }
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
  const warnings = [...(onExhausted === "any-account" ? [ANY_ACCOUNT_NOTICE] : []), ...(executor === undefined || clear ? [] : await unknownAccounts(executor))];
  return { status: "configured", ...(warnings.length ? { warnings } : {}), ...await showModelProfile({ project: root }) };
}
