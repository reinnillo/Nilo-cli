import { readJson } from "#core/json";
import { harnessPaths, resolveProject, writeManagedJson } from "#core/paths";
import { t } from "#core/texts";
import { readUsage } from "#runtime/usage-ledger";
import { writeRolesDocument } from "#agents/roles-document";
import { DEFAULT_LAUNCH_MEMORY, DEFAULT_MODEL_PROFILE, DELEGATE_ROLE_IDS, LAUNCH_MEMORY, ON_EXHAUSTED, ROLE_EXECUTOR_CHOICES, chosenExecutor, defaultRoleExecutor, parseExecutor, MODEL_PROFILES, PROFILE_RISKS, PROVIDER_IDS, ROLE_IDS, providerRoleProfile, riskTier } from "#agents/roles";
import { isOwnProfileName, listOwnProfiles, ownProfile, removeMachineProfile, resolveModelProfile, writeMachineProfile } from "#agents/profile-store";
import { CLAUDE_LIMITS_NOTICE, findAccount, readRegistry, sessionAccount, sharedAccounts } from "#autonomy/machine";
import { accountUsedPercent } from "#runtime/account-limits";
import { PROVIDER_EFFORTS, acceptsModel, assignedModelProblems, modelNotice, newFamilies, providerFamilies, readModelCatalog, visibleModels } from "#agents/model-catalog";

/**
 * El perfil de modelos de un proyecto (P1, 22.5.0): `agent_runtime.profile`
 * (`economico`, `equilibrado`, `maxima-calidad`, `adaptativo` o uno propio, PF1,
 * 1.7.3: `#agents/profile-store`) y los ajustes del propietario por rol
 * (`agent_runtime.roles.<rol>.model` y `.effort`, y `.risk.<tramo>` para uno). La tabla de los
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
  const { profile, profiles, profile_base: base } = agentRuntime;
  if (base !== undefined && !MODEL_PROFILES.includes(base)) problems.push(t`profile_base es uno de ${MODEL_PROFILES.join(", ")} (no ${JSON.stringify(base)})`);
  // Uno propio está en el proyecto o, si es de la máquina, trae su base: es lo que rige donde falte (PF1, 1.7.3).
  if (profile !== undefined && !MODEL_PROFILES.includes(profile) && !(isOwnProfileName(profile) && (profiles?.[profile] || MODEL_PROFILES.includes(base)))) {
    problems.push(t`profile es uno de ${MODEL_PROFILES.join(", ")}, o uno tuyo (nilo profile:create) (no ${JSON.stringify(profile)})`);
  }
  if (agentRuntime.launch_memory !== undefined && !LAUNCH_MEMORY.includes(agentRuntime.launch_memory)) {
    problems.push(t`launch_memory es uno de ${LAUNCH_MEMORY.join(", ")} (no ${JSON.stringify(agentRuntime.launch_memory)})`);
  }
  problems.push(...onExhaustedProblems(agentRuntime.on_exhausted));
  if (agentRuntime.save_at !== undefined && !validSaveAt(agentRuntime.save_at)) problems.push(t`save_at es un porcentaje entero entre 1 y 99 (no ${JSON.stringify(agentRuntime.save_at)})`);
  const assignedProblems = assignedModelProblems(agentRuntime.models);
  problems.push(...assignedProblems);
  const assigned = assignedProblems.length ? {} : agentRuntime.models ?? {};
  problems.push(...rolesProblems(agentRuntime.roles, assigned));
  if (profiles === undefined) return problems;
  if (!profiles || typeof profiles !== "object" || Array.isArray(profiles)) return [...problems, t("profiles es un objeto { <nombre>: { base, roles } }")];
  return [...problems, ...Object.entries(profiles).flatMap(([name, value]) => ownProfileProblems(name, value, assigned).map((problem) => `profiles.${name}: ${problem}`))];
}

const validSaveAt = (value) => Number.isInteger(value) && value >= 1 && value <= 99;

const ROLE_FIELDS = Object.freeze(["model", "effort", "executor"]);

/** Los problemas de un perfil propio: su nombre, su base y lo que cambia por rol. */
function ownProfileProblems(name, value, assigned = {}) {
  return [...(isOwnProfileName(name) ? [] : [t`${JSON.stringify(name)} no sirve de nombre: minúsculas, números y guiones, hasta 40, y ninguno de los de Nilo (${MODEL_PROFILES.join(", ")})`]),
    ...(MODEL_PROFILES.includes(value?.base) ? [] : [t`base es uno de ${MODEL_PROFILES.join(", ")} (no ${JSON.stringify(value?.base ?? null)})`]), ...rolesProblems(value?.roles, assigned)];
}

