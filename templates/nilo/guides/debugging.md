# Guide: debugging an escalated cycle

- A block that failed the joint check (the project's suite, or the acceptance of an already closed unit, with the last
  delivery) stays `BLOCKED` (`code:block:show` gives `ready: debug` and `suite_failures`). No unit spent a round. Take
  the block with `nilo claim --block BLOCK --owner YOUR-ID --role debugger`, reproduce the failure and record
  `nilo code:block:diagnose --block BLOCK --agent-id YOUR-ID --claim-id UUID --delegation-id UUID --diagnosis PATH
  --culprit UNIT|preexisting`. With an unclosed unit, the next judgment gives it the FAIL with your diagnosis. With
  `preexisting` (the suite already failed without the block), the failure becomes follow-up work of the orchestrator
  session.
- The record of a failed command keeps only the end of its output. `output_file` names the whole of it, without
  secrets, under `.Nilo/runtime/outputs/`: read there which test failed before you call it unstable or run it again.
- While that follow-up is still open, another block that fails the same validations needs no debugger: `next` gives the
  session `nilo code:block:diagnose --block BLOCK --cite CITED-BLOCK --session-id ID` with both outputs. If it is the
  same failure, cite it; if not, delegate the debugger as usual.

- `ESCALATED` and `DEBUGGING` leave the unit `BLOCKED` because only the debugger continues from there. It is not an
  owner decision: open the task with `nilo code:run:debug:open --id UNIT`, claim with `--role debugger` and delegate the
  diagnosis. `nilo brief --role debugger --id UNIT` returns the failed rounds, the class, the hypotheses and the line
  ranges involved.
- On demand: the developer, the auditor or the orchestrator open debugging on a unit in development or waiting for
  audit, at any phase, risk or block, with `nilo code:run:debug:open --id UNIT --claim-id UUID --reason TEXT`. Whoever
  holds the claim passes their `--claim-id` and it is released on opening (the block's one if it is the auditor's). It
  spends no round. Each run has 2 sessions; once they are spent, opening another ends the run in `FAILED` and the
  orchestrator session decides it.
- `nilo code:run:debug --id UNIT --agent-id AGENT_ID --claim-id UUID --delegation-id UUID --diagnosis PATH
  --outcome DEVELOPING|AUDITING|FAILED`. The diagnosis names the cause, a minimal reproduction and the proposed change.
  Its PATH, like that of `code:block:diagnose`, is the one `next` and your `launch_prompt` give, inside
  `.Nilo/runtime/`: do not leave it in `/tmp` or in the root.
  The session goes back to whoever requested it and releases the debugger's claim.
- `--outcome DEVELOPING` (only if it was opened in development) returns the unit to the developer in the same round,
  with the diagnosis in their brief. `--outcome AUDITING` (from audit or escalation) returns it to audit: what you fix
  is judged by the independent auditor. The debugger does not close the run.
- `FAILED` closes the cycle and the orchestrator session decides with the dossier's findings and diagnoses
  (`code:run:show`): it amends the contract (`work:update`) or keeps it (`decision:record`), and when the unit is
  delegated again the new cycle opens. A FAIL with no budget left after the second session also leaves it in their
  hands.
- The debugger is still bound to the unit's scope unless the orchestrator explicitly authorizes otherwise
  (`--scope-authorization`).
- What the unit changed is what its reservation covers (its write-set and its extensions), against its candidate's
  base: what another unit writes in the same tree does not enter its delivery. A path you changed outside it goes in
  `extensions` with its reason: it enters the delivery, or the delivery is refused saying why.
