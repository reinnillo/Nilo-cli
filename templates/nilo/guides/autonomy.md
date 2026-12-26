# Guide: machine autonomy

Nilo can wake up on its own, with nobody opening a session: a system timer runs `nilo wake`, which decides without
spending tokens whether there is work and, if there is, opens an **unattended session** of the orchestrator with that
project's AI account. It only works the authorized initiatives, on its own branch and without publishing anything. The
owner types no commands: Nilo proposes it, the owner answers, and afterwards only checks the status and turns it off.

## What the owner experiences

1. **Nilo proposes it.** On a machine without autonomy and with pending work, `next` returns `autonomy_offer` once:
   what it does and does not do, the machine type it detected and the account it would use. The session asks with its
   question tool: yes or no, which initiatives and in what order, and whether the type is right.
2. **The owner answers, and nothing else.** On a yes, the session runs `nilo autonomy:setup` and tells them the
   authorized list. On a no, it is not proposed again in that project; on "later", after 7 days. The owner types no
   commands.
3. **Afterwards they only check and turn off.** `nilo autonomy:status` shows each project, its list and the last
   session. `nilo autonomy:off` turns the project off; to turn it back on, run `nilo autonomy:on` with a new list.

## The authorized list

- `nilo autonomy:on --initiatives segunda,primera [--project PATH]` authorizes those initiatives in that order.
  If one is waiting for the owner at the Human-Gate, it moves to the next one and comes back when the answer arrives.
- When the whole list is finished, autonomy turns off. `off` turns it off earlier and ends the session at the next
  heartbeat.
- An initiative of a paused stream (`nilo stream:pause`) is not worked on even if it is on the list: it moves to the
  next one and comes back when the owner resumes it with `nilo stream:resume`.
- Without an end time, it can spend the available quota: each session has the `max_session_minutes` limit, and an
  exhausted quota pauses the account. The previous record reads as off and must be turned on with the list.
- Neither `on`, `off` nor `setup` runs from an unattended session.
- `NILO_WAKE_DISABLED=1` in the timer's environment or in `NILO_HOME/autonomy.env` is the administrator switch-off: it
  overrides everything else.

## For the agent: setup and install

- `nilo autonomy:setup --initiatives ID[,ID…] [--type server|pc] [--account PROVIDER:ACCOUNT]` does everything for
  the machine in one step, idempotently:
  - the type, given or detected (Windows and macOS are `pc`; a Linux with a battery or a graphical session is `pc`,
    otherwise `server`). A `pc` only works while idle (15 minutes without use, `idle_minutes`) and plugged in;
  - the account: the one given, the main one the owner chose, or `<session provider>:default` (the session already
    signed in on its CLI). Before installing anything it checks that its CLI is found with the terminal's PATH and, if
    the CLI says so without spending a model, that it is signed in; otherwise it stops;
  - the record and the timer (`autonomy:install`), with its PATH, its linger and its test; if the test fails, it stops
    without enabling autonomy;
  - the ordered list of authorized initiatives.
- `nilo autonomy:install --type server --account claude:cuenta-a --token-created 2026-11-20` is the piece `setup` is
  composed of, for advanced cases (another account with its token, `--token-created` to warn before it expires). It
  writes the system timer: a systemd user timer with `Persistent=true` on Linux, a Task Scheduler task on Windows and
  a launchd agent on macOS, every 15 minutes (`interval_minutes`). Reinstalling duplicates nothing.
- The timer runs with the system's minimal environment, so it carries the `PATH` it was installed with: install from a
  terminal where the account's CLI (`claude`, `codex`), `nilo` and `git` work. Only `PATH` is copied, never other
  variables. `NILO_HOME/autonomy.env` still overrides it if you want a different one.
- On Linux, Nilo leaves the user's linger enabled (without it, the user timer does not run without a signed-in
  session). If the system does not allow it, it fails with `AUTONOMY-LINGER` and the only command that fixes it:
  `sudo loginctl enable-linger <user>`.
- **The installation is tested through the timer itself.** Its sister unit (`nilo wake --probe`, same environment and
  executable) checks that each account's CLI and `nilo` are found and that what it launches survives the end of
  `wake`. If anything fails, `install` ends in `probe-failed` with each check and its reason. `autonomy:status` and
  `nilo doctor` show the last test; `nilo doctor --probe` repeats it.
- The record lives in `NILO_HOME/machine.json` (by default `~/.nilo`). The agent cannot write there except through
  these commands. `nilo autonomy:uninstall` removes the project; with no projects left, it removes the timer and the
  record.

## Accounts and tokens

- **Connecting an account belongs to the owner, in their terminal:** `nilo account:connect` guides them step by step,
  also to give a year of access to the one already signed in (1.7.4); `nilo account:connect NAME` goes straight there.
  On Claude it opens the sign-in that lasts a year (`claude setup-token`) and a file for them to paste the token into;
  Nilo checks that it works, records when it expires and never shows it. With `--folder`, and always on Codex
  (`--provider codex`), the account has its own folder and sign-in. You do not run it for them: give them the command.
  Repeating it renews the account.
