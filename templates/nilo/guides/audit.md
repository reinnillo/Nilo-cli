# Guide: auditing

Each code delivery is judged as soon as it arrives, even if its block siblings are still working. An auditor judges
only high-risk ones (`high`, `critical`, or `l5`); the rest are closed by their acceptance, which Nilo launches with
each delivery (`nilo code:block:accept` launches it by hand), through the same path.

For high-risk work, Nilo launches its auditor as soon as the delivery arrives, as a CLI process and without waiting for
the session: `next` gives its run (`nilo external:status --run RUN --wait`) and there is no need to delegate another. If
it cannot (account paused, cap or budget full, CLI not signed in), `next` proposes delegating it and says why; in an
unattended session there is nobody to delegate it to within it: it waits and retries (guide `autonomy`). If its run ends
without a verdict, `next` assigns it again.

A unit that depends on a sibling is judged with it or once it closes (`waits_for`), and those that share files,
together. With the last one of the block, the joint check also runs: the acceptance of the already closed ones and the
project's validations. PASS takes the unit to `DONE` in the same command that gives the verdict: there is no receipt or
separate closing.

1. `nilo claim --block INITIATIVE/B-000 --owner AGENT_ID --role auditor` takes the high-risk deliveries you can judge
   now with one `claim_id`, or none. `--owner` is your `agent_id`. `BLOCK-CLAIM-REFUSED` names the unit and the reason:
   whoever delivered part of the block does not audit it (`AUDITOR-NOT-INDEPENDENT`). A code unit is not claimed on its
   own as auditor (`CLAIM-AUDIT-BY-BLOCK` gives the block command).
2. `nilo code:block:show --block INITIATIVE/B-000` says what can be judged now and by whom (`judgeable`), what is
   waiting for another, and what is still being worked on.
   `nilo code:block:checks --block INITIATIVE/B-000 --out PATH` writes to PATH the list of checks for your units (each
   check of each unit you judge and each open `DIRECT-CANDIDATE`) with empty `status` and evidence: fill them in after
   judging, without touching `unit`, `check`, or `finding`. Do not copy it by hand.
3. `nilo code:block:audit --block INITIATIVE/B-000 --agent-id AGENT_ID --claim-id UUID --delegation-id UUID
   --check-results PATH`. PATH is the one `next` and your `launch_prompt` bring
   (`.Nilo/runtime/block-audits/INITIATIVE/B-000/check-results.json`): a list with the checks of the units you took,
   each with the unit it judges:
   `[{"unit": "INITIATIVE/U-000", "check": "...", "status": "PASS", "observed": "...", "evidence": "..."}]`. All are
   validated before any acceptance is executed, and each unit's acceptance runs in its own lane, without proposal or
   approval.
   - The command does not wait for the suite: it immediately checks what would prevent it (checks, claim, block
     ready), launches the audit detached, and returns its `run_id`. Read the verdict with `nilo code:block:status
     --run RUN --wait` (waits up to 9 minutes; if it is still running, ask again), or add `--wait` to
     `code:block:audit` itself. If the host cuts off the command or you end your turn, the run continues and your block
     claim belongs to it until it closes; repeating the command while the run is alive returns that same run.
   - If a unit fails, only it goes back to its developer with its findings, and Nilo releases your block claim. Those
     that depend on it wait to be judged with its correction; the rest are tested without it and closed.
   - With each PASS, Nilo makes one commit per unit and per repo with what is in its reservation, in dependency order,
     the unit ends up in `DONE`, and your claim is released automatically. If a git hook rejects a unit's commit, it
     goes back to its developer like a FAIL with the hook's output; those in the block that depend on it wait to be
     judged with its correction, and the rest are closed. Without a git identity (`BLOCK-COMMIT-FAILED`) nothing is
     recorded: configure it and repeat the command.
   - If you cannot judge a unit without a diagnosis (a failure you cannot attribute), request the debugger for it:
     `nilo code:run:debug:open --id UNIT --claim-id UUID --reason TEXT`. It releases your block claim and does not use
     up a round; the unit is audited again when the debugger returns it (guide `debugging`).

- Acceptance runs on the host, in the unit's lane.
- In a `visual: true` unit with `high`, `critical`, or `l5` risk, the brief includes `visual_evidence` with `visual`
  read scope. Open its captures and check them against criteria, states, sizes, legibility, contrast, focus, and
  overflow, plus console and failed requests. Cite files and observations in the checks: the existence of evidence is
  not a PASS. The project's acceptance command must leave files in `acceptance.visual_evidence`; if it is missing or
  empty, acceptance fails with `VISUAL-EVIDENCE-REQUIRED`, even if the command ended with exit 0. Nilo keeps each run
  outside the candidate so that its paths survive the isolated tree. At low risk this visual review is not required.
  Verify that the captures correspond to the candidate and cover its states and sizes; do not infer from an image that
  interactions it does not show work. The visual scope only widens reading of the evidence.
