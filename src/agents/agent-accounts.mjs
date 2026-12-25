import { refreshProjectLimits } from "#agents/account-quota";
import { observeProvider, runCli } from "#agents/external-agents";
import { EXTERNAL_AGENTS, EXTERNAL_PROVIDERS } from "#agents/external-catalog";
import { accountUnavailability, receivingAccounts, refreshObservations } from "#agents/role-executor";
import { shareAccounts } from "#autonomy/accounts";
import { DEFAULT_ACCOUNT, parseAccount } from "#autonomy/machine";

/**
 * Comprobar las cuentas que reciben agentes (CU4, 1.7.4). Cuáles son lo dice el
 * reparto (`receivingAccounts`), no cada comando: hasta 1.7.3 `nilo doctor`
 * miraba sólo la del proyecto en cada proveedor, y una elegida en `--executor`
 * no se sabía si podía trabajar hasta su primera delegación.
 */

const connect = ({ provider, name }) => `nilo account:connect ${name}${provider === "claude" ? "" : ` --provider ${provider}`}`;

/** Lo que arregla cada motivo, si se arregla con una orden. */
function remedy(account, { code, pause }) {
  if (code === "protection-missing") return "nilo agents:integration --apply";
  if (code !== "account-missing" && code !== "logged-out" && pause?.reason !== "AUTH") return null;
  return account.name === DEFAULT_ACCOUNT ? EXTERNAL_AGENTS[account.provider].auth.login : connect(account);
}

/**
 * Cada cuenta que recibe agentes, con los roles que le tocan y si puede trabajar
 * ahora: `{ account, roles, ready, why?, waits?, command? }`. `waits` es que
 * agotó su cupo: no hay nada que arreglar. Sólo lee; con `role`, las de ese rol.
 */
export async function agentAccounts(root, { role = null, env = process.env, now = Date.now() } = {}) {
  const receiving = [...await receivingAccounts(root, { env })].filter(([, roles]) => !role || roles.includes(role));
  return Promise.all(receiving.map(async ([key, roles]) => {
    const account = parseAccount(key);
    const blocked = await accountUnavailability(root, { provider: account.provider, account: account.name }, { initiative: null, now, env });
    if (!blocked) return { account: key, roles, ready: true };
    if (blocked.warning) return { account: key, roles, ready: true, why: blocked.warning.why };
    const command = remedy(account, blocked);
    return { account: key, roles, ready: false, why: blocked.why, ...(blocked.pause?.reason === "EXHAUSTED" ? { waits: true } : {}), ...(command ? { command } : {}) };
  }));
}

/** Mira en su CLI, a la vez, las cuentas que reciben agentes y las que usa el proyecto, y su cupo. Arranca procesos: sólo desde un comando. */
export async function refreshAgentAccounts(root, { env = process.env, observe = observeProvider, run = runCli } = {}) {
  const entries = [...new Set([...EXTERNAL_PROVIDERS, ...(await receivingAccounts(root, { env })).keys()])];
  await Promise.all([refreshObservations(root, { providers: entries, recheck: true, env, observe }), refreshProjectLimits(root, entries, { env, run })]);
}

/** Las dos cosas: lo que hacen `profile:set --executor` y `account:share` tras guardar. */
export async function checkAgentAccounts(root, { role = null, env = process.env, ...probes } = {}) {
  await refreshAgentAccounts(root, { env, ...probes });
  return agentAccounts(root, { role, env });
}

/** `account:share` entero: reparte los agentes y, si cambió algo en un proyecto, mira ahora si esas cuentas pueden trabajar. */
export async function shareAndCheckAccounts(options = {}) {
  const shared = await shareAccounts(options);
  return shared.changed && shared.project ? { ...shared, checked: await checkAgentAccounts(shared.project, options.env ? { env: options.env } : {}) } : shared;
}