/** Los problemas de unos ajustes por rol, los del proyecto o los de un perfil propio: tienen la misma forma. */
function rolesProblems(roles, assigned) {
  if (roles === undefined) return [];
  if (!roles || typeof roles !== "object" || Array.isArray(roles)) return [t("roles es un objeto { <rol>: { model?, effort?, executor?, risk? } }")];
  return Object.entries(roles).flatMap(([role, entry]) => {
    if (!ROLE_IDS.includes(role)) return [t`roles.${role}: no es un rol (${ROLE_IDS.join(", ")})`];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [t`roles.${role} es { model?, effort?, executor?, risk? }`];
    const { risk, ...always } = entry;
    const problems = roleEntryProblems(`roles.${role}`, role, always, assigned);
    if (risk === undefined) return problems;
    if (role === "orchestrator") return [...problems, t("roles.orchestrator.risk: la sesión principal no tiene un riesgo; varía el de los agentes que lanza")];
    if (!risk || typeof risk !== "object" || Array.isArray(risk)) return [...problems, t`roles.${role}.risk es un objeto { ${PROFILE_RISKS.join("?, ")}? }`];
    return [...problems, ...Object.entries(risk).flatMap(([tier, value]) => (!PROFILE_RISKS.includes(tier) ? [t`roles.${role}.risk.${tier}: el riesgo es uno de ${PROFILE_RISKS.join(", ")}`]
      : !value || typeof value !== "object" || Array.isArray(value) ? [t`roles.${role}.risk.${tier} es { model?, effort?, executor? }`] : roleEntryProblems(`roles.${role}.risk.${tier}`, role, value, assigned)))];
  });
}

/** Los de unos valores de un rol, para siempre o para un tramo de riesgo. */
function roleEntryProblems(at, role, entry, assigned) {
  const problems = [];
  const models = PROVIDER_IDS.flatMap((provider) => [...new Set([...providerFamilies(provider), ...Object.keys(assigned[provider] ?? {})])]);
  const efforts = [...new Set(PROVIDER_IDS.flatMap((provider) => PROVIDER_EFFORTS[provider]))];
  for (const key of Object.keys(entry)) if (!ROLE_FIELDS.includes(key)) problems.push(t`${at}.${key}: sólo model, effort y executor, y risk para variarlos`);
  // Quién lo ejecuta (EJ1, 1.6.0); el orchestrator es la sesión misma.
  if (entry.executor !== undefined && role === "orchestrator") problems.push(t`${at}.executor: el orchestrator es la sesión principal, no se delega`);
  else if (entry.executor !== undefined && !parseExecutor(entry.executor)) {
    problems.push(t`${at}.executor: ${JSON.stringify(entry.executor)} no es un ejecutor (${ROLE_EXECUTOR_CHOICES.join(", ")}, una cuenta como claude:trabajo, o una lista por orden de preferencia separada por comas)`);
  }
  if (entry.model !== undefined && !PROVIDER_IDS.some((provider) => acceptsModel(provider, entry.model, assigned))) problems.push(t`${at}.model: ${JSON.stringify(entry.model)} no es un modelo admitido (${models.join(", ")}, o un modelo concreto de Codex de una de sus gamas, como gpt-6.2-sol); una gama nueva se declara antes con nilo profile:set --provider P --family G --model M`);
  if (entry.effort !== undefined && !efforts.includes(entry.effort)) problems.push(t`${at}.effort: ${JSON.stringify(entry.effort)} no es un esfuerzo admitido (${efforts.join(", ")})`);
  // El orchestrator es la sesión principal: su esfuerzo va en effortLevel de Claude Code, que no admite max.
  if (role === "orchestrator" && entry.effort === "max") problems.push(t`${at}.effort: max no lo admite la sesión de Claude Code (effortLevel); usa high`);
  return problems;
}