- **Nilo proposes it once (1.7.4),** when the session opens: connect another account if there is only one, or split the
  agents if there are several not yet split. Tell the owner in one sentence and record their answer with
  `nilo account:offer --decline` or `--later DAYS`; if they want to split, `nilo account:share --all`. Do not insist.
- `nilo account:use NAME` changes the main one and the projects that used the previous one, without signing in again;
  with `--project`, only that one. It does not touch the timer, and whatever is open finishes with its account.
  It opens a new terminal to see whether it really signs in with it and, if not, asks the owner and adds one line at the
  end of their profile (`--terminals` skips the question, `--off` removes the line). Their profile is theirs: Nilo
  refuses it from an agent, so give them the command. `nilo doctor` checks it again.
  `nilo account:list` says which is the main one, who uses each and when it expires. `nilo account:remove NAME`
  forgets one nobody uses.
- The token lives in `NILO_HOME/accounts/PROVIDER@ACCOUNT.env`, readable only by its owner. One written by hand
  (`CLAUDE_CODE_OAUTH_TOKEN=…`) works the same; its date is recorded with
  `nilo account:connect NAME --token-created YYYY-MM-DD`.
- With an API key (`ANTHROPIC_API_KEY` in that file), `max_budget_usd` in the machine record puts a spending cap per
  session. With a subscription the cap is time: Claude Code does not expose plan usage to a process, so the limit is
  each session's time, and the available quota can run out.
- `nilo doctor` and the report warn from 30 days before the token expires.
- A session that ends because the quota ran out pauses that account until it resets; one that is signed out, until the
  owner signs in or puts a new token. Meanwhile nobody relaunches it; another account on the machine carries on.

## What `wake` decides

On each tick, from cheapest to most expensive: the administrator switch-off, the active list, on a PC idleness and
power, and per project the account pause and whether `next` has something executable without the owner that another
live session is not already working on. Between projects, first the highest-priority work (`nilo initiative:priority`,
the same rule `next` follows), and one session at a time per account. With nothing executable, the daily inspection
(below). Every tick is recorded with its reason: `nilo wake:runs`.

- If it launches nothing, the wake-up's reason comes from its projects (`reasons` counts them): a single one is named
  with its why (`held-elsewhere: ID is worked by session … until …`); several are summarized
  (`held-elsewhere (1), account-paused (1)`).
- The session it launched carries its ending, read from its record in the project:
  `session_ended: INTERRUPTED (SIGTERM), after 9 s`, `COMPLETED, after 2400 s` or `no supervisor` if it stopped beating.
- Your open chat does not stop autonomy. What is divided up is each initiative: the session working one holds it
  exclusively (one lease per initiative), and `next` leaves it out for the others, which carry on with another; if
  `next` gives you nothing because another one is working on everything, `held_elsewhere` says who and until when.
- To take over what the unattended session is doing: `nilo autonomy:takeover --session-id ID` (yours). It stops it,
  releases its claims and delegations and passes its initiatives to you; `next` gives you the step it was on.
- Whoever holds an initiative releases it when closing their session (SessionEnd, on Claude and on Codex): the next
  tick does not wait for it to expire. The lease's 30 minutes remain for a session that dies without closing.

## Continuing when the quota comes back

Without installing autonomy, the owner can ask for whatever is cut off by the quota to continue on its own (1.7.3):

- `nilo resume:on` turns it on in a project and `nilo resume:off` turns it off; it comes off. It is the owner's
  decision: offer it when one of their sessions is cut off, and do not turn it on without their yes.
- When a conversation working an initiative is cut off, an appointment is left at the time the provider gave. At that
  time, or when the computer is turned on if it was off, Nilo resumes that same conversation, only with that
  initiative and with the limits of an unattended session.
- It does not resume if the owner already went back to that conversation, if another session is working the initiative,
  if no open work remains or if they turned it off. If the quota runs out again, it leaves another appointment, up to
  five in a row.
- The next session and `nilo autonomy:status` say what will resume and at what time.

## The daily inspection

The inspection is a watcher separate from the initiative work: once a day it reviews the project (bugs, hidden errors,
broken builds, dependencies and leaks), **writes no code and creates no work**, and leaves you a summary to decide on.
**It is off by default**, also on install, and enabling autonomy does not turn it on: it is a separate decision,
project by project.

- `nilo autonomy:inspect:on [--project PATH]` turns it on and `nilo autonomy:inspect:off` turns it off. It is stored in
  the machine record, which the agent does not write; reinstalling keeps the choice. It runs with its own switch, even
  if initiative autonomy is off. `autonomy:status` and the report say in which projects it is on, the last one and the
  next one.
