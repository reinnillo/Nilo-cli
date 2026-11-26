import { EXTERNAL_AGENTS, EXTERNAL_PROVIDERS, observeProvider } from "#agents/external-agents";
import { describePause, providerPause, readProviderState } from "#agents/external-providers";
import { ROLE_EXECUTOR_ROLES } from "#agents/roles";
import { externalConsentVerdict, readHumanGate } from "#work/human-gate";
import { agentIntegrationStatus } from "#agents/hooks";

/**
 * Quién ejecuta un rol (E1, 22.5.0): una sola decisión, que leen
 * `delegation:add`, `next`, el lote y `nilo explore`.
 *
 * El propietario decidió que, si la máquina tiene dos o más CLIs, el developer y
 * el explorer los ejecute siempre la que no es la principal, para cuidar el
 * consumo de su cuenta principal. La principal es el proveedor de la sesión del
 * orchestrator que delega: la regla es simétrica. Esa decisión es permanente:
 * no se pregunta por initiative (E3); un «no» que el propietario ya dio en una
 * initiative a ese proveedor se respeta en ella.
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
  if (!agent.roleRuns?.verified) return { code: "not-verified", why: `${agent.name} no ejecuta roles: ${agent.roleRuns?.why ?? "su invocación de rol no está contrastada"}` };
  const state = await readProviderState(root, provider);
  if (!fresh(state, now)) return { code: "observation-stale", why: `${agent.name} no tiene una observación vigente (de menos de 24 h): se observa al delegar o con nilo doctor` };
  if (!state.installed) return { code: "not-installed", why: `${agent.name} no está instalada: ${state.missing?.reason ?? "no respondió"}` };
  if (state.logged_in === false) return { code: "logged-out", why: `la sesión de la cuenta de ${agent.name} no está iniciada (${agent.auth?.login ?? "inicia sesión"})` };
  // Una CLI que sólo corre los hooks de Nilo con la confianza del propietario (K1, 22.8.0): sin `trusted` observado, su
  // protección no correría, y el rol no va a ella. Nilo no escribe esa confianza: el remedio es del propietario.
  if (agent.roleRuns.hookTrust && state.hooks !== "trusted") {
    return { code: "hooks-untrusted", why: `${agent.name} no correrá los hooks de Nilo en este proyecto: ${state.hooks_trust?.why ?? "su confianza no está observada"}; `
      + (state.hooks_trust?.remedy ?? "confía el proyecto y aprueba los hooks de Nilo en la CLI, una vez y por el propietario") };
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
  return null;
}

/**
 * El ejecutor de `role` delegado desde una sesión de `principal`: `{ provider,
 * surface: "subagent" | "external-cli", why, ...(candidates) }`.
 */
export async function roleExecutor(root, { role, principal, initiative = null, now = Date.now() }) {
  if (!ROLE_EXECUTOR_ROLES.includes(role)) return { provider: principal, surface: "subagent", why: `${role} corre en la sesión principal` };
  const candidates = [];
  for (const provider of EXTERNAL_PROVIDERS.filter((entry) => entry !== principal)) {
    const blocked = await unavailability(root, provider, { initiative, now });
    if (!blocked) {
      return { provider, surface: "external-cli", why: `${role} va a ${EXTERNAL_AGENTS[provider].name}, la CLI que no es la principal: decisión del propietario para cuidar el consumo de la cuenta principal` };
    }
    candidates.push({ provider, ...blocked });
  }
  return { provider: principal, surface: "subagent", candidates,
    why: candidates.length ? `${role} va al subagente de la sesión principal porque ninguna otra CLI puede ejecutarlo ahora: ${candidates.map((entry) => entry.why).join("; ")}`
      : `${role} va al subagente de la sesión principal: no hay otra CLI` };
}

/**
 * Vuelve a observar las CLIs cuya observación caducó (E1, 22.5.0). Arranca
 * CLIs (hasta 20 s cada una): sólo desde un comando, nunca desde un hook.
 */
export async function refreshObservations(root, { principal = null, now = Date.now(), env = process.env, observe = observeProvider } = {}) {
  const refreshed = [];
  for (const provider of EXTERNAL_PROVIDERS.filter((entry) => entry !== principal && EXTERNAL_AGENTS[entry].roleRuns?.verified)) {
    if (fresh(await readProviderState(root, provider), now)) continue;
    await observe(root, provider, { env });
    refreshed.push(provider);
  }
  return refreshed;
}
