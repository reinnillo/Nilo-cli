# Guide: agents from another provider

Your subagents are from your provider (`delegation:add`). If another one's CLI (Claude, Codex, Gemini) is installed on
the machine, it can do for a unit what your provider cannot: images and visual work (Codex), very long context to read
many documents at once (Gemini). It uses the owner's account at that provider:
their standing decision covers it, so it is not asked per initiative; a "no" they already gave in an initiative is
respected in it. With several accounts, it is this project's or the main one (`nilo account:list`); connecting them and
switching from one to another is up to the owner (guide `autonomy`).

## Roles in the other CLI

The owner decides per role which CLI runs it (`ROLES.md`, `nilo profile:set --role ROL --executor`);
by default, the developer and the explorer are run by the one that is not yours, when it can. You do not decide it:
`next` and `delegation:add` carry `executor`. With `external-cli`, `delegation:add`
launches the role's run and the delegation is left `DISPATCHED`: call no tool; the run claims, works and
delivers like a subagent, and you follow it with its `status_command`. With `subagent`, launch it yourself;
`executor.why` says why the other CLI cannot right now (pause, session down, not installed, sandbox down, protection
not verified or hooks not trusted).

- **Work is split across accounts, not only across CLIs (1.7.3).** A role's executor can be an owner's account
  (`claude:trabajo`) or a list in order of preference (`claude:trabajo,codex,principal`): the first one that can is
  used, and `executor.account` says which. Another account of your same provider runs as a separate run, without your
  conversation. Each account has its own slots (`external_runs`).
- **Nilo can split them on its own (1.7.4).** If the owner said which accounts take part (`nilo account:share`), each
  role they did not pin goes to the one with the most headroom: how much quota it has left, how long until it comes back
  and the agents it already has. A unit stays on its account while it can. `executor.why` gives the numbers. Do not pin
  a role yourself to change it.
- **If the chosen one runs out of quota, the owner decides** (`nilo profile:set --on-exhausted`): `wait` waits for it,
  and `next` says until when; `other-provider` continues with another provider; `any-account`, only in Claude, with
  another of their accounts. Do not change accounts or settings yourself in order to continue.
- **Nilo launches the high-risk auditor (1.7.0).** When the delivery arrives, it runs it as a process of the CLI the
  owner chose for auditing; if it is the main one, yours, with your same account. It respects `external_runs`, the pause
  and `agent_runtime.budget`, also with an attended session. Do not relaunch it: wait for its run.
- **The same protection as a subagent.** The role's run has the write gate (its reservation, another unit's,
  what only the CLI changes) and the Git guard (in a role run, `git add`, `commit`, `push` and whatever mutates are
  denied: the commit belongs to the block) with a single policy for all providers. In Codex it goes in its
  `PreToolUse` (`apply_patch` and `Bash`), which only denies. Its agent, claim and delegation come from the run's
  environment, not from a hook.
- **Trust is the owner's.** Codex only runs Nilo's hooks in a trusted project and with them
  approved in its `/hooks`. Nilo observes it without writing it (`external:list` in `role_runs.hooks`, `nilo doctor` in
  `codex-hooks`); without `trusted`, the role goes to your subagent with `hooks-untrusted` and the remedy, which the
  owner gives once.
- **The sandbox is the CLI's own.** The role's run executes at the root with the sandbox the owner configured in
  their CLI, and its limit is Nilo's hooks (`confinement: "nilo-hooks"`): it can run the suite and start a
  local server. `external.confinement: "restricted"` in `.Nilo/config.json` goes back to the CLI's sandbox with the
  local network (`cli-sandbox`). The delegation and `doctor` (`role-run-confinement`) say which one it has and where it
  comes from.
- **A code unit does not go to `out/`.** `external:run --write --id UNIT` of a `kind: code` unit is refused
  (`EXTERNAL-RUN-NOT-FOR-CODE`): a proposal in `out/` that someone else applies later collides with what changed in the
  meantime and does the work twice. Its code is written by its role in its reservation: `delegation:add`, and the
  executor picks the other CLI or your subagent. The input for a declared capability (`needs_external`, an image) does
  go through a run.

## When: the unit says so

- At planning, the unit declares what it needs: `needs_external { capability, required, purpose }`. The
  capabilities are `image-generation`, `long-context`, `long-reasoning` and `code-review`; `nilo external:list` says
  which each provider has, which are installed (observed, not assumed) and which is yours. `required: true` means
  that without that input the unit cannot be delivered; `false`, that it can continue without it. `purpose` is the task,
  in one self-sufficient sentence: the external agent knows neither Nilo nor your conversation.
- If your provider has the capability, your subagents do it and nothing is requested. If not, `work:add` (or
  `work:update`) picks the first installed provider that has it; the owner's decision already covers its permission.
