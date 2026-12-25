import { stat } from "node:fs/promises";
import { join } from "node:path";
import { readJson } from "#core/json";
import { harnessPaths, resolveProject } from "#core/paths";
import { delegationCovers } from "#agents/delegation-scope";
import { listDelegations } from "#agents/delegation-store";
import { isCodeRole } from "#agents/roles";
import { p, t } from "#core/texts";
import { debugOutcomes } from "#execution/code-run-status";
import { blockDeliveryCommand, blockDeliveryPath, unitDeliveryCommand, unitDeliveryPath } from "#execution/delivery-input";
import { liveBlockRunClaims } from "#work/block-runs";
import { readLiveClaims } from "#work/claim-liveness";
import { unitFile } from "#work/unit-ref";

/**
 * Lo que un agente que termina deja escrito y sin entregar (FE2, 1.7.4).
 *
 * Entregar dependía de que recordara el último paso de su encargo: si se iba
 * sin él, su claim se soltaba y `next` mandaba repetir un trabajo ya hecho.
 * Todo lo que hace falta para saberlo está en disco: el claim que sigue
 * teniendo (una entrega registrada lo suelta), la ronda abierta y la ruta fija
 * de su fichero (`delivery-input`). El fichero tiene que ser suyo: posterior a
 * su claim, no el que dejó quien tuvo la ronda antes.
 *
 * Nilo no entrega por él: la entrega la firma quien hizo el trabajo, y un
 * fichero a medias entraría como bueno. Sólo le da la orden exacta.
 */

/** Qué fichero entrega el titular de `claim` ahora y con qué orden, o null si no le toca entregar ninguno. */
async function deliveryDue(root, claim) {
  const identity = (delegation) => `--agent-id ${claim.owner} --claim-id ${claim.claim_id} --delegation-id ${delegation.delegation_id}`;
  if (claim.block) {
    if (!["auditor", "debugger"].includes(claim.role)) return null;
    return { what: claim.role === "auditor" ? t("tus comprobaciones") : t("tu diagnóstico"), of: claim.block,
      path: blockDeliveryPath(claim.block, claim.role === "auditor" ? "check-results" : "diagnosis"),
      command: (delegation) => blockDeliveryCommand(claim.block, claim.role, identity(delegation)) };
  }
  const run = await readJson(unitFile(harnessPaths(root).codeRuns, claim.work_item_id)).catch(() => null);
  if (run?.unit_id !== claim.work_item_id) return null;
  const kind = run.state === "DEVELOPING" && isCodeRole(claim.role) ? "response" : run.state === "DEBUGGING" && claim.role === "debugger" ? "diagnosis" : null;
  return kind && { what: kind === "response" ? t("tu respuesta") : t("tu diagnóstico"), of: run.unit_id, path: unitDeliveryPath(run.unit_id, kind, run.round),
    command: (delegation) => unitDeliveryCommand(run, kind, identity(delegation), debugOutcomes(run)) };
}

/**
 * La entrega pendiente de quien termina, por el `agentId` que el host liga a su
 * claim o por el `owner` con que lo tomó: `{ of, path, command, message }`, o
 * null si no tiene ninguna. El bloque que juzga un run vivo ya está entregado.
 */
export async function pendingDelivery({ project = ".", agentId = null, owner = null } = {}) {
  if (!agentId && !owner) return null;
  const root = await resolveProject(project);
  const held = (await readLiveClaims(root)).filter((claim) => (agentId && claim.agent_id === agentId) || (owner && claim.owner === owner));
  if (!held.length) return null;
  const judging = await liveBlockRunClaims(root);
  const delegations = await listDelegations(root, { includeArchived: false });
  for (const claim of held) {
    if (judging.has(claim.claim_id) || !claim.work_item_id) continue;
    const due = await deliveryDue(root, claim);
    const written = due && await stat(join(root, due.path)).catch(() => null);
    if (!written || written.mtimeMs < Date.parse(claim.acquired_at)) continue;
    // Sin su delegación abierta la CLI rechazaría la entrega: pedírsela sería mandarlo a chocar.
    const delegation = delegations.find((entry) => entry.status === "DISPATCHED" && entry.agent_id === claim.owner && entry.to_role === claim.role
      && delegationCovers(entry, claim.work_item_id));
    if (!delegation) continue;
    const command = due.command(delegation);
    return { of: due.of, path: due.path, command,
      message: t(p`Nilo: aún no has terminado. Escribiste ${due.what} de ${due.of} en ${due.path}, pero no está entregado, y sin entregarlo se repetiría tu trabajo. `,
        p`Comprueba que el fichero está completo y entrégalo con: ${command}\nSi no puedes entregarlo, di por qué y termina.`) };
  }
  return null;
}
