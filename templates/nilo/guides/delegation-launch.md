# Guide: launching a subagent

The session starts with unknown capability. Check which tools the host exposes and what the higher instructions
allow. If you cannot delegate, report `DELEGATION-BLOCKED`; do not simulate a delegation.
If you can, record your declaration and its evidence with `nilo session:capability --session-id ID --state
reported_available --runtime RUNTIME --evidence TEXT`. It is your own report, not a detection of the host.

Launching a unit is one command and one call. `delegation:add` opens its code cycle if missing (`code_run`) and returns
`PREPARED` and `launch`: it does not yet prove that an agent was born. Call that surface's tool with its arguments,
without changing the prompt: Nilo records the start on its own when the agent takes its claim and, in Claude Code, also
through the `delegation_id` it carries; it works the same launched in the foreground, in the background or with a message
to an agent that already exists. If `next` asks to resolve the preparation, record the real id with
`nilo delegation:started --session-id ID --delegation-id ID --runtime-agent-id ID`. If it fails, close the preparation
with `delegation:complete --outcome BLOCKED`. In `collaboration` the first message asks the agent to wait; after
recording the id, send the `followup` call the record returns. The wait depends on the subagent obeying: it is not a
host block. The model is inherited; do not force a model or effort. In Claude Code the declared surface is
`claude-code` and the call uses the role's native type, description and prompt.
- Who runs each role is the owner's decision (`ROLES.md`; by default, developer and explorer are the other CLI), and
  `executor` says it in the step and in the delegation, with its account. With `external-cli`, `delegation:add` launches
  its run and leaves it `DISPATCHED`; call no tool. Follow its status with its `status_command`. If `executor.surface`
  is `subagent`, launch it yourself as usual: `executor.why` says why.
- There is a single admission (`agent_runtime.limits`): at most 4 heavy subagents per provider and 2 external runs per
  account; when full, or with the chosen account exhausted and waiting, `delegation:add` answers `DELEGATION-OPUS-CAP`
  or `DELEGATION-ADMISSION` with the reason and `next` lets you wait; continue with what does not wait for that.
- With your initiative's work already running, `next` returns `parallel`: ready units from other initiatives of your
  session that share no files or acceptance with what is running. Launch them at the same time, each with its
  `command`; if the section is missing, there is nothing compatible or no room for another agent. It is not your step:
  do not lengthen the turn for them.
- `launch_prompt` is the subagent's instruction; do not add your context to it. It starts with
  `You are the <rol> of unit`, which tells it that it is not the orchestrator, and names its prompt, the claim it takes
  itself with its `agent_id`, the identity it records with, its `brief_command` (`nilo brief --role ROLE --id UNIT`)
  and the objective, followed by its precedence: the objective says what to achieve; the process (claim, tests,
  delivery) is its role's, and if they clash the subagent follows its role and reports it in its delivery; the solution
  is its own to decide, within the contract. Do not give instructions for either in the objective: neither the process
  (release or keep the claim, which command to run) nor how to write it. A trap the code does not show goes in the
  unit's `implementation_guidance` (guide `planning`). Do not claim the unit for it. The brief gives it
  what it needs and tells it how to ask for what it omitted. If it writes without claiming, the gate rejects the edit
  with the exact `nilo claim`.
- The session opened by the SessionStart hook delegates any unit. In Claude Code do not copy credentials: the hook
  fills in the `--session-id` of `delegation:add`, and in the subagent its `--agent-id`, `--claim-id` and
  `--delegation-id`.
- High-risk deliveries are judged by an auditor that Nilo launches when they arrive, without waiting for the block
  (the rest Nilo judges on its own with each delivery). You delegate it yourself only if `next` asks for it, with the
  reason why Nilo could not: `nilo delegation:add --session-id ID --block INITIATIVE/B-000 --role auditor ...`. The
  delegation covers the units that can be judged now, its `launch_prompt` claims them (`claim --block`) and brings each
  one's brief, and it completes with its verdict.
- Delegations close on their own: a unit's when it reaches `DONE` or its cycle ends without a fix, the auditor's with
  its verdict and the debugger's with its diagnosis. Do not close them by hand. The orchestrator's units are not
  delegated: you work them.