- `next` proposes the run before delegating the unit's role: `nilo external:run --session-id ID --id UNIT --provider
  PROVIDER`. With `--id` the run is tied to the unit; without `--task`, the task is its `purpose` and the access that of
  the capability (an image leaves files in the run's `out/`). It counts toward its provider's external run admission.
- Once the run is done, `next` delegates the role with `external_input` (what was produced) and the role's brief carries
  the unit's runs. What was produced is an input: bringing it into the project is the unit's work, with its claim, its
  reservation and its audit.
- A standalone assignment, without a unit: `nilo external:run --session-id ID --initiative ID --provider PROVIDER
  (--task TEXT | --task-file FILE) [--write]`.

## Launch without blocking and follow the run

- Each run runs with its own supervisor, decoupled from whoever launched it: if your background tool
  closes or kills `external:run`, the run continues and its ending is left in its record.
- Without `--background`, `external:run` waits for that ending by reading the record and returns the report. So as not
  to block the session, add `--background`: it returns `run_id` and `status_command` instantly. There is no need to
  launch it with the host's background tool.
- `nilo external:status --run RUN` says where a run is: state, heartbeat, elapsed time, limit and what it has
  produced so far; `--wait` waits for its ending without being the run. `--id UNIT` or `--initiative ID` list their
  runs.
- **Do not check a run through the process table** (`pgrep`, `ps`, `tasklist`): a pid is reused and a
  `pgrep -f` matches its own command line, and a finished run would look alive for hours. The truth
  is the record.
- `next` reads the runs from the record, whether or not the unit declares `needs_external`: `external_runs` lists the
  live ones and the finished unread ones, a unit with a live run waits instead of being delegated, and a finished run
  whose report did not reach you gives the step of reading it (`nilo external:status --run RUN`) before delegating the
  role. The session context notifies you once of each run that finishes (`external_finished`).
- Reading the report (`external:status --run` on a finished run, or `external:run` without `--background`) leaves it
  delivered: it stops being asked for.

## How it ended: always read the run

- `last_message` is its report. `COMPLETED` says the CLI finished, not that the task succeeded: the message may say
  it could not. A `--write` that ends without leaving anything in `out/` is `EMPTY`.
- If it was cut off, the run says why, from the CLI's structured output: `EXHAUSTED` (ran out of the account's
  quota; with `resets_at` if it said so), `AUTH` (its session on the machine is not signed in or expired),
  `UNAVAILABLE` (it did not start or the service did not respond), `TIMED_OUT` (`--timeout-min`, 30 by default) or
  `INTERRUPTED` (its supervisor died, for example with a machine restart). `FAILED` is any other error. What a run that
  did not end well left comes out `partial`: it is a draft.
- `EXHAUSTED` and `AUTH` leave the provider paused: nobody launches it until its quota comes back (or, with no time,
  for `external.pause_minutes`) or until the owner signs in (`codex login`, `claude auth login`); Nilo
  checks it on its own. `external:run` rejects it with `EXTERNAL-PROVIDER-PAUSED` and `next` says so in
  `external_paused`.
- A run whose supervisor died without being able to record it (it stops beating) is marked `INTERRUPTED` by the first
  reader, which closes its agent if whoever was driving it no longer exists: `interrupted.agent` says `closed`, `gone`
  (it had already finished) or `supervised` (still alive and not touched). If it is not on record who it was, its pid
  comes out as `orphan_pid` and it is not killed blindly: look at it in `nilo processes:list`.

## What `next` does with a cut-off

Follow `external_needs` and its step; do not relaunch by hand or in a loop:

1. With the provider's session saved and the provider available, resume: `nilo external:run --session-id ID
   --resume RUN` continues that session and writes to the same `out/`. With no session, or after a `FAILED`, it launches
   another run, which names the drafts of the earlier ones.
2. With that provider paused, with a "no" in the initiative or without the CLI, it proposes another that has the
   capability.
3. With nobody and `required`: only that unit waits, with the time the provider comes back; when it arrives, it proposes
   resuming. If it is the only thing left, you decide with `work:update` (remove the need or leave it
   `required: false`).
4. With nobody and not `required`: the role continues without the input and Nilo leaves the decision on the unit, for
   the audit.
5. With `external.max_attempts` attempts (3 by default, resumes included) it is treated as with nobody.

## Sandbox

Codex confines with its sandbox, and Nilo checks that it starts on the machine (`confinement` and `confinement_check`
from `external:list`). If it does not start, Nilo looks into why on the machine and not in the error text:
`confinement_check.cause` is `apparmor-userns-restricted` (Ubuntu 23.10 onward, without a profile for bubblewrap),
`userns-disabled` (user namespaces closed to everyone) or `null` (unknown). With a known cause,
`confinement_check.remedy` carries the fix: the AppArmor profile, which Nilo leaves written in
`.Nilo/runtime/external/host/`, the steps, how to undo it and the risk of each way out. Nilo runs none of that.

The ways out, in this order:

1. Have whoever administers the machine apply the fix. Pass them the `remedy` steps as they are. Afterward,
   `nilo external:list` observes it again and Codex runs isolated, with no new questions.
2. Another provider with the capability, or your subagents.
3. Work without a sandbox. `external:run` does not launch it without authorization
   (`EXTERNAL-CONFINEMENT-UNAVAILABLE`): Nilo asks the owner whether they authorize it to work without one in that
   initiative (this one is per initiative). The question recommends the fix when there is one. Once granted, the run
   runs without a sandbox and declares it (`confinement: "none"`). Once denied, Codex is not used without a sandbox and
   waits for the fix. It is never inferred from the user's configuration.

Claude and Gemini only receive the instruction: with `--write`, check that they changed nothing outside `out/`.
