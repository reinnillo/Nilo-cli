import { observeProvider } from "#agents/external-agents";
import { EXTERNAL_AGENTS, EXTERNAL_PROVIDERS } from "#agents/external-catalog";
import { accountKey, describePause, providerAccount, providerEnvironment, providerPause, readProviderState, roleConfinement } from "#agents/external-providers";
import { DELEGATE_ROLE_IDS, PROFILE_RISKS, chosenExecutor, defaultRoleExecutor, parseExecutor } from "#agents/roles";
import { projectModelProfile } from "#agents/model-profile";
import { either, t } from "#core/texts";
import { externalConsentVerdict, readHumanGate } from "#work/human-gate";
import { agentIntegrationStatus } from "#agents/hooks";
import { rememberedHookTrust } from "#agents/hook-trust";
import { accountShare } from "#agents/account-share";
import { DEFAULT_ACCOUNT, namedAccounts, parseAccount, readRegistry, sessionAccount, sharedAccounts } from "#autonomy/machine";

/**
 * Quién ejecuta un rol (E1, 22.5.0): una sola decisión, que leen
 * `delegation:add`, `next`, el lote y `nilo explore`.
 *
 * Quién ejecuta cada rol lo decide el propietario por rol (EJ1, 1.6.0):
 * `agent_runtime.roles.<rol>.executor` es `principal` (el subagente de la sesión
 * que delega), `other` (la CLI que no es la principal) o un proveedor, que corre
 * como subagente si es el de la sesión y como run de rol si no. Sin ajuste, el
 * reparto de E1 (22.5.0): developer y explorer a la otra CLI, para cuidar el
 * consumo de la cuenta principal, y el resto a la sesión. La principal es el
 * proveedor de la sesión del orchestrator que delega: la regla es simétrica. Esa
 * decisión es permanente: no se pregunta por initiative (E3); un «no» que el
 * propietario ya dio en una initiative a ese proveedor se respeta en ella.
 *
 * Una CLI ejecuta un rol si, según su última observación vigente, está
 * instalada y con la sesión de la cuenta iniciada; su invocación de rol y la
 * protección de Nilo (gate, guarda de Git, claim y credenciales) están
 * contrastadas (`roleRuns` del catálogo) y, en este proyecto, instaladas; y no
 * está en pausa. Si ninguna puede, el rol va al subagente de la sesión principal
 * con el motivo: no es un camino roto que se conserva, es la ruta del rol cuando
 * su ejecutor no puede correr, y se ve. La delegación siguiente vuelve a la otra
 * CLI en cuanto pueda.
 *
 * Lo que se reparte son cuentas, no proveedores (MC6, 1.7.3): el ejecutor puede
 * nombrar una (`claude:trabajo`) y ser una lista por orden de preferencia, de la
 * que se usa la primera que pueda. Otra cuenta del proveedor de la sesión exige
 * otro proceso, porque el host ejecuta sus subagentes siempre con la suya: corre
 * como run de rol. Si la elegida agotó su cupo manda `agent_runtime.on_exhausted`
 * de su proveedor: esperarla (`wait`, por defecto), otro proveedor
 * (`other-provider`) o, sólo en Claude, otra cuenta suya (`any-account`). Un
 * ejecutor de los de antes sin ese ajuste sigue volviendo a la sesión.
 *
 * Un rol al que el propietario no fijó ejecutor entra en el reparto entre sus
 * cuentas si lo activó (`nilo account:share`, CU2, 1.7.4): los candidatos son las
 * que ofreció, en el orden de `#agents/account-share`, y se recorren igual.
 *
 * Decidir no arranca ninguna CLI (lo llama `next`, que corre en un hook): sólo
 * lee lo observado. Observar lo hacen los comandos (`refreshObservations`).
 */

/** Cuánto vale una observación de una CLI: pasado esto, se vuelve a observar antes de darle un rol. */
export const OBSERVATION_TTL_MS = 24 * 60 * 60_000;