- If it fails in the isolated tree, Nilo repeats the command once on the candidate and runs it once on the base.
  `acceptance_comparison` records the attribution per command: `CAUSADO` (base green and candidate red twice) fails;
  `PREEXISTENTE` (base and candidate red) opens a follow-up with the three runs and uses no round if nothing else
  fails; `INESTABLE` (the candidate changes result) leaves the unit open, without using a round. The unit's
  own role claims it again, fixes the test and delivers, without using an attempt and at most twice; if the environment
  was at fault, fix it and repeat the acceptance. `next` offers both, not another diagnosis. The verdict
  clarifies that the command may cover more than the write-set: it does not attribute individual tests from their
  text. An independent finding by the auditor still fails it. When there is nothing reliable to compare with, it does
  not compare and keeps the failure: `UNAVAILABLE` with its reason (no isolated tree, a base that does not keep the
  content, or a repository created during the unit whose previous content nobody kept). `without_before` in the
  candidate names those repositories: they were measured from their own history, so read them whole.
- A `refactor` unit (a reorganization) runs its acceptance on the base and on the candidate: if it does not pass on the
  base, it fails with `REFACTOR-BASE-RED`, because it cannot prove that it preserves behavior.
- If an app the block touches has an architecture contract, its `check` runs once in the block's acceptance. A new
  violation fails (`ARCHITECTURE-CHECK-FAILED`) whatever the risk, even without an auditor; what was already in its
  record of existing violations does not. The verdict neither relaxes nor disputes it: it is the rule the owner chose
  (guide `architecture`).
- If what you judge completes both sides of an interface with `check`, Nilo runs it with the real code of both
  (`interface_checks`), whatever the risk: if it fails, the one that uses it fails; if the other side is not on this
  machine, the delivery is left unjudged, never PASS. Once all are closed it remains as a `contrato` validation of the
  project, which runs on every joint check and in `nilo inspect`. One side passing against a simulation of the other
  does not prove it.
- A test that needs a service (e.g. PostgreSQL) brings it up in its own command.
- An open `DIRECT-CANDIDATE` finding fails its unit until you verify it fixed in the block audit: one more check in
  PATH, `{"unit": "INITIATIVE/U-000", "finding": "ID", "status": "PASS", "observed": "...",
  "evidence": "..."}`. With the unit's PASS, Nilo resolves it on its commit. Without that check, or with FAIL, the unit
  goes back to its developer.
- Debt that does not belong to this candidate goes in `nilo finding:add --classification RELATED-FOLLOW-UP`. Without
  `--target-id` it opens a follow-up for the block, and the orchestrator's session creates the unit that takes it on.

## The verdict

- A FAIL identifies check, expected, observed, evidence (output and file:line), constraint, and a concrete minimal
  recommendation. Add `failure_class` only if it is not `LOCAL_IMPLEMENTATION` and you can support it:
  `CROSS_MODULE_REGRESSION`, `SPEC_MISMATCH`, `AMBIGUOUS_REQUIREMENT`, or `ARCHITECTURAL_CONFLICT`.
- A PASS requires real `observed` and `evidence`: the output of the command that was run.
- The declared `direct_tests` were written by the implementer and the harness did not run them: they are not proof. If
  the real run contradicts them, it goes into `contradicted_declarations` and into the FAIL. The one that carries
  `verified: true` (`source: code:run:try`) was run by Nilo, on this same delivery.
- Debt that already has a responsible unit does not fail this candidate: the criterion is PASS and the debt goes in
  the finding (`registered_follow_ups`).
- The run declares the round budget (`max_rounds`), not you.

## An initiative's plan

An initiative with any `high`, `critical`, or `l5` risk unit, or with more open units than
`agent_runtime.plan_audit.min_units` (8), does not launch those that have not started until your PASS. There is no
claim or diff: you read `.Nilo/work/queue/<initiative>/` and judge the plan against `nilo guide planning`, never
against what you would do.

- An initiative solves one problem; each unit has a verifiable objective, criteria that check it, and a write-set that
  covers it without spanning more.
- Its acceptance test judges what the unit changes: `nilo plan:lint --initiative ID` gives the signals of broad or
  shared tests and of missing dependencies; a justified one is fine if its reason is true.
- `depends_on` reflects what a unit reads from another, the risk is that of the change, and what belongs to the owner
  goes to the Human-Gate, not to a unit.
- A FAIL carries one `--finding` per demonstrable finding: the unit, what part of the guide it breaks, and the minimal
  correction. Without a demonstrable finding, PASS: a preference is not a finding.