/** Los problemas de `agent_runtime.on_exhausted` (MC6, 1.7.3); vacío si es válido. */
function onExhaustedProblems(value) {
  if (value === undefined) return [];
  if (!value || typeof value !== "object" || Array.isArray(value)) return [t("on_exhausted es un objeto { claude?, codex? }")];
  return Object.entries(value).flatMap(([provider, choice]) => (!ON_EXHAUSTED[provider] ? [t`on_exhausted.${provider}: no es un proveedor (${PROVIDER_IDS.join(", ")})`]
    : ON_EXHAUSTED[provider].includes(choice) ? []
      : choice === "any-account" ? [t`on_exhausted.${provider}: any-account no se ofrece, porque las condiciones de OpenAI prohíben eludir sus límites de uso y saltar a otra cuenta tuya al agotar una lo haría; usa wait u other-provider, y any-account sólo con --provider claude`]
        : [t`on_exhausted.${provider} es uno de ${ON_EXHAUSTED[provider].join(", ")} (no ${JSON.stringify(choice)})`]));
}

const ANY_ACCOUNT_NOTICE = t`any-account sigue con otra cuenta tuya de Claude cuando la elegida se agota. ${CLAUDE_LIMITS_NOTICE} Se quita con nilo profile:set --on-exhausted wait --provider claude`;

/**
 * El ejecutor que escribió el propietario, con cada cuenta por su nombre completo
 * (CU4, 1.7.4): vale el corto (`claude:rein`, o `rein`) si sólo puede ser de una, y uno que
 * esta máquina no conoce se rechaza. Lo que ya estaba guardado no se toca: el
 * proyecto puede venir de otra máquina con otras cuentas.
 */
async function fullExecutor(value) {
  const entries = await Promise.all(String(value).split(",").map((entry) => entry.trim()).map(async (entry) => {
    const [parsed] = parseExecutor(entry) ?? [];
    if (parsed?.account) return (await findAccount(parsed.account, { provider: parsed.provider })).key;
    if (parsed || !/^[\w.-]+$/.test(entry)) return entry;
    return findAccount(entry).then((account) => account.key, (error) => { if (error.code === "ACCOUNT-AMBIGUOUS") throw error; return entry; });
  }));
  return entries.join(",");
}
/** Lo que el proyecto eligió: su perfil (`equilibrado` si no eligió) por su nombre y resuelto (`definition`), sus ajustes por rol, sus gamas asignadas y la memoria del encargo (`compact` si no eligió). */
export async function projectModelProfile(root) {
  const runtime = (await readJson(harnessPaths(root).config).catch(() => null))?.agent_runtime ?? {};
  const definition = await resolveModelProfile(runtime);
  return { profile: definition.name, definition, own: await listOwnProfiles(runtime),
    overrides: runtime.roles && typeof runtime.roles === "object" && !Array.isArray(runtime.roles) ? runtime.roles : {},
    assigned: runtime.models && assignedModelProblems(runtime.models).length === 0 ? runtime.models : {},
    save_at: validSaveAt(runtime.save_at) ? runtime.save_at : null,
    on_exhausted: onExhaustedProblems(runtime.on_exhausted).length === 0 ? runtime.on_exhausted ?? {} : {},
    launch_memory: LAUNCH_MEMORY.includes(runtime.launch_memory) ? runtime.launch_memory : DEFAULT_LAUNCH_MEMORY, declared: runtime.profile !== undefined };
}

/**
 * El perfil efectivo de un rol en el proyecto: el único camino con que lo leen el
 * lanzamiento, los perfiles nativos y la sesión. Si el propietario pidió ahorrar
 * (`save_at`, PF2, 1.7.3) y `account`, la que lo va a correr, pasó ese porcentaje de
 * su cupo, las tareas de riesgo bajo y medio bajan un nivel, y `saving` lo dice.
 * Sin dato de cupo no actúa. `account` es, por defecto, la de esta sesión.
 */
