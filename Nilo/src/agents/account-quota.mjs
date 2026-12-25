import { mkdir } from "node:fs/promises";
import { compareReleases } from "#core/release-order";
import { runCli } from "#agents/external-agents";
import { EXTERNAL_AGENTS } from "#agents/external-catalog";
import { accountKey, providerAccount } from "#agents/external-providers";
import { DEFAULT_ACCOUNT, accountEnvironment, machinePaths, namedAccounts, parseAccount } from "#autonomy/machine";
import { t } from "#core/texts";
import { limitsDue, recordAccountLimits, recordLimitsProblem } from "#runtime/account-limits";
import { claudeUsageReport } from "#runtime/usage-formats";

/**
 * Preguntar a cada cuenta cuánto cupo lleva gastado (CU1, 1.7.4). La contesta su
 * propia CLI sin gastar nada. Arranca un proceso por cuenta, así que se pide sólo
 * desde un comando, nunca desde un hook; `limitsDue` dice a cuáles les toca.
 */

const TIMEOUT_MS = 20_000;
/** El proveedor cuya CLI lo dice y cómo se lee su respuesta. Codex lo deja en su registro de sesión. */
const REPORTS = Object.freeze({ claude: claudeUsageReport });

/** La versión `X.Y.Z` que dice la CLI, o null si no está. */
async function installedVersion(agent, env, run) {
  const result = await run(agent.command, agent.version, { env, timeoutMs: TIMEOUT_MS });
  return result.code === 0 ? /\d+\.\d+\.\d+/.exec(result.stdout)?.[0] ?? null : null;
}

async function ask({ provider, name }, agent, { env, now, run }) {
  const session = await accountEnvironment(provider, name, env);
  if (session.account !== name) return null;
  const { home } = machinePaths(env);
  await mkdir(home, { recursive: true });
  const result = await run(agent.command, agent.usage.args, { cwd: home, env: session.env, timeoutMs: TIMEOUT_MS });
  const report = result.timedOut ? { problem: t`${agent.name} no contestó en ${TIMEOUT_MS / 1000} s` } : REPORTS[provider](result.stdout);
  if (report.windows) await recordAccountLimits({ provider, account: name, windows: report.windows, source: "asked" }, { env, now });
  else await recordLimitsProblem({ provider, account: name, why: report.problem, spent: report.spent }, { env, now });
  return `${provider}:${name}`;
}

/**
 * Pone al día la lectura de `accounts` (`claude:trabajo`), o de todas las de la
 * máquina, y devuelve a cuáles se preguntó. No falla: la que no contesta queda con
 * su motivo, y sin la CLI no hay a quién preguntar.
 */
export async function refreshAccountLimits(accounts = null, { env = process.env, now = new Date(), run = runCli } = {}) {
  const all = accounts?.map(parseAccount) ?? [...await namedAccounts(env), ...Object.keys(REPORTS).map((provider) => ({ provider, name: DEFAULT_ACCOUNT }))];
  const asked = [];
  for (const provider of Object.keys(REPORTS)) {
    const due = [];
    for (const account of all) if (account.provider === provider && await limitsDue(provider, account.name, { env, now })) due.push(account);
    if (!due.length) continue;
    const agent = EXTERNAL_AGENTS[provider];
    const version = await installedVersion(agent, env, run);
    if (!version) continue;
    if (compareReleases({ version }, { version: agent.usage.since }) < 0) {
      for (const { name } of due) await recordLimitsProblem({ provider, account: name, why: t`${agent.name} ${version} no lo dice sin gastar: hace falta ${agent.usage.since} o posterior` }, { env, now });
      continue;
    }
    asked.push(...await Promise.all(due.map((account) => ask(account, agent, { env, now, run }).catch(() => null))));
  }
  return asked.filter(Boolean);
}

/** Lo mismo con las que trabajarían en un proyecto: `claude:trabajo`, o el proveedor solo si es con la cuenta que usa ahí. */
export async function refreshProjectLimits(root, entries, { env = process.env, ...options } = {}) {
  const readable = entries.filter((entry) => REPORTS[entry.split(":")[0]]);
  const accounts = await Promise.all(readable.map(async (entry) => (entry.includes(":") ? entry : providerAccount(root, entry, { env })
    // Una cuenta asignada que esta máquina no tiene lo dice quien la va a usar; aquí no hay a quién preguntar.
    .then((account) => accountKey(entry, account), () => null))));
  return refreshAccountLimits([...new Set(accounts.filter(Boolean))], { env, ...options });
}