const fresh = (state, now) => Number.isFinite(Date.parse(state?.observed_at)) && now - Date.parse(state.observed_at) < OBSERVATION_TTL_MS;

/** Por qué una cuenta no puede ejecutar el rol ahora, o null si puede. */
export async function accountUnavailability(root, { provider, account }, { initiative, now, env }) {
  const agent = EXTERNAL_AGENTS[provider];
  let warning = null;
  if (!agent.roleRuns?.verified) return { code: "not-verified", why: t`${agent.name} no ejecuta roles: ${agent.roleRuns?.why ?? t("su invocación de rol no está contrastada")}` };
  if (!(await connected(provider, account, env))) return { code: "account-missing", why: t`la cuenta ${accountKey(provider, account)} no está conectada en esta máquina` };
  const state = await readProviderState(root, provider, { account });
  if (!fresh(state, now)) return { code: "observation-stale", why: t`${agent.name} no tiene una observación vigente (de menos de 24 h): se observa al delegar o con nilo doctor` };
  if (!state.installed) return { code: "not-installed", why: t`${agent.name} no está instalada: ${state.missing?.reason ?? t("no respondió")}` };
  if (state.logged_in === false) return { code: "logged-out", why: t`la sesión de la cuenta de ${agent.name} no está iniciada (${agent.auth?.login ?? t("inicia sesión")})` };
  // Lo que la CLI contestó vale mientras no cambie nada de lo que depende (CD1, 1.8.6); si cambió, se lee de su
  // configuración sin arrancarla. Un desconocido conserva sólo una confianza previa; una revocación explícita la invalida.
  if (agent.roleRuns.hookTrust) {
    const current = state.hooks_trust?.config ? await rememberedHookTrust(root, provider, state.hooks_trust, { env: (await providerEnvironment(root, provider, { env, account })).env }) : { hooks: "unknown", why: t("la observación anterior no identifica su configuración") };
    const previouslyTrusted = state.hooks === "trusted" || state.hooks_last_confirmed === "trusted";
    if (current.hooks === "untrusted" || (current.hooks === "unknown" && (state.hooks === "untrusted" || !previouslyTrusted))) {
      const reason = current.hooks === "untrusted" ? current.why : state.hooks_trust?.why ?? t("su confianza no está observada");
      const remedy = current.remedy ?? state.hooks_trust?.remedy ?? t("confía el proyecto y aprueba los hooks de Nilo en la CLI, una vez y por el propietario");
      return { code: "hooks-untrusted", why: t`${agent.name} no correrá los hooks de Nilo en este proyecto: ${reason}; ${remedy}` };
    }
    if (!current.verified) warning = { code: "hooks-unverified", why: current.hooks === "unknown"
      ? t`${agent.name}: no se puede comprobar ahora la confianza de los hooks (${current.why}); se conserva la observación anterior sin afirmar protección efectiva`
      : t`${agent.name}: la aprobación está registrada, pero no se puede comprobar que la firma siga vigente ni que el host ejecute el hook` };
  }
  if (state.confinement?.write === "unavailable") return { code: "confinement-down", why: t`el aislamiento de ${agent.name} no arrancó en esta máquina` };
  const pause = await providerPause(root, provider, { now, account, env });
  if (pause) return { code: "paused", pause: { ...pause, account }, until: pause.until ?? null, why: t`${agent.name} está en pausa: ${describePause(agent, pause)}` };
  if (agent.roleRuns.protection.length && (await agentIntegrationStatus(root)).status !== "current") {
    return { code: "protection-missing", why: t`los hooks de protección de Nilo para ${agent.name} no están al día en este proyecto (nilo agents:integration --apply)` };
  }
  if (initiative) {
    const verdict = externalConsentVerdict(await readHumanGate(root, initiative).catch(() => null), provider);
    if (verdict.state === "denied") return { code: "denied", why: t`el propietario dijo que no a ${agent.name} en ${initiative}: se respeta en esta initiative` };
  }
  return warning ? { warning } : null;
}

