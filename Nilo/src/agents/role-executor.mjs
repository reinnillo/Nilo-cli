import { EXTERNAL_AGENTS, EXTERNAL_PROVIDERS, observeProvider } from "#agents/external-agents";
import { describePause, providerEnvironment, providerPause, readProviderState, roleConfinement } from "#agents/external-providers";
import { DELEGATE_ROLE_IDS, defaultRoleExecutor } from "#agents/roles";
import { projectModelProfile } from "#agents/model-profile";
import { externalConsentVerdict, readHumanGate } from "#work/human-gate";
import { agentIntegrationStatus } from "#agents/hooks";
import { observeHookTrust } from "#agents/hook-trust";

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
 * Decidir no arranca ninguna CLI (lo llama `next`, que corre en un hook): sólo
 * lee lo observado. Observar lo hacen los comandos (`refreshObservations`).
 */

/** Cuánto vale una observación de una CLI: pasado esto, se vuelve a observar antes de darle un rol. */
export const OBSERVATION_TTL_MS = 24 * 60 * 60_000;

const fresh = (state, now) => Number.isFinite(Date.parse(state?.observed_at)) && now - Date.parse(state.observed_at) < OBSERVATION_TTL_MS;

/** Por qué una CLI no puede ejecutar el rol ahora, o null si puede. */
async function unavailability(root, provider, { initiative, now }) {
  const agent = EXTERNAL_AGENTS[provider];
  let warning = null;
  if (!agent.roleRuns?.verified) return { code: "not-verified", why: `${agent.name} no ejecuta roles: ${agent.roleRuns?.why ?? "su invocación de rol no está contrastada"}` };
  const state = await readProviderState(root, provider);
  if (!fresh(state, now)) return { code: "observation-stale", why: `${agent.name} no tiene una observación vigente (de menos de 24 h): se observa al delegar o con nilo doctor` };
  if (!state.installed) return { code: "not-installed", why: `${agent.name} no está instalada: ${state.missing?.reason ?? "no respondió"}` };
  if (state.logged_in === false) return { code: "logged-out", why: `la sesión de la cuenta de ${agent.name} no está iniciada (${agent.auth?.login ?? "inicia sesión"})` };
  // La confianza se vuelve a leer sin arrancar la CLI. Un desconocido conserva
  // sólo una confianza previa; una revocación explícita la invalida.
  if (agent.roleRuns.hookTrust) {
    const current = state.hooks_trust?.config ? await observeHookTrust(root, provider, { env: (await providerEnvironment(root, provider)).env }) : { hooks: "unknown", why: "la observación anterior no identifica su configuración" };
    const previouslyTrusted = state.hooks === "trusted" || state.hooks_last_confirmed === "trusted";
    if (current.hooks === "untrusted" || (current.hooks === "unknown" && (state.hooks === "untrusted" || !previouslyTrusted))) {
      const reason = current.hooks === "untrusted" ? current.why : state.hooks_trust?.why ?? "su confianza no está observada";
      const remedy = current.remedy ?? state.hooks_trust?.remedy ?? "confía el proyecto y aprueba los hooks de Nilo en la CLI, una vez y por el propietario";
      return { code: "hooks-untrusted", why: `${agent.name} no correrá los hooks de Nilo en este proyecto: ${reason}; ${remedy}` };
    }
    warning = { code: "hooks-unverified", why: current.hooks === "unknown"
      ? `${agent.name}: no se puede comprobar ahora la confianza de los hooks (${current.why}); se conserva la observación anterior sin afirmar protección efectiva`
      : `${agent.name}: la aprobación está registrada, pero no se puede comprobar que la firma siga vigente ni que el host ejecute el hook` };
  }
  if (state.confinement?.write === "unavailable") return { code: "confinement-down", why: `el aislamiento de ${agent.name} no arrancó en esta máquina` };
  const pause = await providerPause(root, provider, { now });
  if (pause) return { code: "paused", until: pause.until ?? null, why: `${agent.name} está en pausa: ${describePause(agent, pause)}` };
  if (agent.roleRuns.protection.length && (await agentIntegrationStatus(root)).status !== "current") {
    return { code: "protection-missing", why: `los hooks de protección de Nilo para ${agent.name} no están al día en este proyecto (nilo agents:integration --apply)` };
  }
  if (initiative) {
    const verdict = externalConsentVerdict(await readHumanGate(root, initiative).catch(() => null), provider);
    if (verdict.state === "denied") return { code: "denied", why: `el propietario dijo que no a ${agent.name} en ${initiative}: se respeta en esta initiative` };
  }
  return warning ? { warning } : null;
}

/** Lo que el propietario eligió para `role` (EJ1, 1.6.0) y si es su ajuste o el valor por defecto. */
async function executorChoice(root, role) {
  const own = (await projectModelProfile(root)).overrides[role]?.executor;
  return own ? { choice: own, owned: true } : { choice: defaultRoleExecutor(role), owned: false };
}

/** Las CLIs que pueden ejecutar `choice` desde una sesión de `principal`, en orden; vacía si corre en la sesión. */
const providersFor = (choice, principal) => (choice === "principal" || choice === principal ? []
  : choice === "other" ? EXTERNAL_PROVIDERS.filter((entry) => entry !== principal) : [choice]);

/** Las CLIs que el ejecutor de `role` puede usar desde una sesión de `principal`: las que `delegation:add` observa. */
export async function roleExecutorProviders(root, { role, principal }) {
  if (!DELEGATE_ROLE_IDS.includes(role)) return [];
  return providersFor((await executorChoice(root, role)).choice, principal);
}

