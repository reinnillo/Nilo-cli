import { releaseHolderClaims } from "#work/claims";
import { unsettledBlockRuns, withStaleCut, writeBlockRun } from "#work/block-runs";

/** Asienta los runs que murieron sin cerrarse: su registro dice INTERRUPTED y su claim se suelta. */
export async function settleStaleBlockRuns(root, { now = Date.now() } = {}) {
  const settled = [];
  for (const run of await unsettledBlockRuns(root, { now })) {
    const cut = await writeBlockRun(root, withStaleCut(run, { now }));
    if (run.claim_id) await releaseHolderClaims({ project: root, claimIds: [run.claim_id], via: "block-run-interrupted" });
    settled.push(cut);
  }
  return settled;
}
