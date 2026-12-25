# {{PROJECT_NAME}} — Harness upgrades

## Nilo 1.8.0

**What stops you now, and did not before**

- **A delivery that publishes is not closed without testing what was published.** In a project with `nilo deploy`, closing
  the initiative asks for a `nilo verify:live` in PASS after its last publication. `next` says so beforehand
  (`before_close`); if it cannot be tested, `nilo verify:skip` asks the owner.
- **No commit, no cycle.** A code cycle does not open in a repository without a first commit or without `user.name` and
  `user.email`. `next`, `init` and `doctor` give the command that fixes it.
- **What cannot be undone asks first:** publishing a package, migrating a real database, deleting outside the project.
  Claude Code asks on the spot; in Codex and in the chat it goes to the Human-Gate with the exact command, and the yes
  is good once. Reading production keys is always denied, and so is any role changing the settings, permissions, or
  hooks that watch it.
- **From the chat, the `.env` files are covered.** The owner allows them per project with `nilo chat:project --secrets`.
- **A test command has a limit** of 60 minutes (`execution.command_timeout_minutes`, cause `command-timeout`), and what it
  left running is closed. Below `agent_runtime.limits.min_free_memory_mb` no other agent is delegated
  (`DELEGATION-MEMORY`) and another suite waits its turn.
- **With nobody watching, only a separate auditor judges high risk.** If it does not fit, the delivery waits
  (`auditor-unavailable`); do not judge it in your session.

**How you work**

- **At the end of a turn you go on only with your own initiatives.** You take one on by claiming, delegating, or planning
  in it. The others are named once.
- **Exploring is offered, not required** (`exploration_offer`, `nilo explore:offer`). `exploration.required`,
  `exploration.proposed` and `exploration.mandatory` are gone.
- **What two units pass to each other is written once,** with `nilo work:interface`, and comes in the brief of both. If it
  changes, the delivery made against the old one goes back to development without spending a round
  (`interface-changed`). With `check`, a test joins both real sides.
- **Every wait has a cause as data:** `cause` and `waits` in `next`, never deduced from the sentence. The `timing` guide
  says how to read them, and `nilo diagnose` where the time of a unit went.
- **Your unit has its own folder** for screenshots and files: `own_files` in the brief. `.Nilo/runtime/` does not accept
  others. `nilo runtime:clean` shows what is no longer needed and, with `--apply`, deletes it.
- **`since_previous` in a brief** names what changed since the previous one of the same role on the same unit.
- **Listing claims no longer releases the expired ones.** Whoever claims does it, and `released_claims` says which.
- `nilo processes:list` shows the tests and agents left open on the computer; `processes:clean` closes them.
- If the project runs in a container, `nilo quality:container` checks when closing each block that what is delivered
  starts. On Linux, `nilo docker:on` gives the project its own Docker.

**Language**

- What you read from Nilo is in English; what the owner reads, in the language of their computer (`nilo language`). Answer
  each person in theirs, and write in it what they will read, such as a Human-Gate question.
- States, error codes, categories, and the names of contract folders have not changed.

## Nilo 1.7.0