/**
 * El ejecutor de `role` delegado desde una sesión de `principal`: `{ provider,
 * surface: "subagent" | "external-cli", why, ...(candidates) }`.
 */
export async function roleExecutor(root, { role, principal, initiative = null, now = Date.now() }) {
  if (!DELEGATE_ROLE_IDS.includes(role)) return { provider: principal, surface: "subagent", why: `${role} corre en la sesión principal` };
  const { choice, owned } = await executorChoice(root, role);
  const reason = owned ? `ajuste del propietario (profile:set --role ${role} --executor ${choice})`
    : "decisión del propietario para cuidar el consumo de la cuenta principal";
  const providers = providersFor(choice, principal);
  if (!providers.length) return { provider: principal, surface: "subagent", why: `${role} corre en la sesión principal${owned ? `: ${reason}` : ""}` };
  const candidates = [];
  for (const provider of providers) {
    const blocked = await unavailability(root, provider, { initiative, now });
    if (!blocked || blocked.warning) {
      const why = `${role} va a ${EXTERNAL_AGENTS[provider].name}${choice === "other" ? ", la CLI que no es la principal" : ""}: ${reason}`;
      return { provider, surface: "external-cli", why: blocked?.warning ? `${why}; ${blocked.warning.why}` : why,
        ...(blocked?.warning ? { warnings: [blocked.warning] } : {}) };
    }
    candidates.push({ provider, ...blocked });
  }
  return { provider: principal, surface: "subagent", candidates,
    why: candidates.length ? `${role} va al subagente de la sesión principal porque ninguna otra CLI puede ejecutarlo ahora: ${candidates.map((entry) => entry.why).join("; ")}`
      : `${role} va al subagente de la sesión principal: no hay otra CLI` };
}

/** Las CLIs que pueden correr `role` sin su sesión: las que eligió el propietario o, si corre en la principal, la de ese proveedor. */
async function detachedProviders(root, { role, principal }) {
  const { choice } = await executorChoice(root, role);
  const chosen = providersFor(choice, principal);
  return chosen.length ? chosen : [principal];
}

/**
 * El ejecutor de `role` cuando lo lanza Nilo y no la sesión (VF5, 1.7.0): un
 * subagente sólo lo arranca su sesión, así que corre como run de rol de la CLI
 * que el propietario eligió para el rol; si eligió la principal, la del mismo
 * proveedor, con su cuenta y su modelo. Sin ninguna que pueda, `provider` es
 * null y `why` dice por qué: no cae a otra que el propietario no eligió.
 */
export async function detachedExecutor(root, { role, principal, initiative = null, now = Date.now() }) {
  const candidates = [];
  for (const provider of await detachedProviders(root, { role, principal })) {
    const agent = EXTERNAL_AGENTS[provider];
    // Quien juzga commitea lo que aprueba, y un sandbox de la CLI protege .git.
    const boxed = agent?.access.write.sandbox && (await roleConfinement(root)).restricted
      ? { code: "confinement-restricted", why: `external.confinement restricted deja a ${agent.name} en su sandbox, que no puede commitear el veredicto` } : null;
    const blocked = !agent ? { code: "unknown", why: `${provider} no tiene una CLI que corra roles` } : boxed ?? await unavailability(root, provider, { initiative, now });
    if (!blocked || blocked.warning) {
      return { provider, surface: "external-cli", why: `lo lanza Nilo al llegar la entrega, sin esperar a la sesión, como run de ${agent.name}${blocked?.warning ? `; ${blocked.warning.why}` : ""}`,
        ...(blocked?.warning ? { warnings: [blocked.warning] } : {}) };
    }
    candidates.push({ provider, ...blocked });
  }
  return { provider: null, surface: null, candidates, why: candidates.map((entry) => entry.why).join("; ") };
}

/** Observa las CLIs con que Nilo lanzaría `role`, si su observación caducó y la protección del proyecto deja lanzarlo. */
export async function observeDetached(root, { role, principal, env = process.env, observe = observeProvider }) {
  if ((await agentIntegrationStatus(root)).status !== "current") return [];
  return refreshObservations(root, { providers: await detachedProviders(root, { role, principal }), env, observe });
}

/**
 * Vuelve a observar las CLIs cuya observación caducó (E1, 22.5.0). Arranca
 * CLIs (hasta 20 s cada una): sólo desde un comando, nunca desde un hook. Con
 * `providers`, sólo esas (las que el rol puede usar, EJ1).
 */
export async function refreshObservations(root, { principal = null, providers = null, now = Date.now(), env = process.env, observe = observeProvider } = {}) {
  const refreshed = [];
  for (const provider of EXTERNAL_PROVIDERS.filter((entry) => entry !== principal && EXTERNAL_AGENTS[entry].roleRuns?.verified
    && (providers === null || providers.includes(entry)))) {
    const state = await readProviderState(root, provider);
    if (fresh(state, now)) {
      if (EXTERNAL_AGENTS[provider].roleRuns.hookTrust && state.hooks_trust?.config) {
        const trust = await observeHookTrust(root, provider, { env: (await providerEnvironment(root, provider, { env })).env });
        if (trust.hooks !== "unknown" && trust.hooks !== state.hooks) {
          await observe(root, provider, { env });
          refreshed.push(provider);
        }
      }
      continue;
    }
    await observe(root, provider, { env });
    refreshed.push(provider);
  }
  return refreshed;
}
