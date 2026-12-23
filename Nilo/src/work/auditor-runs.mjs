import { delegationCovers } from "#agents/delegation-scope";
import { listDelegations } from "#agents/delegation-store";
import { listExternalRuns } from "#agents/external-runs";
import { blockAuditState } from "#work/block-state";
import { readLiveClaims } from "#work/claim-liveness";

/**
 * Los auditores de un bloque que corren como run de una CLI (VF5, 1.7.0), leídos
 * de su delegación abierta y de su run: los usan el lanzamiento, para no encargar
 * dos veces lo mismo, y `next`, para esperarlos o, si su run terminó sin
 * veredicto, encargarlo otra vez. Sólo lee.
 */
export async function auditorRuns(root, block) {
  const own = (await listDelegations(root, { includeArchived: false })).filter((entry) => entry.block === block && entry.to_role === "auditor"
    && ["PREPARED", "DISPATCHED"].includes(entry.status));
  // La que se volvió a encargar después a otro (o al mismo) ya no cuenta: manda la última.
  const replaced = (entry) => own.some((other) => other.prepared_at > entry.prepared_at && other.work_item_ids?.some((unit) => delegationCovers(entry, unit)));
  const open = own.filter((entry) => entry.status === "DISPATCHED" && entry.external_run && !replaced(entry));
  if (!open.length) return [];
  // `listExternalRuns` ya da INTERRUPTED al run cuyo supervisor dejó de latir.
  const runs = new Map((await listExternalRuns(root, {}, { includeArchived: false })).map((run) => [run.run_id, run]));
  return open.map((entry) => ({ delegation_id: entry.delegation_id, agent_id: entry.agent_id, units: entry.work_item_ids ?? [], run_id: entry.external_run,
    status: runs.get(entry.external_run)?.status ?? "UNKNOWN", dispatched_at: entry.dispatched_at }));
}

/** Lo entregado de riesgo alto que se puede juzgar ya y que nadie tiene: ni una delegación abierta ni un claim. */
export async function freeAuditorUnits(root, block) {
  const state = await blockAuditState(root, block);
  if (state.ready !== "audit" || !state.judgeable.auditor.length) return [];
  const delegations = (await listDelegations(root, { includeArchived: false })).filter((entry) => entry.block === block && entry.to_role === "auditor"
    && ["PREPARED", "DISPATCHED"].includes(entry.status));
  const claims = (await readLiveClaims(root)).filter((claim) => claim.role === "auditor");
  const unstable = new Set((state.instability ?? []).map((entry) => entry.unit));
  return state.judgeable.auditor.filter((unit) => !unstable.has(unit) && !delegations.some((entry) => delegationCovers(entry, unit))
    && !claims.some((claim) => claim.work_item_id === unit || claim.work_item_ids?.includes(unit)));
}