export async function projectRoleProfile(root, provider, role, { risk = null, account, saving = true } = {}) {
  const { definition, overrides, assigned, save_at: saveAt } = await projectModelProfile(root);
  const spending = saving && saveAt && ["low", "medium"].includes(riskTier(risk)) ? await overSaveAt(provider, account, saveAt) : null;
  const profile = providerRoleProfile(provider, role, { risk, profile: definition, overrides, assigned, catalog: await readModelCatalog(provider), saving: Boolean(spending) });
  return profile.saved_from ? { ...profile, saving: { ...spending, why: t`${spending.account} lleva el ${spending.used_percent} % de su cupo y pediste ahorrar desde el ${saveAt} %` } } : profile;
}

/** La cuenta y lo que lleva gastado si pasó el umbral, o null. */
async function overSaveAt(provider, account, saveAt) {
  const name = account ?? await sessionAccount(provider);
  const used = name ? await accountUsedPercent(provider, name) : null;
  return used !== null && used >= saveAt ? { account: `${provider}:${name}`, used_percent: used, save_at: saveAt } : null;
}

/** Lo que un proveedor no deja fijar al rol: en Codex los subagentes heredan el modelo de la sesión. */
const PROVIDER_NOTES = Object.freeze({
  codex: t("los subagentes de Codex heredan el modelo de la sesión: en la sesión interactiva es una recomendación, y el riesgo de la tarea no lo cambia; en los runs que lanza Nilo se fija por argumentos"),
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
    ...(last && recommended.model && last.model !== recommended.model ? { diverges: true, why: t`la última sesión de Codex corrió ${last.model} y el perfil recomienda ${recommended.model}: cámbialo en tu configuración de Codex (model) si quieres seguirlo` } : {}) };
}

const NOTICE_TEXT = Object.freeze({
  "family-missing": ({ family, model }) => t`la gama ${family} ya no está entre los modelos que ofrece Codex: ${model ? t`corre con ${model}` : t("corre con el modelo por defecto de su CLI")}`,
  "model-retiring": ({ model, retires_at: at }) => t`Codex retira ${model}${at ? t` el ${at.slice(0, 10)}` : ""}`,
  "model-unlisted": ({ model }) => t`${model} no está entre los modelos que ofrece Codex: puede no lanzarse`,
});

/**
 * Lo que el catálogo de un proveedor dice de los modelos que usa el proyecto y
 * el propietario debe decidir (MD2, 1.6.1): una gama que ya no se ofrece, un
 * modelo que se retira o uno que no existe, con el comando que lo arregla. Con
 * `launched`, sólo los de roles que puede ejecutar esa CLI.
 */
