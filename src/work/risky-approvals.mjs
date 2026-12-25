import { listDelegations } from "#agents/delegation-store";
import { readBlockRecord, recordedBlocks } from "#work/block-record";
import { auditedByAgent } from "#work/unit-states";
import { getWorkItem } from "#work/work-items";

/**
 * Lo delicado que se aprobó desde `since` (RA1, 1.8.0): cada unit de riesgo alto
 * con un PASS, qué era y quién la juzgó. Sale del registro de su bloque, que
 * también guarda lo ya archivado. Sólo lee.
 */
export async function riskyApprovals(root, since = null) {
  const from = since ? Date.parse(since) : 0;
  const approved = new Map();
  for (const ref of await recordedBlocks(root)) {
    for (const entry of (await readBlockRecord(root, ref)).entries) {
      if (entry.kind !== "audit" || !(Date.parse(entry.at) > from)) continue;
      for (const { unit, result, held } of entry.units ?? []) {
        if (result !== "PASS" || held) continue;
        const item = (await getWorkItem(root, unit).catch(() => null))?.item;
        if (auditedByAgent(item)) approved.set(unit, { unit, goal: item.goal, risk: item.risk, block: ref, auditor: entry.auditor, at: entry.at, commit: entry.commits?.[unit] ?? null });
      }
    }
  }
  if (!approved.size) return [];
  const executors = new Map((await listDelegations(root)).filter((entry) => entry.to_role === "auditor").map((entry) => [entry.agent_id, entry.executor]));
  return [...approved.values()].sort((left, right) => left.at.localeCompare(right.at)).map((entry) => {
    const executor = executors.get(entry.auditor);
    // `own_process`: lo juzgó un agente en su propio proceso, no un subagente de la sesión que lo encargó.
    return { ...entry, own_process: executor?.surface === "external-cli", ...(executor?.provider ? { provider: executor.provider } : {}) };
  });
}
