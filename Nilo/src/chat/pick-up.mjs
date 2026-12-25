import { readPresence } from "#agents/relay-state";
import { providerAccount } from "#agents/external-providers";
import { readOwners } from "#core/process-owners";
import { listConversations } from "#chat/conversation";
import { CHAT_PROVIDERS } from "#chat/provider-lines";
import { readUsage } from "#runtime/usage-ledger";

/**
 * Las sesiones que el propietario dejó en la terminal, para seguirlas desde el chat
 * (TQ2, 1.8.0). Salen de lo que Nilo ya guarda: su presencia dice en cuáles escribió y
 * lo último que le contestaron; quién la abrió y su medición, con qué CLI y cuenta. No
 * se leen los ficheros de las CLIs, cuyo formato cambia.
 */
const SHOWN = 6;
const RECENT_MS = 7 * 24 * 60 * 60_000;

/**
 * Las últimas de esos proyectos: `{ session, project, provider, account, at, said, state }`.
 * `state` es `live`, `ended` o `unknown`, si no se sabe que su terminal se cerró. Ni las
 * del chat ni las de los agentes: ahí no escribió él.
 */
export async function terminalSessions(roots, { env = process.env, now = Date.now() } = {}) {
  const [owners, conversations] = await Promise.all([readOwners(env), listConversations(env)]);
  const known = new Set(conversations.map((conversation) => conversation.provider_session));
  const found = [];
  for (const project of roots) {
    const recent = Object.entries(await readPresence(project)).filter(([id, entry]) => !entry.chat && !known.has(id) && now - Date.parse(entry.last_prompt_at) < RECENT_MS);
    if (!recent.length) continue;
    const measured = new Map((await readUsage(project, { source: "session" })).map((entry) => [entry.session_id, entry]));
    for (const [session, entry] of recent) {
      const owner = owners.get(session);
      const provider = owner?.provider ?? measured.get(session)?.provider;
      if (!CHAT_PROVIDERS.includes(provider)) continue;
      const account = measured.get(session)?.account ?? await providerAccount(project, provider, { env });
      found.push({ session, project, provider, account: `${provider}:${account}`, at: entry.ended_at ?? entry.last_prompt_at, said: entry.last_message ?? null, state: owner?.state ?? "unknown" });
    }
  }
  return found.sort((left, right) => Date.parse(right.at) - Date.parse(left.at)).slice(0, SHOWN);
}
