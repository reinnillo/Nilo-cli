# Guide: the owner's view

`nilo view` is for the owner, not for you: a local, live page showing what Nilo is doing, where in the
flow it is, what happened and what it expects from them, without reading files. You keep working with `next`.

- Offer it once per session. If `next` carries `view`, one is already open: give its URL. If not, and the owner
  wants to see it, run `nilo view`: it leaves it serving in its own process, prints the URL and exits. The
  owner can also launch it from their terminal. A second `nilo view` reuses the existing one; `nilo view --stop`
  closes it and `--foreground` serves it in the terminal until Ctrl+C.
- `nilo top` is the same inside their terminal, for those who do not want to open the browser or are on SSH: who is
  working, their limits, what comes next and the Human-Gate questions, which they answer there. It is only for the
  owner: it is denied to you (`TOP-NEEDS-TERMINAL`). Offer it to them; do not run it.
- `--no-open` does not open the browser (a server with no desktop) and `--port N` sets the port. It only listens on
  127.0.0.1.
- In "Decisions" the owner can answer their questions with one click, if they authorized that browser with the code
  given by `nilo view:allow` in their terminal. It is only theirs: it is denied to you (`VIEW-NEEDS-TERMINAL`), and do
  not try to authorize one. If they ask you how to answer from the page, give them that command. The answer reaches
  `next` like any other.
- With that permission they also decide there, without commands: in "Work" they pause or resume a stream, and in
  "Settings" they turn unattended work, resuming after the quota returns and inspection on or off, connect their chat,
  open the project to it, choose notifications and switch or split their accounts. Setting up autonomy the first time
  is still yours: `nilo guide autonomy`.
- If the output carries `remote`, the owner is on SSH and that address does not open in their browser: pass them the
  text as is, with the command that brings the page to their computer. If it carries `notice`, the system does not allow
  watching more files: the page works and sees changes every few seconds; tell them the command that raises the limit if
  they want it to be instant again.
- The sections: "Now" (the current step, the next one, and what it is waiting for, why and whether it is their turn),
  "Work" (the tree with its progress and each unit's cycle), "Agents" (each delegation over time and the runs from
  another provider), "Observatory" (the usage of all providers), "Activity", "Decisions" (the Human-Gate questions with
  the command for each option, the findings, the memory and the notes), "Files" and "Settings".
- To share it without the repo: `nilo view --export FILE` leaves a single HTML file with the state at that moment. It
  carries what is seen on the page, without sensitive files and with secrets redacted; even so, check who you send it
  to.
- `nilo view --json` prints the model the page renders, with the same figures as `next`, `work:list`,
  `delegation:list` and `human-gate:list`.
- In "Work", "Parts" gathers the initiatives in `next`'s delivery order, with their progress, the owner's answers, and
  the architecture and last recorded check of the affected apps. Earlier checks that were not
  recorded appear without a result, not as passed. In the time machine, this table shows current
  data and says so.
- The usage they see comes from the usage log (`.Nilo/runtime/metrics/usage.jsonl`): Claude subagents, the
  main Claude or Codex session at the end of each turn, and each external run or unattended session when it closes. What
  the provider reports is measured and it is never estimated: a Gemini run, without a verified format, is left
  "not measured" with its reason, and cost appears only if the provider gives it.
- Live, each change arrives with what the server computed and in order, and a banner says what changed: which unit, run,
  delegation, question or subagent went from which state to which, with a link to its place.
- The notes (`notes` section): the open ones with their state (open, in progress, to be checked) and their topic, and
  those closed in the last 30 days; with many, the most recent ones and their total. Search and the full note go through
  `/api/notes/search?q=` and `/api/notes/show?id=N-NNN`, without loading them all; the exported copy does not search.
- The Observatory reads the `usage` section (`nilo view --json`) and its filtered detail, `/api/usage`:
  - *Measured tokens* and *not measured*: what is not measured counts separately, never as zero.
  - *Cache used*: of the input, the part read from the cache.
  - *Cost*: only what the provider reports; Nilo has no prices.
  - *Tokens by provider over time* (by hour under 48 h, otherwise by day), *by model* (as its
    provider reports it), *duration and turns* (of the runs that reported them), *how they ended* and the
    *active pauses* of each account.
  - *Role × model*: tokens per finished unit and, only where the role causes them, its results: the developer and
    UI/UX cells carry the average rounds of their units' runs and how many of their blocks passed the first
    audit; the auditor's, the audits it did. They are the same figures as `nilo metrics`. Each cell says
    how many runs support it; a gray cell has no data for that metric.
  - The filters (range, provider, model, role, initiative) go in the link (`#/observatorio?proveedor=codex`).
    A bar or a cell filters its runs, and each run leads to its delegation, its run and the line of the
    log that holds its measurement. The exported copy shows the aggregate, without filters.
- The page moves only with what changes: on switching sections, the tab indicator travels and the content
  enters staggered; live, only what arrived flashes, counters climb from their previous value, bars
  arrive with inertia, a chip bounces on a state change and the bars of open delegations grow over
  time. Activity enters staggered and appears on scroll, and a pending Human-Gate question pulses until
  it is answered. With "reduce motion" on in the system nothing is animated, and with the tab hidden it pauses.
- **Ctrl+K** (⌘K on Mac) opens the palette: type to jump to a section, a unit (by its id or its reference),
  a delegation, a run or a file. It is fully keyboard-operable: arrows, Enter to go and Escape to close.
- **The time machine** (the clock button): a slider over the activity paints the units, delegations
  and Human-Gate questions as they were at each instant, and a notice says the past is being shown. It rebuilds it
  by undoing the effect each record left on the activity; the next step and the totals are always the current
  ones. "Back to now" or the slider's last stop return to the current state.