/** ¿Tiene esta máquina la cuenta? La de su CLI, siempre: si no ha iniciado sesión, lo dice su observación. */
const connected = async (provider, account, env) => !account || account === DEFAULT_ACCOUNT
  || (await namedAccounts(env)).some((entry) => entry.provider === provider && entry.name === account);

/** Lo que el propietario eligió para `role` (EJ1, 1.6.0), en su ajuste o en su perfil y para el riesgo de la tarea (PF1, 1.7.3), o el valor por defecto. */
async function executorChoice(root, role, risk = null) {
  const { profile, definition, overrides, on_exhausted: onExhausted } = await projectModelProfile(root);
  const chosen = chosenExecutor(role, { profile: definition, overrides, risk });
  const own = chosen?.executor;
  const choice = own ?? defaultRoleExecutor(role);
  const entries = parseExecutor(choice) ?? parseExecutor(defaultRoleExecutor(role));
  return { choice, owned: Boolean(own), ...(chosen?.source === "profile" ? { profile } : {}), entries, onExhausted, simple: entries.length === 1 && !entries[0].account };
}

/** Qué hacer al agotarse una de las que se reparten: seguir con las demás ofrecidas, y en Codex sólo con otro proveedor. */
const SHARED_ON_EXHAUSTED = Object.freeze({ claude: "any-account", codex: "other-provider" });

/** Quién corre `role` y a quién se puede acudir: lo que fijó el propietario, el reparto entre sus cuentas o el valor por defecto. */
async function planned(root, { role, principal, risk, detached = false, now, env, ...context }) {
  const choice = await executorChoice(root, role, risk);
  const share = choice.owned ? null : await accountShare(root, { role, principal, detached, now, env, ...context });
  if (!share) return { choice, targets: await targetsOf(choice.entries, { principal, detached, env }) };
  return { choice: { ...choice, onExhausted: SHARED_ON_EXHAUSTED, simple: false, shared: share.why },
    targets: share.accounts.map((key) => (key === share.mine ? { provider: principal, account: null, session: true } : { provider: parseAccount(key).provider, account: parseAccount(key).name })) };
}

/**
 * Las cuentas de un ejecutor, en orden: `{ provider, account, session }`, con
 * `account` null si vale la del proyecto y `session` si es la propia sesión, que
 * lo corre como subagente. Quien no tiene sesión (`detached`) lanza la de su
 * proveedor como cualquier otra.
 */
async function targetsOf(entries, { principal, detached = false, env }) {
  const own = { provider: principal, account: null, session: !detached };
  const mine = detached ? null : await sessionAccount(principal, env);
  return entries.flatMap((entry) => {
    if (entry.choice === "principal") return [own];
    if (entry.choice === "other") return EXTERNAL_PROVIDERS.filter((provider) => provider !== principal).map((provider) => ({ provider, account: null }));
    if (entry.provider === principal && (entry.account === null || entry.account === mine)) return [own];
    return [{ provider: entry.provider, account: entry.account }];
  });
}

/**
 * ¿Se puede seguir con `target` si ya se agotó `spent`? Lo dice el ajuste del
 * proveedor agotado (MC6, 1.7.3). Sin ajuste, un ejecutor de los de antes sigue
 * como hasta 1.7.2, que sólo podía volver a la sesión de otro proveedor.
 */
function follows(target, spent, { onExhausted, simple }) {
  const policy = onExhausted[spent.provider] ?? (simple ? "other-provider" : "wait");
  return policy === "any-account" && spent.provider === "claude" ? true : policy === "wait" ? false : target.provider !== spent.provider;
}

/** Las cuentas que el ajuste añade al agotarse una: las demás de Claude, u otro proveedor. */
async function substitutes(spent, { onExhausted }, { principal, env }) {
  const policy = onExhausted[spent.provider];
  if (policy === "any-account") return (await namedAccounts(env)).filter((entry) => entry.provider === spent.provider).map((entry) => ({ provider: entry.provider, account: entry.name }));
  if (policy === "other-provider") return EXTERNAL_PROVIDERS.filter((provider) => provider !== spent.provider && provider !== principal).map((provider) => ({ provider, account: null }));
  return [];
}

