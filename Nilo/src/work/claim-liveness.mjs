import { readdir } from "node:fs/promises";
import { noteDeadline } from "#core/operation-inputs";
import { join } from "node:path";
import { exists, harnessPaths } from "#core/paths";
import { scopedText } from "#core/read-scope";
import { listExternalRuns } from "#agents/external-runs";
import { p, t } from "#core/texts";
import { allLiveSubagents } from "#runtime/live-subagents";
import { liveBlockRunClaims } from "#work/block-runs";

/**
 * Cuándo vive un claim (CL1, 1.5.0): mientras no venza su TTL o mientras viva
 * su titular (un subagente cuya sesión no consta terminada, un run de rol que corre o el run
 * de bloque que lo tomó). Es la única regla, y sólo lee: el gate, la historia,
 * las preguntas, los hallazgos, la validación y `next` la consultan, y
 * `#work/claims` la usa para recuperar los vencidos. Vive aparte de `claims`
 * porque esos módulos están por debajo de él: importarla de allí cerraba un
 * ciclo de imports (human-gate -> claims -> work-items -> … -> human-gate).
 */

/** La vida del titular prevalece sobre el reloj. Con la duda (`stale`) sigue vivo: soltar su reserva a mitad del trabajo es peor (UP1, 1.8.0). */
async function liveHolders(root, at) {
  const [subagents, runs, blocks] = await Promise.all([allLiveSubagents(root),
    listExternalRuns(root, {}, { now: at, includeArchived: false }), liveBlockRunClaims(root, { now: at })]);
  return { agents: new Set(subagents.agents.map((agent) => agent.agent_id)),
    owners: new Set(runs.filter((run) => run.status === "RUNNING").map((run) => run.role_run?.agent_id).filter(Boolean)), blocks };
}

export async function isClaimLive(root, claim, at = Date.now(), holders = null) {
  if (!claim || !Number.isFinite(Date.parse(claim.expires_at))) return false;
  // Vivo hasta que vence: la decisión que lo da por vivo deja de valer entonces (RD3, 1.6.0).
  if (Date.parse(claim.expires_at) > at) { noteDeadline(claim.expires_at); return true; }
  holders ??= await liveHolders(root, at);
  return holders.blocks.has(claim.claim_id) || holders.agents.has(claim.agent_id) || holders.owners.has(claim.owner);
}

/** Foto sin escrituras: una decisión anuncia los vencidos y luego los recupera. */
export async function readClaimState(root, at = Date.now()) {
  const paths = harnessPaths(root);
  const active = [], expired = [], expiredFiles = [];
  if (!(await exists(paths.claims))) return { active, expired, expiredFiles };
  let holders = null;
  const names = (await readdir(paths.claims)).filter((entry) => entry.endsWith(".json"));
  const documents = [];
  for (let offset = 0; offset < names.length; offset += 32) {
    documents.push(...await Promise.all(names.slice(offset, offset + 32).map(async (name) => ({ name,
      claim: JSON.parse(await scopedText(join(paths.claims, name))) }))));
  }
  for (const { name, claim } of documents) {
    if (Date.parse(claim.expires_at) <= at) holders ??= await liveHolders(root, at);
    if (await isClaimLive(root, claim, at, holders)) active.push(Date.parse(claim.expires_at) <= at ? { ...claim, holder_alive: true } : claim);
    else { expired.push(claim); expiredFiles.push({ name, claim }); }
  }
  return { active, expired, expiredFiles };
}

/**
 * Los claims vigentes, leídos sin candado y sin tocar nada (N2, 22.4.1): para
 * quien decide bajo su propio candado `control` (la admisión de una delegación)
 * o sólo lee (`next`). Quien retira los vencidos es `recoverClaims`.
 */
export async function readLiveClaims(root, at = Date.now()) {
  return (await readClaimState(root, at)).active;
}

/** Un claim vencido, para contarlo: qué unit deja libre, de quién era y a qué estado vuelve (AL3, 1.8.0). */
export const expiredClaimNotice = (claim) => ({ unit: claim.work_item_id ?? claim.planning_context ?? null, role: claim.role, owner: claim.owner,
  expires_at: claim.expires_at, returns_to: claim.previous_status ?? "READY" });

/** El mismo aviso, en una frase. */
export const describeExpiredClaim = (notice) => t(p`la reserva de ${notice.unit} (${notice.role}, ${notice.owner}) venció el ${notice.expires_at} y su titular ya no trabaja: `,
  p`la unit vuelve a ${notice.returns_to} en cuanto alguien la reclame o se pida nilo next`);
