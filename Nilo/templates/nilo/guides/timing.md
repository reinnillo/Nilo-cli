# Guide: times, waits and what changed

For when the owner asks why something takes long or why it is stopped, and so as not to reread what has not changed.
Answer them with what is measured. If it was not measured, say so: "unknown" is an answer.

## Why it is stopped: `cause` and `waits`

Every `next` step that only waits carries `cause`: the code, since when and what it was decided on.
`nilo next --detail waits` gives that of each open unit. On the page, "Now" shows the same and separates out what is
up to them.

- **Up to the owner:** `human-gate`, `budget`, `stream-paused`, or an account not signed in. Tell them once, with what
  they can do. Do not resolve it for them.
- **Up to you or another role:** `unit-blocked`, `suite-failed`, `block-audit`, `plan-audit`, `deploy-failed`,
  `live-failed`. `next` gives the step.
- **Passes on its own:** `agent-working`, `external-running`, `capacity`, `memory`, `provider-paused` with a time. Do
  not poll or relaunch: do what `next` gives in the meantime.

A cause says what is holding the unit back now. It does not say whose fault it is or how much time has been lost.

## Where the time went: `nilo diagnose`

`nilo diagnose --id UNIT`, `--initiative ID`, or `--since ISO` and `--until ISO` for a period. On the page it appears on
opening a task.

1. **Look at `coverage` first.** It is the share of wall-clock time that some recorded stage explains. Below 60%, do not
   draw a cause from what is there.
2. **Do not add up `kinds`.** Two agents at once, or a tool inside an agent, count in both types;
   `overlap_ms` says how much. The unit's time is `wall_ms`.
3. **`unknown` is time nobody measured,** not lost time. `gaps` gives its longest holes and whether someone had the
   unit reserved then. A computer turned off, a closed session or an agent that does not record look the same.
4. **`queued_ms` is what it waited before starting.** `open` are stages that did not say when they ended: they do not
   count. `account_pauses_ms` belongs to the whole account, not to that unit.
5. **`summarized_until`** warns that anything before that date is now only kept summarized by month.

Where each type comes from: the model and the tools, from your own application's log (`provider+tool`, not separated,
when it runs in another CLI); tests, from the commands Nilo runs; `wait-owner`, from its questions; `wait-capacity`,
from the agents that did not fit; `wait-provider`, from the account's pauses.

## What to reread: `since_previous`

An assignment is computed when requested, so it is never stale. If there was already another one of the same role on the
same unit in the last seven days, it carries `since_previous`: paths in `changed`, `gone` and `new`, `decisions` that
changed, and how many are unchanged.

- If you read the previous one, reread only that. If it is your first time on the unit, ignore it: read everything.
- It only speaks of what the assignment cites. What you opened on your own is not there.
- That a file is unchanged does not prove your earlier conclusion still holds: an auditor checks again.

## What is read and reread

`nilo metrics:subagents` gives `reads` per role: what the same agent read again and what another agent on its unit or
the session had already opened. The latter is not an avoidable cost by itself: a new agent starts with nothing read.
What a program reads internally is not seen. Compare two periods of the same project, never two different projects.