const where = ({ provider, account }) => `${EXTERNAL_AGENTS[provider]?.name ?? provider}${account && account !== DEFAULT_ACCOUNT ? t` con la cuenta ${account}` : ""}`;

/**
 * El recorrido de los candidatos, el mismo para lo que delega la sesión y lo que
 * lanza Nilo: la primera cuenta que pueda (`chosen`), la sesión (`session`), o la
 * agotada que se espera (`waiting`), con lo que se descartó y por qué.
 */
async function walk(root, targets, choice, { principal, initiative, now, env, veto = () => null }) {
  const candidates = [];
  const spent = [];
  const seen = new Set();
  const queue = [...targets];
  for (let index = 0; index < queue.length; index += 1) {
    const target = queue[index];
    if (spent.some((entry) => !follows(target, entry, choice))) continue;
    if (target.session) return { session: true, candidates };
    const account = target.account ?? (EXTERNAL_AGENTS[target.provider]?.roleRuns?.verified ? await providerAccount(root, target.provider, { env }) : null);
    const candidate = { provider: target.provider, account };
    const key = `${target.provider}:${account}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const blocked = veto(candidate) ?? await accountUnavailability(root, candidate, { initiative, now, env });
    if (!blocked || blocked.warning) return { chosen: candidate, warning: blocked?.warning ?? null, candidates };
    const { pause, ...reason } = blocked;
    candidates.push({ provider: target.provider, ...(account && account !== DEFAULT_ACCOUNT ? { account } : {}), ...reason });
    if (pause?.reason === "EXHAUSTED") {
      spent.push({ ...candidate, pause });
      // Lo que añade el ajuste va detrás de lo que el propietario puso en la lista, y antes de volver a la sesión.
      if (choice.onExhausted[target.provider] && !choice.shared) queue.push(...await substitutes(candidate, choice, { principal, env }));
    }
  }
  // De lo repartido se espera a la que vuelva antes: a la sesión sólo se acude si también entra en el reparto.
  if (choice.shared && spent.length) return { candidates, waiting: spent.sort((left, right) => String(left.pause.until ?? "9").localeCompare(String(right.pause.until ?? "9")))[0] };
  const home = { provider: principal };
  const stuck = spent.find((entry) => !follows(home, entry, choice)) ?? null;
  return { candidates, waiting: stuck };
}

/** Las cuentas que el ejecutor de `role` puede usar desde una sesión de `principal` (`codex`, `claude:trabajo`): las que `delegation:add` observa. */
export async function roleExecutorProviders(root, { role, principal, env = process.env }) {
  if (!DELEGATE_ROLE_IDS.includes(role)) return [];
  return observableAtAnyRisk(root, role, { principal, env });
}

/** Las de cualquier riesgo: se observan antes de saber el de la tarea. */
async function observableAtAnyRisk(root, role, options) {
  const all = await Promise.all([null, ...PROFILE_RISKS].map(async (risk) => {
    const { choice, targets } = await planned(root, { role, risk, now: Date.now(), ...options });
    return observable(choice, targets, options);
  }));
  return [...new Set(all.flat())];
}

/**
 * Las cuentas a las que el propietario mandó agentes, desde cualquier sesión:
 * `claude:trabajo` → los roles que puede recibir (CU4, 1.7.4). Son las que nombró
 * para un rol, las que añade su ajuste al agotarse una y las del reparto. Las de un
 * rol sin ajuste dependen de la sesión que delega y no están aquí.
 */
export async function receivingAccounts(root, { env = process.env } = {}) {
  const offered = sharedAccounts(await readRegistry(env).catch(() => null));
  const found = new Map();
  for (const role of DELEGATE_ROLE_IDS) {
    for (const risk of [null, ...PROFILE_RISKS]) {
      const choice = await executorChoice(root, role, risk);
      const named = choice.owned ? await observable(choice, choice.entries.filter((entry) => entry.provider), { principal: null, env }) : offered;
      for (const entry of named) {
        if (!EXTERNAL_AGENTS[entry.split(":")[0]]?.roleRuns?.verified) continue;
        // Una cuenta asignada al proyecto que esta máquina no tiene la dice su propia comprobación.
        const key = entry.includes(":") ? entry : await providerAccount(root, entry, { env }).then((account) => accountKey(entry, account), () => null);
        if (key) found.set(key, [...new Set([...(found.get(key) ?? []), role])]);
      }
    }
  }
  return found;
}

/** Las de la lista y las que añadiría el ajuste si se agotan. */
async function observable(choice, all, { principal, env }) {
  const targets = all.filter((target) => !target.session);
  const extra = [];
  for (const target of targets) if (choice.onExhausted[target.provider] && !choice.shared) extra.push(...await substitutes(target, choice, { principal, env }));
  return [...new Set([...targets, ...extra].map(({ provider, account }) => (account ? accountKey(provider, account) : provider)))];
}

/** A quién se espera y con qué se cambia: lo que dicen `next` y el rechazo de `delegation:add`. */
const waitingWhy = (role, { provider, account, pause }, shared) => t`${role} va a ${where({ provider, account })}, que agotó su cupo${pause.until ? t` hasta ${pause.until}` : ""}: se espera a que vuelva, ${either(shared, "porque ninguna otra de las que repartes puede ahora (nilo account:share las cambia)", "según agent_runtime.on_exhausted (nilo profile:set --on-exhausted lo cambia)")}`;

/**
 * El ejecutor de `role` delegado desde una sesión de `principal`: `{ provider,
 * account, surface: "subagent" | "external-cli", why, ...(candidates, waiting) }`.
 * `unit` o `block`, `capacity` y `reserved` sólo sirven al reparto entre cuentas.
 */
export async function roleExecutor(root, { role, principal, initiative = null, risk = null, now = Date.now(), env = process.env, ...context }) {
  if (!DELEGATE_ROLE_IDS.includes(role)) return { provider: principal, surface: "subagent", why: t`${role} corre en la sesión principal` };
  const { choice, targets } = await planned(root, { role, principal, risk, now, env, ...context });
  const reason = choice.shared ? t`reparto entre tus cuentas (account:share): ${choice.shared}` : choice.profile ? t`lo dice tu perfil ${choice.profile}` : choice.owned ? t`ajuste del propietario (profile:set --role ${role} --executor ${choice.choice})`
    : t("decisión del propietario para cuidar el consumo de la cuenta principal");
  const found = await walk(root, targets, choice, { principal, initiative, now, env });
  const { candidates } = found;
  const skipped = candidates.map((entry) => entry.why).join("; ");
  if (found.chosen) {
    const why = t`${role} va a ${where(found.chosen)}${choice.choice === "other" && !choice.shared ? t(", la CLI que no es la principal") : ""}: ${reason}${!choice.simple && skipped ? t`. Antes: ${skipped}` : ""}`;
    return { ...found.chosen, surface: "external-cli", why: found.warning ? `${why}; ${found.warning.why}` : why,
      ...(found.warning ? { warnings: [found.warning] } : {}) };
  }
  if (found.waiting) {
    const { provider, account, pause } = found.waiting;
    return { provider, account, surface: "external-cli", waiting: pause, candidates, why: waitingWhy(role, found.waiting, choice.shared) };
  }
  if (found.session && !candidates.length) return { provider: principal, surface: "subagent", why: t`${role} corre en la sesión principal${choice.owned || choice.shared ? `: ${reason}` : ""}` };
  if (found.session && choice.shared) return { provider: principal, surface: "subagent", candidates, why: t`${role} corre en la sesión principal: ${reason}. Antes: ${skipped}` };
  return { provider: principal, surface: "subagent", candidates,
    why: candidates.length ? t`${role} va al subagente de la sesión principal porque ninguna otra CLI puede ejecutarlo ahora: ${skipped}`
      : t`${role} va al subagente de la sesión principal: no hay otra CLI` };
}

/**
 * El ejecutor de `role` cuando lo lanza Nilo y no la sesión (VF5, 1.7.0): un
 * subagente sólo lo arranca su sesión, así que corre como run de rol de la cuenta
 * que el propietario eligió para el rol; si eligió la principal, la del mismo
 * proveedor, con su cuenta y su modelo. Sin ninguna que pueda, `provider` es
 * null y `why` dice por qué: no cae a otra que el propietario no eligió.
 */
export async function detachedExecutor(root, { role, principal, initiative = null, risk = null, now = Date.now(), env = process.env, ...context }) {
  const { choice, targets } = await planned(root, { role, principal, risk, detached: true, now, env, ...context });
  const { restricted } = await roleConfinement(root);
  // Quien juzga commitea lo que aprueba, y un sandbox de la CLI protege .git.
  const veto = ({ provider }) => (!EXTERNAL_AGENTS[provider] ? { code: "unknown", why: t`${provider} no tiene una CLI que corra roles` }
    : EXTERNAL_AGENTS[provider].access.write.sandbox && restricted
      ? { code: "confinement-restricted", why: t`external.confinement restricted deja a ${EXTERNAL_AGENTS[provider].name} en su sandbox, que no puede commitear el veredicto` } : null);
  const found = await walk(root, targets, choice, { principal, initiative, now, env, veto });
  if (found.chosen) {
    return { ...found.chosen, surface: "external-cli", why: t`lo lanza Nilo al llegar la entrega, sin esperar a la sesión, como run de ${where(found.chosen)}${choice.shared ? t`; reparto entre tus cuentas: ${choice.shared}` : ""}${found.warning ? `; ${found.warning.why}` : ""}`,
      ...(found.warning ? { warnings: [found.warning] } : {}) };
  }
  return { provider: null, surface: null, candidates: found.candidates, why: found.candidates.map((entry) => entry.why).join("; ") };
}

/** Observa las cuentas con que Nilo lanzaría `role`, si su observación caducó y la protección del proyecto deja lanzarlo. */
export async function observeDetached(root, { role, principal, env = process.env, observe = observeProvider }) {
  if ((await agentIntegrationStatus(root)).status !== "current") return [];
  return refreshObservations(root, { providers: await observableAtAnyRisk(root, role, { principal, detached: true, env }), env, observe });
}

/**
 * Vuelve a observar las cuentas cuya observación caducó (E1, 22.5.0). Arranca
 * CLIs (hasta 20 s cada una), a la vez: sólo desde un comando, nunca desde un hook. Con
 * `recheck`, también las que la última vez no podían: quizá ya se arregló. Con `providers`, sólo esas (las que el rol puede usar, EJ1): `codex`, con la cuenta
 * del proyecto, o `claude:trabajo`.
 */
export async function refreshObservations(root, { principal = null, providers = null, recheck = false, now = Date.now(), env = process.env, observe = observeProvider } = {}) {
  const refresh = async (entry) => {
    const [provider, account] = entry.split(":");
    if (!EXTERNAL_AGENTS[provider]?.roleRuns?.verified || !(await connected(provider, account, env))) return null;
    const state = await readProviderState(root, provider, { account });
    if (fresh(state, now) && !(recheck && (!state.installed || state.logged_in === false))) {
      if (!EXTERNAL_AGENTS[provider].roleRuns.hookTrust || !state.hooks_trust?.config) return null;
      const trust = await rememberedHookTrust(root, provider, state.hooks_trust, { env: (await providerEnvironment(root, provider, { env, account })).env });
      // Lo que la CLI contestó y ya no vale se le vuelve a preguntar; lo que nunca contestó, sólo si su configuración dice otra cosa.
      if (trust.verified || (!state.hooks_trust.verified && (trust.hooks === "unknown" || trust.hooks === state.hooks))) return null;
    }
    await observe(root, provider, { env, account });
    return entry;
  };
  return (await Promise.all((providers ?? EXTERNAL_PROVIDERS.filter((provider) => provider !== principal)).map(refresh))).filter(Boolean);
}