- `wake` launches it when due (24 hours after the last one) and with no executable work on the authorized list:
  initiative work always goes first. Days with the machine off produce a single one on return. In the wake-up record:
  `inspect-off`, `inspect-not-due` or `launched` with reason `inspect`. If what could advance is waiting for the
  owner's answers, the reason is `owner-waiting`, with its initiatives and questions. A listed initiative whose
  executable work is waiting for an answer does not stop the others: the automatic run moves to the next one that has
  work.
- Usage budget: `agent_runtime.budget.<provider>: { tokens_per_window, window_hours (5), stop_at_pct (70) }`
  in `.Nilo/config.json`. On reaching the cutoff, neither the wake-up nor the unattended session launches another agent
  of that provider until what was spent leaves the window (reason `budget`, with what was spent and when it comes
  back); `nilo report` gives the spend per window. It is Nilo's, not the account's: what is spent outside Nilo does
  not count. Without a budget nothing is cut off, and `autonomy:on` recommends declaring one.
- The inspection session does not change branches and is launched unable to edit or commit (`INSPECT_DENY`): what it
  records is written by Nilo's commands. Turning the inspection off ends it at its supervisor's next heartbeat; an
  initiative work session is not affected.

It has two layers, from cheapest to most expensive:

1. **Without a model** (`nilo inspect`): the validations the project declares and, for each detected ecosystem, the
   build, the tests and the dependency audit it does not declare, each with its time limit; the sensitive-material
   detector over what is versioned; and again the http probes the exploration recorded against this machine. It spends
   no tokens: the owner can run it whenever they want. Each failure is a finding with a fingerprint: repeated, it is
   not duplicated; fixed, it is resolved.
2. **With a model** (`nilo inspect:explore`): the explorers, only on what was committed since the baseline (the HEAD of
   the last finished pass) and what the first layer flagged. With no changes and a clean first layer, it is not
   launched.

When it finishes, `nilo inspect:triage` closes the pass **without deciding anything**: each open finding waits for the
owner, and the summary stays in `.Nilo/exploration/INSPECCION.md`, by severity, each with what is happening, the
evidence, the impact and the proposal. Something critical (a password in the repository) also opens an issue in the
repo, like urgent matters.

**What the owner decides.** In their next conversation, the hook on their message raises the pending ones once, and
again only if they change; `next` returns them in `inspection_pending`. The session tells them in a few words and
applies what they say, one by one, with `nilo inspect:decide --finding H-NNN --authorize|--decline|--later
[--initiative ID] --session-id ID`: authorized, it becomes a unit of the orchestrator that diagnoses and plans the fix
in the initiative they choose (`mantenimiento` if they name no other; for a file that keeps piling up, its
reorganization); declined, it does not come back while its detail does not change; "later" (`--later`), it is kept in a
note with its evidence and impact and leaves the question under the same rule. It is the only path from a finding to
work, and it is denied in an unattended session.

Turning the inspection off does not delete what it already created: the findings, and the work the owner authorized,
stay.

## What an unattended session does and does not do

- It is a normal orchestrator session, without an interface (`claude -p`, `codex exec`), with the prompt to follow
  `next` until there is nothing executable. It ends on its own: sessions are not chained.
- Its supervisor lives apart from `wake`: on Linux with systemd, in its own transient unit
  (`nilo-unattended-<id>`, the one `autonomy:status` names), so ending `wake` does not kill it. Likewise the external
  runs it launches (`nilo-external-<run>`).
- Its time cap is the machine's (`max_session_minutes`, 120 by default).
- It works on the `nilo/auto/<initiative>` branch: whatever it does is reversible and the main branch waits for the
  owner.
- It does not publish: `nilo deploy` and a `git push` are denied while there is a live unattended session in the
  project, and the session is launched with the provider's deny rules for push, services and migrations (on Codex, its
  write sandbox without network).
- What belongs to the owner goes to the Human-Gate and waits: the session does not decide it.
- High-risk matters are always judged by an auditor in its own process, never by a subagent of the session. If it
  cannot be launched (quota, cap, budget), that delivery waits (`auditor-unavailable`) and the rest carries on; each
  wake-up retries it without opening a session. Do not judge it yourself or work around it.
- The owner wins: as soon as they type in their session, they take charge, the unattended one stops pushing and its
  supervisor ends it.

## On return

- `nilo report` returns the report: the list and its state, the project inspection, the wake-ups (those that launched
  or failed, with their reason, and the rest counted by reason) and what each unattended session did, with its branch.
  `risky_approved` names each high-risk unit that was approved and who judged it: always tell them, in your own words.
- In the owner's session, `next` names each finished unattended session once (`unattended_finished`): tell them in a few
  lines, review its work on its branch before integrating it and let them decide what to publish.
- Urgent matters do not wait for the report: a broken build in a block's last audit, a signed-out account or all the
  work waiting at the Human-Gate open an issue in the project's repo, one per incident and at most one a day; so does
  a critical finding from the inspection that awaits their authorization.