- **Each delivery is judged as it arrives.** `nilo code:block:accept` and `nilo code:block:audit` judge the deliveries
  that can already be judged, not the whole block, so a block can have closed and open units at the same time. The
  auditor takes only the high-risk ones. With the last one the joint check runs (the acceptance of those already closed
  and the project's validations), and only its PASS leaves the block pending deployment.
- In `nilo code:block:show`, `closer` is now on each unit and `run` is `runs`; `judgeable` says what can already be
  judged and who judges it.
- A unit that writes the same files as an already delivered sibling waits for that one to be closed.
- **Nilo launches the auditor for high-risk work.** As soon as the delivery arrives, without waiting for the session and
  as a process of its CLI, with the usual cap, pause, and budget. If it cannot, `next` proposes it as before and says
  why.
- **`next` offers what can run at the same time.** `parallel` brings the ready units from your session's other
  initiatives that do not overlap with what is in progress. The caps do not change.
- **A small request is one command.** `nilo work:quick` creates the unit for a change of up to 3 files with no high risk
  and returns the call that launches it; what is not small is rejected and is planned with `work:add`.
- **Launching a unit is one command.** `nilo delegation:add` opens its code cycle if missing: `next` and `launch.units`
  no longer ask for `code:run:start` first (`prepare` disappears from the batch). In Claude Code the start is recorded
  automatically, and the auditor's verdict, the debugger's diagnosis, or the end of the cycle closes its delegation.
  `code:run:start`, `delegation:started`, and `delegation:complete` still work by hand; in Codex, `delegation:started`
  is still required.

## Nilo 1.3.0

- `nilo code:block:accept` and `nilo code:block:audit` run detached: they check right away what blocks them, return a
  `run_id`, and keep going even if the host cuts off the command or the turn ends. Read the verdict with
  `nilo code:block:status --run RUN [--wait]` (or with `--wait` on the command itself), and `next` asks for it while
  the run has a heartbeat. The block's claim belongs to the run until it closes; a run whose supervisor died reads
  `INTERRUPTED` and releases the block.

# The earlier numbering

What follows is history and goes from newest to oldest. Nilo reached 22.8.0, in the earlier numbering, and then started
over at 1.0.22: everything in this part predates it, even where its number is higher.

## 22.5.0, from the earlier numbering

- Project model profile: `upgrade` writes `agent_runtime.profile: equilibrado` if missing, which is the previous matrix
  with the auditor at medium effort (in Codex, `gpt-6.2-sol` high for the whole session). `nilo profile:show` shows it
  and `nilo profile:set --profile economico|equilibrado|maxima-calidad` changes it.
- `max_parallel_opus` moves to `agent_runtime.limits.claude.heavy` and is no longer read; external runs have their own
  limit (`limits.<proveedor>.external_runs`, 2).
- With two CLIs, developer and explorer are run by the one that is not the main one when possible (today Claude, with
  Codex as main). Using another provider is no longer asked per initiative: the owner's decision covers it; a "no" you
  already gave in an initiative is respected in it.

## 22.0.0, from the earlier numbering

- **From `--host` to one Nilo per machine.** `nilo explore:probe --host` was removed (`PROBE-HOST-RETIRED`) and sessions
  carry deny rules for `ssh`, `scp`, and `rsync`: no Nilo works on another machine. For a server that used to be probed
  over ssh:
  1. Install Nilo on that server (`nilo init` in each of its projects) with its own AI account.
  2. Create the hub once (`nilo hub:init --remote URL`) and join each machine (`nilo hub:join --remote URL --project
     PATH`), each with its own deploy key.
  3. Its profile publishes its local inventory; what you need from it is a shared initiative
     (`nilo initiative:share`), which that machine works on with its account and delivers with its contract.
- `upgrade --apply` gives the project its stable identity (`.Nilo/identity.json`), registers the machine
  (`NILO_HOME/identity.json`), lists the probes that were taken over ssh and the findings that cite them (they are kept
  as evidence; `explore:verify` no longer repeats them), and proposes joining the hub.
- A unit can wait for another machine's part with `depends_on` `part:<compartida>/<proyecto>`: it is not picked until
  that part is delivered to the hub, and `next` says where it stands (`shared_parts`).
- Guide `hub`.

## 20.1.0, from the earlier numbering

- The CLI's input files (`--from`, `--response`, `--diagnosis`, `--check-results`…) are absolute or relative to the
  current directory, and must fall inside the installation. The path of the `code_unit` that a `--from` names and the
  scope paths remain relative to the root.
- A unit with no `risk` takes the minimum its scope requires. `work:add` and `work:update` return `scope_notes` with
  what each `forbidden` cuts out of a `write`, and reject one that cancels it entirely.
- A `work:update` that only widens a code unit's scope does not close its run: a delivery failed because of the scope
  is judged again with its block, without a new round.
- The block is judged in a separate tree (HEAD, its units' work, and the installed environment linked): what other
  units have half done no longer fails its acceptance or its suite. With no repository, or if it cannot be set up, it
  stops with `BLOCK-TREE-UNAVAILABLE`.
- A `preexisting` suite failure is cited from another block (`code:block:diagnose --cite`) while its follow-up stays
  open, without another debugger.
- UI/UX with `low` risk launches on Sonnet 5.5 medium. The cap is `agent_runtime.limits.claude.heavy`.
- `metrics:subagents` and the statusline count each subagent once even if it stops and resumes.

## 20.0.0, from the earlier numbering

- The planner is removed. The orchestrator's session plans with its `--session-id` (which the hook fills in): any unit
  and tree (`work:add`, `work:update`, `work:remove`, `work:plan:write`), Human-Gate questions (`human-gate:add`), and
  decisions (`decision:record --id UNIT --session-id ID --decision TEXT`) on escalations, runs with no fix, `BLOCKED`
  units, a block's follow-ups, trees to restructure, and units that write outside the installation. `next` gives it
  those steps with the `planning` guide (`nilo guide planning`). There is no longer a limit of a single loose unit in
  its block.
- `--agent-id`, `--claim-id`, `--delegation-id`, and `--planning-context` on a planning command are rejected with
  `PLANNING-AUTHORITY-PLANNER-RETIRED`; `claim:planning` and `--planning-context` answer with their replacement. The
  `planner` role (and `architect`, `skill-curator`, and `plan-maintainer`) is rejected with `ROLE-RETIRED`, which names
  the orchestrator. A unit assigned to the orchestrator (of `planeacion`, `diseno`, `exploracion`, or `entrega`) is
  worked by the session: it is not delegated.
- Exploration belongs to the `explorer`, read-only and on Sonnet: `nilo explore` opens one unit of its own per group of
  dimensions (`infraestructura`, `datos-seguridad`, `codigo`). The session does `explore:classify` and `explore:apply`.
- The auditor only judges blocks with a `high`, `critical`, or `l5` risk unit. The session closes the rest with
  `nilo code:block:accept --block REF --session-id ID`: Nilo runs each unit's acceptance and the validations, and the
  PASS commits and deploys the same as an audit; a FAIL returns only the culprit to its developer.
- Each role has a fixed model: developer and explorer on Sonnet 5.5 medium; orchestrator, auditor, debugger, and UI/UX
  on Opus 5.5 high; hack on Opus 5.5 max. The unit no longer lowers the tier, and `delegation:add` passes neither
  `model` nor `effort` to Claude: the native profile sets them.
- `upgrade` moves the planner's units to the orchestrator (to the explorer if they are in an exploration phase),
  removes the planner's prompt and native profile, archives its live claims and its `DISPATCHED` delegations in
  `.Nilo/runtime/legacy-20/`, and regenerates the native profiles with the new matrix. The session picks up with `next`
  what the planner left half done.

## 19.0.0, from the earlier numbering

- An initiative solves a single problem and is published on its own: a new one declares `purpose` and `release`
  (`--initiative-purpose`, `--initiative-release`, or `initiative_purpose` and `initiative_release` in `--from`), and a
  unit does not depend on an unfinished unit of another initiative (`WORK-DEPENDENCY-CROSS-INITIATIVE`). The guide is
  `nilo guide initiatives`.
- `upgrade` marks live initiatives that have not declared them `restructure_required`: their units are still worked on,
  and planning more requires rewriting their tree with `work:plan:write`. Cross-dependencies that already existed are
  flagged in `validate`.

## 18.1.0, from the earlier numbering

- `nilo view` opens a local, live page with the project's status for the owner; `next` brings its URL if one is open,
  and the guide is `nilo guide view`. Nothing changes in the flow: it is read-only.

## 17.0.0, from the earlier numbering

- A single source of instructions: `AGENTS.md` carries the adapter and `CLAUDE.md` only imports it (`@AGENTS.md`).
- A single memory: the provider's automatic one, in `.Nilo/memory/` (the integration sets `autoMemoryDirectory`), with
  its `MEMORY.md` index. Write it with `nilo memory:add`, citing the sources with their hash; a block's PASS marks as
  stale whatever changed, and `next` proposes bringing it up to date. What the Knowledge Registry section says about
  forbidding provider memories describes earlier versions.
- The project index is removed (`index`, `find`, `outline`, `related`, `where`), along with its hook and `nilo mcp`.
  `upgrade` removes the hook and the derived index, and the integration removes the `nilo` server from `.mcp.json`.
- `OWNER.md` is identity and Git accounts; work preferences go in memory (`--type feedback`).

## 16.0.0, from the earlier numbering

- A single mode: one installation per working root covers the repos under it. A unit writes in any of them, and the
  PASS makes one commit per unit and per repo with each one's Git account. Nothing is written outside the installation,
  or inside another nested installation. What the Knowledge Registry section says about the `standalone` and
  `ecosystem` modes describes earlier versions.
- Requests between services (`request:*`), `ecosystem:services`, `knowledge:init`, and `knowledge` in the config are
  removed. `upgrade` archives the mailbox and the locator in `.Nilo/runtime/legacy-16/` and reports the open requests;
  at the root of an earlier ecosystem, installed with `nilo init`, it archives each service's installation.

## 13.0.0, from the earlier numbering

- What the flow did not call is removed: the Quality Plan (the block's audit runs the registered validations),
  connectors, the skill registry and the `skill-curator` role, signal and log storage, imported usage, the knowledge
  catalog with its facts and compiled context, `dashboard`, the Docker runner, and `setup`. The sections below describe
  earlier versions.
- Tests run on the host. `init` says what the environment is missing and does not install tools.
- `upgrade` archives byte for byte the state of what was removed and the previous `config.json` in
  `.Nilo/runtime/legacy-13/`, and leaves the config in its new form. A project on a version older than 11.0.0, in the
  earlier numbering, first upgrades with one from the earlier numbering (12.x).

## 9.0.0, from the earlier numbering

- No certification, receipts, proposals, execution approvals, or exemptions: the PASS of the block's auditor takes its
  units to `DONE` with one commit per unit. What the sections below say about receipts, close receipts, and
  certification describes earlier versions; `upgrade` archived those records in `.Nilo/runtime/legacy-9/`.
- Tests run on the host by default; `nilo isolation docker --apply` turns on the isolated runner.
- The write-set is a reservation: you can write outside it if nobody has that reserved, and another unit's reservation
  is denied. `next` gives the batch that can be launched in parallel and everything that is in progress.
- Initiative → Phase → Block → Unit tree, with phases that open in order; a block can have a single unit.
- A single planner, owner of the Human-Gate; the architect was removed. The debugger is requested when needed.
- `.Nilo/sessions/` stores the agent sessions.

## Knowledge Registry 1.5, from the earlier numbering

- Exclusive modes: `standalone` for one repository and `ecosystem` for a root with multiple projects.
- In `ecosystem`, the root keeps a locator and the authority can live in `_governance`; descendant projects discover
  the context automatically, with no additional mode.
- Shared knowledge and local knowledge use separate catalogs. The effective context is compiled with a hash into
  `.Nilo/context.lock.json`.
- Private memories of Claude or other providers are forbidden. Their adapters are regenerated from the Harness and are
  not canonical sources.
- Import preserves every byte and SHA-256. Purge requires a matching manifest, revalidation, and `--apply`.
- New learning uses proposal and approval; there is no automatic writing to the active catalog.

Safe adoption is: initialize the authority, import legacy sources, run `knowledge:doctor`, compile context, sync
adapters, and only then purge each exact external path.

`agents:sync --dynamic` generates the main file of a globally installed AI. It resolves the project in each session and
prevents the global context from being accidentally pinned to a subproject.

## Adaptive quality control 1.4, from the earlier numbering

- Detects pnpm/Turbo/Nx workspaces and propagates impact through transitive dependencies.
- Invalidates evidence with hashes of relevant files, manifests, lockfiles, toolchain, allowed environment, fixture,
  platform, and Node; Auditor keeps independent evidence.
- The scheduler limits concurrency, CPU, and memory, respects locks/priority, and isolates failures per branch.
- Results use PASS, FAIL, FLAKY-SUSPECTED, INFRA-FAIL, BLOCKED, and CACHED; only infrastructure failures or explicit
  suspicion of flakiness allow a configured retry.
- `quality:doctor` reviews the graph, scopes, and capacity before running; `metrics` publishes percentiles and SLO.
- The budget uses historical p50/p90/p95 and declares cold-start when there is not yet enough sample.

The migration is compatible with the configs of that time. To enable explicit limits, add `quality.scheduler` and
`quality.evidence`; the runtime keeps detailed artifacts for the declared days without deleting receipts.

## L5 hack

`hack` (formerly `security-adversary`) is an authorized adversarial role with L5 impact. L5 reports risk, scope,
validation, and rollback; it does not grant permissions automatically or block by itself.

- Default mode: reading local code, fixtures, or controlled local environments.
- Active tests: the owner authorizes them in the initiative's Human-Gate; there is no 24 h receipt.
- Forbidden on its own initiative: production, third parties, DNS, payments, secrets, real data, and external
  infrastructure.
- It does not implement fixes, does not make commits, and does not alter the product.
- Related findings create or link an L5 unit through a bidirectional `RELATED-FOLLOW-UP`.
- Developer fixes; auditor certifies; the role only repeats `safe_test` after the auditor's PASS.

Product upgrades and Harness upgrades keep units and ownership separate.

## Quality Plan V2 and telemetry 1.3, from the earlier numbering

- The previous history remains readable; new events add runtime times, cycle, and operation type.
- `quality.commands` is still supported. `quality.validations` allows IDs, categories, scopes, dependencies, mutable
  resources, fixtures, and shared services without inventing commands.
- New plans separate `required`, `recommended`, and `prohibited_unless_justified`.
- Auditor can only add a validation with a structured justification related to the candidate.
- The budget is a signal based on historical data when there is enough sample; it is never a hard timeout.
- Evidence is deduplicated by logical candidate/surface, command, scope, configuration, environment, and fixture.
- `sessions/` contains only close receipts; auxiliary artifacts live in `runtime/evidence/`.

The migration does not rewrite existing histories, config, or documentation. Projects of that time can use Quality Plan
V2 with their `quality.commands` lists; adopt `quality.validations` when you need an explicit DAG.