export async function modelNotices(root, { launched = false } = {}) {
  const { definition, overrides, assigned } = await projectModelProfile(root);
  const notices = new Map();
  // El perfil propio de otra máquina (PF1, 1.7.3): se trabaja con su base, y se dice.
  if (definition.source === "missing") notices.set("profile", { kind: "profile-missing", profile: definition.name, base: definition.base,
    detail: t`el proyecto usa el perfil ${definition.name}, que no está en esta máquina: mientras tanto se usa ${definition.base}, del que parte`, command: `nilo profile:create --name ${definition.name} --from ${definition.base}` });
  for (const provider of PROVIDER_IDS) {
    const catalog = await readModelCatalog(provider);
    if (!catalog) continue;
    const roles = launched ? DELEGATE_ROLE_IDS.filter((role) => (parseExecutor(chosenExecutor(role, { profile: definition, overrides })?.executor ?? defaultRoleExecutor(role)) ?? []).some((entry) => entry.choice === "other" || entry.provider === provider)) : ROLE_IDS;
    for (const role of roles) {
      const resolved = providerRoleProfile(provider, role, { profile: definition, overrides, assigned, catalog });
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

/**
 * Los roles a los que el proyecto fijó quién los ejecuta: no entran en el reparto entre cuentas (CU2, 1.7.4).
 * Cada uno con las órdenes que lo sueltan: `--clear` quita el ajuste entero, así que su modelo y su esfuerzo se vuelven a poner.
 */
export async function fixedExecutors(project) {
  const { definition, overrides } = await projectModelProfile(project);
  return DELEGATE_ROLE_IDS.flatMap((role) => [null, ...PROFILE_RISKS].flatMap((risk) => [[overrides[role], ""], [definition.source === "nilo" ? null : definition.roles?.[role], ` --name ${definition.name}`]]
    .flatMap(([entry, own]) => {
      const { executor, model, effort } = (risk ? entry?.risk?.[risk] : entry) ?? {};
      if (!executor) return [];
      const target = `nilo profile:set${own} --role ${role}${risk ? ` --risk ${risk}` : ""}`;
      const kept = [["--model", model], ["--effort", effort]].filter(([, value]) => value).map(([flag, value]) => ` ${flag} ${value}`).join("");
      return [{ role, ...(risk ? { risk } : {}), executor, commands: [`${target} --clear`, ...(kept ? [`${target}${kept}`] : [])] }];
    })));
}

/** `nilo profile:show`: el perfil efectivo por proveedor y rol, y de dónde sale cada valor. */
export async function showModelProfile({ project = "." } = {}) {
  const root = await resolveProject(project);
  const { profile, definition, own, overrides, assigned, declared, launch_memory: launchMemory, on_exhausted: onExhausted, save_at: saveAt } = await projectModelProfile(root);
  const catalogs = Object.fromEntries(await Promise.all(PROVIDER_IDS.map(async (provider) => [provider, await readModelCatalog(provider)])));
  // La gama y de dónde sale su modelo, sólo donde lo resuelve Nilo (MD1, 1.6.1): en Claude el alias es la gama.
  const named = ({ model, thinking, family, resolved_from: from }) => ({ model, effort: thinking, ...(family ? { family, resolved_from: from } : {}) });
  const matrix = Object.fromEntries(PROVIDER_IDS.map((provider) => [provider, Object.fromEntries(ROLE_IDS.map((role) => {
    const resolved = providerRoleProfile(provider, role, { profile: definition, overrides, assigned, catalog: catalogs[provider] });
    return [role, { ...named(resolved), source: resolved.source }];
  }))]));
  // Lo que cambia con el riesgo (PF1, 1.7.3), sólo donde cambia; `lowered_by_risk` es su tramo bajo, con la forma de 22.5.0.
  const byRisk = Object.fromEntries(PROVIDER_IDS.map((provider) => [provider, Object.fromEntries(DELEGATE_ROLE_IDS.map((role) => [role, Object.fromEntries(PROFILE_RISKS.map((tier) => {
    const resolved = providerRoleProfile(provider, role, { profile: definition, overrides, assigned, risk: tier, catalog: catalogs[provider] });
    return resolved.risk_tier ? [tier, named(resolved)] : null;
  }).filter(Boolean))]).filter(([, tiers]) => Object.keys(tiers).length))]));
  const lowered = Object.fromEntries(PROVIDER_IDS.map((provider) => [provider, Object.fromEntries(Object.entries(byRisk[provider]).filter(([, tiers]) => tiers.low).map(([role, tiers]) => [role, { up_to: "low", ...tiers.low }]))]));
  // Quién ejecuta cada rol delegado (EJ1, 1.6.0) y de dónde sale: el ajuste del propietario o el reparto por defecto.
  const executors = Object.fromEntries(DELEGATE_ROLE_IDS.map((role) => {
    const chosen = (risk) => chosenExecutor(role, { profile: definition, overrides, risk }) ?? { executor: defaultRoleExecutor(role), source: "default" };
    const always = chosen(null);
    const tiers = PROFILE_RISKS.map((tier) => [tier, chosen(tier).executor]).filter(([, executor]) => executor !== always.executor);
    return [role, { ...always, ...(tiers.length ? { by_risk: Object.fromEntries(tiers) } : {}) }];
  }));
  // Los que no están fijados los reparte Nilo entre las cuentas que ofreció el propietario (CU2, 1.7.4).
  const shared = sharedAccounts(await readRegistry().catch(() => null));
  if (shared.length) for (const [role, entry] of Object.entries(executors)) if (entry.source === "default") executors[role] = { executor: "shared", source: "share" };
  const notices = await modelNotices(root);
  const families = await offeredFamilies(assigned);
  return { profile, ...(declared ? {} : { profile_source: t("por defecto: el proyecto no eligió") }), ...(definition.source === "nilo" ? {} : { profile_base: definition.base }), profiles: [...MODEL_PROFILES, ...own.map((entry) => entry.name)],
    ...(own.length ? { own_profiles: own.map(({ name, base, roles, source }) => ({ name, base, roles, where: source })) } : {}), overrides, ...(Object.keys(assigned).length ? { models: assigned } : {}),
    ...(notices.length ? { model_notices: notices } : {}), ...(families.length ? { new_families: families } : {}), launch_memory: launchMemory, ...(Object.keys(onExhausted).length ? { on_exhausted: onExhausted } : {}),
    ...(saveAt ? { save_at: saveAt, saving: (await Promise.all(PROVIDER_IDS.map((provider) => overSaveAt(provider, undefined, saveAt)))).filter(Boolean) } : {}), matrix, by_risk: byRisk, lowered_by_risk: lowered, executors, ...(shared.length ? { shared_accounts: shared } : {}),
    codex_session: await codexSessionAdvice(root, matrix.codex.orchestrator), notes: PROVIDER_NOTES };
}

/**
 * `nilo profile:set --profile P [--role R --model M --effort E --executor X] [--clear] [--launch-memory full|compact]`:
 * cambia el perfil, el ajuste de un rol (con quién lo ejecuta, EJ1) o la memoria del encargo. Con `--risk`, el ajuste sólo vale
 * para las tareas de ese riesgo, y con `--name` cambia un perfil propio en vez del proyecto (PF1, 1.7.3). Valida antes de escribir; un ajuste
 * de rol no se toca al cambiar el perfil. `--on-exhausted` dice qué hacer al agotarse la cuenta elegida, en los dos
 * proveedores o en el de `--provider` (MC6, 1.7.3). Con `--provider P --family G`, `--model` asigna la gama y `--clear` la devuelve a la suya (MD2).
 */
export async function setModelProfile({ project = ".", profile, role, model, effort, executor, clear = false, launchMemory, provider, family, onExhausted, risk, name, saveAt } = {}) {
  const root = await resolveProject(project);
  if (risk !== undefined && role === undefined) throw new Error(t("PROFILE-SET-RISK: --risk va con --role: dice para qué tareas vale ese ajuste"));
  if (risk !== undefined && !PROFILE_RISKS.includes(risk)) throw new Error(t`PROFILE-SET-RISK: --risk es uno de ${PROFILE_RISKS.join(", ")} (docs cuenta como low; critical y l5, como high)`);
  if (name !== undefined && (role === undefined || [profile, launchMemory, provider, family, onExhausted, saveAt].some((value) => value !== undefined))) {
    throw new Error(t("PROFILE-SET-NAME: --name cambia un perfil tuyo: va con --role y --model, --effort, --executor o --clear. Para usarlo en el proyecto: --profile"));
  }
  if (family !== undefined || (provider !== undefined && onExhausted === undefined)) {
    if (!family || !provider || role !== undefined || (!clear && !model)) throw new Error(t("PROFILE-SET-FAMILY: una gama se asigna con --provider P --family G y --model M o --clear, sin --role"));
  }
  if (profile === undefined && role === undefined && launchMemory === undefined && family === undefined && onExhausted === undefined && saveAt === undefined) {
    throw new Error(t`PROFILE-SET-EMPTY: di --profile (${MODEL_PROFILES.join(", ")}), --role ROL con --model, --effort, --executor o --clear, --provider P --family G con --model o --clear, --on-exhausted (${ON_EXHAUSTED.claude.join(", ")}), --save-at PORCENTAJE|off, o --launch-memory (${LAUNCH_MEMORY.join(", ")})`);
  }
  if (role !== undefined && !clear && model === undefined && effort === undefined && executor === undefined) {
    throw new Error(t`PROFILE-SET-EMPTY: --role ${role} necesita --model, --effort, --executor (${ROLE_EXECUTOR_CHOICES.join(", ")}) o --clear`);
  }
  const chosenBy = executor === undefined || clear ? undefined : await fullExecutor(executor);
  const path = harnessPaths(root).config;
  const config = await readJson(path);
  const runtime = { ...(config.agent_runtime ?? {}) };
  if (profile !== undefined) {
    const chosen = await ownProfile(runtime, profile);
    // El de otra máquina no se elige a ciegas; el que el proyecto ya usa se puede volver a pedir.
    if (isOwnProfileName(profile) && !chosen && profile !== runtime.profile) throw new Error(t`PROFILE-INVALID: profile es uno de ${MODEL_PROFILES.join(", ")}, o uno tuyo; ${profile} no existe: créalo con nilo profile:create --name ${profile}`);
    runtime.profile = profile;
    if (chosen?.source === "machine") runtime.profile_base = chosen.base; else if (MODEL_PROFILES.includes(profile) || chosen) delete runtime.profile_base;
  }
  if (launchMemory !== undefined) runtime.launch_memory = launchMemory;
  if (saveAt === "off") delete runtime.save_at; else if (saveAt !== undefined) runtime.save_at = /^\d+$/.test(String(saveAt)) ? Number(saveAt) : saveAt;
  if (onExhausted !== undefined) runtime.on_exhausted = { ...(runtime.on_exhausted ?? {}), ...Object.fromEntries((provider ? [provider] : PROVIDER_IDS).map((entry) => [entry, onExhausted])) };
  if (family !== undefined) {
    const own = { ...(runtime.models?.[provider] ?? {}) };
    if (clear) delete own[family]; else own[family] = model;
    const models = { ...(runtime.models ?? {}), [provider]: own };
    if (!Object.keys(own).length) delete models[provider];
    if (Object.keys(models).length) runtime.models = models; else delete runtime.models;
  }
  if (role !== undefined) {
    const change = { clear, risk, values: { ...(model !== undefined ? { model } : {}), ...(effort !== undefined ? { effort } : {}), ...(chosenBy !== undefined ? { executor: chosenBy } : {}) } };
    if (name !== undefined) return setOwnProfile(root, { path, config, runtime, name, role, change });
    const roles = changedRoles(runtime.roles, role, change);
    if (Object.keys(roles).length) runtime.roles = roles; else delete runtime.roles;
  }
  await writeRuntime(root, path, config, runtime);
  const warnings = onExhausted === "any-account" ? [ANY_ACCOUNT_NOTICE] : [];
  return { status: "configured", ...(warnings.length ? { warnings } : {}), ...await showModelProfile({ project: root }) };
}

/** Unos ajustes por rol con el de `role` cambiado: para siempre o, con `risk`, para ese tramo. Un rol o un tramo que se queda sin nada, sale. */
function changedRoles(current, role, { clear, risk, values }) {
  const roles = structuredClone(current ?? {});
  const entry = roles[role] ?? {};
  if (risk) {
    const tiers = { ...(entry.risk ?? {}), [risk]: clear ? {} : { ...(entry.risk?.[risk] ?? {}), ...values } };
    if (!Object.keys(tiers[risk]).length) delete tiers[risk];
    if (Object.keys(tiers).length) entry.risk = tiers; else delete entry.risk;
    roles[role] = entry;
  } else roles[role] = clear ? {} : { ...entry, ...values };
  if (!Object.keys(roles[role]).length) delete roles[role];
  return roles;
}

/** Valida y escribe `agent_runtime`, y con él ROLES.md. */
async function writeRuntime(root, path, config, runtime) {
  const problems = modelProfileProblems(runtime);
  if (problems.length) throw new Error(`PROFILE-INVALID: ${problems.join("; ")}`);
  // Un cambio gobernado de la config no es deriva: la vía común lo reestampa en el manifest.
  await writeManagedJson(path, { ...config, agent_runtime: runtime });
  await writeRolesDocument(root, runtime);
}

/** Guarda un perfil propio donde vive: en la config del proyecto o en la máquina. */
async function saveOwnProfile(root, { path, config, runtime }, { name, base, roles, source }) {
  const problems = ownProfileProblems(name, { base, roles }, runtime.models ?? {});
  if (problems.length) throw new Error(`PROFILE-INVALID: ${problems.join("; ")}`);
  if (source === "project") return writeRuntime(root, path, config, { ...runtime, profiles: { ...(runtime.profiles ?? {}), [name]: { base, roles } } });
  await writeMachineProfile({ name, base, roles });
  // ROLES.md cuenta el perfil efectivo: si es el de este proyecto, ha cambiado.
  if (runtime.profile === name) await writeRolesDocument(root, runtime);
}

const ELSEWHERE = t("Los demás proyectos que lo usan lo aplican desde el próximo agente que lancen; el modelo de su sesión principal, con nilo agents:integration --apply");

async function setOwnProfile(root, { path, config, runtime, name, role, change }) {
  const found = await ownProfile(runtime, name);
  if (!found) throw new Error(t`PROFILE-UNKNOWN: ${name} no es un perfil tuyo${MODEL_PROFILES.includes(name) ? t(": es de Nilo y no cambia; parte de él con nilo profile:create --name NOMBRE --from ") + name : t`; créalo con nilo profile:create --name ${name}`}`);
  await saveOwnProfile(root, { path, config, runtime }, { ...found, roles: changedRoles(found.roles, role, change) });
  return { status: "configured", changed: name, ...(found.source === "machine" ? { note: ELSEWHERE } : {}), ...await showModelProfile({ project: root }) };
}

/**
 * `nilo profile:create --name N [--from P] [--local]` (PF1, 1.7.3): un perfil del
 * propietario que parte de otro. Partir de uno propio copia sus cambios: la base
 * siempre es uno de Nilo, así que ninguno depende de que otro siga existiendo.
 */
export async function createModelProfile({ project = ".", name, from = DEFAULT_MODEL_PROFILE, local = false } = {}) {
  const root = await resolveProject(project);
  const path = harnessPaths(root).config;
  const config = await readJson(path);
  const runtime = config.agent_runtime ?? {};
  if (!name) throw new Error(t("PROFILE-NAME-REQUIRED: di --name NOMBRE"));
  if (await ownProfile(runtime, name)) throw new Error(t`PROFILE-EXISTS: ya tienes un perfil ${name}; cámbialo con nilo profile:set --name ${name} --role ROL …`);
  const origin = MODEL_PROFILES.includes(from) ? { base: from, roles: {} } : await ownProfile(runtime, from);
  if (!origin) throw new Error(t`PROFILE-UNKNOWN: no hay un perfil ${from} del que partir (${[...MODEL_PROFILES, ...(await listOwnProfiles(runtime)).map((entry) => entry.name)].join(", ")})`);
  await saveOwnProfile(root, { path, config, runtime }, { name, base: origin.base, roles: structuredClone(origin.roles), source: local ? "project" : "machine" });
  return { status: "created", name, base: origin.base, where: local ? "project" : "machine", roles: origin.roles,
    next: { change: `nilo profile:set --name ${name} --role developer --risk high --model opus`, use: `nilo profile:set --profile ${name}` } };
}

/** `nilo profile:delete --name N`: lo borra. El que este proyecto usa no se borra sin elegir antes otro. */
export async function deleteModelProfile({ project = ".", name } = {}) {
  const root = await resolveProject(project);
  const path = harnessPaths(root).config;
  const config = await readJson(path);
  const runtime = config.agent_runtime ?? {};
  const found = await ownProfile(runtime, name);
  if (!found) throw new Error(t`PROFILE-UNKNOWN: ${name ?? t("sin --name")} no es un perfil tuyo`);
  if (runtime.profile === name) throw new Error(t`PROFILE-IN-USE: este proyecto usa ${name}; elige antes otro con nilo profile:set --profile ${found.base}`);
  if (found.source === "project") {
    const { [name]: _removed, ...profiles } = runtime.profiles;
    const { profiles: _all, ...rest } = runtime;
    await writeRuntime(root, path, config, Object.keys(profiles).length ? { ...rest, profiles } : rest);
  } else await removeMachineProfile(name);
  return { status: "deleted", name, base: found.base, where: found.source, ...(found.source === "machine" ? { note: t`si otro proyecto lo usa, sigue con ${found.base} y lo avisa` } : {}) };
}
