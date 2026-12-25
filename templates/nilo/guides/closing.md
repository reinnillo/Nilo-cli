# Guide: closing a unit

There is no separate closing: a unit reaches `DONE` with the auditor's PASS or, if it does not require an audit, with
its delivery (`history:record --outcome COMPLETED`). On arrival, Nilo releases its claim, completes its delegations,
and regenerates `current`.

- Verify that the verdict is limited to the candidate and its direct acceptance criteria.
- Do not close a `RELATED-FOLLOW-UP` without evidence, causality, paths, an existing target unit, and a bidirectional
  relation. If the target unit is already `DONE`, drift in its historical evidence remains a warning.
- `UNRELATED-EVIDENCE` creates no debt and does not block the candidate. A global health failure does not widen the
  scope. It is not lost: Nilo leaves it in a note (`note:list`), a new one or the open one that already talks about the
  same thing, and the finding keeps its number.
- Reject technical debt without a responsible unit.
- An open `DIRECT-CANDIDATE` finding fails the delivery: PASS does not come until it is resolved (guide `audit`).
- In a project that publishes, the unit of a delivery phase closes with the real system tested: `nilo verify:live` in
  `PASS` after the last publication (guide `live`). `next` warns you beforehand in `before_close`. If it cannot be
  tested, do not write it down as pending: `nilo verify:skip --id ID` asks the owner, and their yes closes it and is
  recorded.
- A Human-Gate question with `needed_before: close` holds the step that takes the unit to `DONE`. Do not wait with the
  unit: `next` continues with other work, and when the owner is there you ask it in a batch (guide `human-gate`).
- Before saying "done": tests, `git diff --check` (with git), findings, `generate`, and `validate`. If a gate is
  missing, report the exact blocker.
