import { releaseHolderClaims } from "#work/claims";
import { archiveSettledBlockRuns, unsettledBlockRuns, withStaleCut, writeBlockRun } from "#work/block-runs";

/** Asienta los runs que murieron sin cerrarse: su registro dice INTERRUPTED y su claim se suelta. Marca los terminados que no lo estaban. */
export async function settleStaleBlockRuns(root, { now = Date.now() } = {}) {
  const settled = [];
  for (const run of await unsettledBlockRuns(root, { now })) {
    const cut = await writeBlockRun(root, withStaleCut(run, { now }));
    if (run.claim_id) await releaseHolderClaims({ project: root, claimIds: [run.claim_id], via: "block-run-interrupted" });
    settled.push(cut);
  }
  await archiveSettledBlockRuns(root);
  return settled;
}
