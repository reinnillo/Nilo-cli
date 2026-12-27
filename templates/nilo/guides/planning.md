# Guide: planning

You plan, with your session (`--session-id`, which the hook fills in): there is no planner. Read this when turning a
request into units, when rewriting a tree, and when deciding an escalation.

## A small request

If it changes at most 3 files you can name, is not high risk, and a command tells whether it came out right, do not
write a tree: `nilo work:quick --goal TEXT --file FILE [--file …] --test COMMAND [--accept TEXT]`. It creates the unit
with its derived initiative and contract, delegates it, and returns the call you launch it with (`delegation.launch`).
It goes through the same acceptance as the rest. First read the code it touches: include its test in `--file`, if it
changes. With `QUICK-NOT-SMALL` nothing was written: follow this guide. Do not split a large request into several small
ones to avoid it.

## Before writing

- If `next` brings `SCM-FIRST-COMMIT-MISSING` or `SCM-IDENTITY-MISSING`, resolve it before planning: without a first
  commit and an author no cycle opens. Review `.gitignore` before the commit; ask for the name and email.
- Read what the change touches: the initiative and its tree (`nilo work:review`), the units with their dependencies,
  the code, and the project's memory. Do not fix a write-set without having read that code.
- New stack, architecture, or dependencies belong to the owner: ask about them in the Human-Gate with real
  alternatives and their cost, your recommended one first (guide `human-gate`). A single option is a decision in
  disguise. You do not ask about an app's architecture: `nilo architecture:propose` asks it and it stays as a contract
  (guide `architecture`).
- An external service: record its `external-service-contract` from its code and cite it in `external_contract_refs[]`.
- An initiative solves a single problem and is published on its own. Before writing the tree, check which parts go
  separately using the four criteria and show the owner the list of parts in their order (guide `initiatives`).
- If the unit needs something your provider does not do (an image, reading many documents), declare it in it:
  `needs_external { capability, required, purpose }`. Nilo puts the permission for the provider that has it in the
  Human-Gate, in the same batch, and `next` proposes the run before delegating it (guide `external-agents`).
- If `work:add`, `work:update`, or `work:plan:write` return `related_notes`, read each note (`nilo note:show N-NNN`):
  if the unit resolves it, cite it in its `notes` (`["N-001"]`) and it closes on its own when the unit reaches `DONE`.
  When a block closes, `notes_to_check` are notes it may have resolved: check them against the code and close them with
  `nilo note:close N-NNN --resolved --evidence TEXT`, or leave them open.

## The tree

A new request opens a stream: in the first initiative declare `placement.stream` as
`{ "id": "slug", "title": "Request name" }`; the others declare the same id. Check `nilo stream:list` before planning.
Do not group old initiatives without the owner's confirmation (guide `initiatives`).

Every unit lives in **Initiative → Phase → Block → Unit**; Nilo numbers (`P-000/B-009/U-000`), you do not pick
numbers. Add each unit with `nilo work:add --from UNIT.json`; rewriting the tree is `nilo work:plan:write`; relocating,
`nilo work:update` with `placement`. `--dry-run` validates without writing. Nothing is edited by hand: draft the files
in `.Nilo/runtime/planning/`.

`UNIT.json`: `goal`, `kind`, `deliverable`, `assigned_role`, `placement { initiative, phase, block }` and, for code,
`code_unit` and `execution_profile`. Each level is the number of an existing node (`"P-000"`) or a new one: initiative
with `initiative_purpose`, `initiative_release` and, if it stores data, has users, or gets published,
`initiative_signals` (guide `initiatives`); phase `{ title, kind, deliverable, exit_criteria }`; block
`{ title, scope[] }`. A new initiative gets a slug that says what it is (`creacion-componente-boton`). The file lands
inside the installation; the path of a `code_unit` it names is relative to the root. `created_by` stores your session,
which is the authority: `--agent-id`, `--claim-id`, `--delegation-id`, and `--planning-context` no longer plan, and
there is no session level (`UNIT-PLACEMENT-SESSION-RETIRED`).

- `risk`: without it, the unit takes the minimum its scope requires.
- `deliverable: "report"`: a report or an analysis. It raises the reasoning of whoever works it, because its difficulty
  is separating what was checked from what was read. A `code` unit does not allow it: a report is not audited with a
  command.
- With `kind: "code"`, `read_set`, `write_set`, `acceptance`, `tests`, and `assigned_role` come from the `code_unit`;
  if you set them, they must match. `definition_review.scope_notes` says which part of a write a `forbidden` trims.

Each phase waits for the previous one to be `DONE` (`WORK-PHASE-NOT-OPEN`) and admits a single `kind`
(`PHASE-KIND-MISMATCH`): `exploracion` (explorer, orchestrator), `planeacion` (orchestrator), `diseno` (ui-ux,
orchestrator), `desarrollo` (developer, ui-ux; `kind: "code"`), `verificacion` (auditor, hack, debugger), and `entrega`
(orchestrator); outside development, `general` with `report`. You work an orchestrator unit yourself, without
delegating it.

- A **unit is small** if it has an explicit write-set, a bounded `max_files_changed`, a single verifiable delivery, and
  its dependencies named; if not, split it.
- A **block is coherent** if its units share stage, result, and coordination dependency, and write within its `scope`
  (`WORK-TREE-SCOPE`). There is no cap or minimum: a single-unit block is fine. A short chain goes in one block: within
  it, delivery satisfies the dependency. If a unit of the same purpose needs another path, widen the block with `nilo
  work:block:scope --block INITIATIVE/B-000 --add PATH --reason TEXT` instead of opening another; it is not widened
  while its audit is in progress or with closed units. That widens what the block allows, not what a unit holds: add
  the path to the unit too, with `nilo work:update`.
- If two units of the initiative **pass data to each other** (one exposes an endpoint, event, or function and the other
  uses it), write it once with `nilo work:interface --initiative ID --from FILE`, after creating the units: `{ id,
  provides, consumes[], request[], response[] }`, with `{ name, type, required, description }` per field.
  `description` says who computes it. Both receive it in their brief; do not repeat it in `inputs` or `outputs`. Add
  `check`, the command of a test that sends what one side really sends to what the other really accepts, without
  simulating either: whoever uses it then waits for whoever provides it (no `depends_on` needed) and the block runs it
  with both sides.
- Each debt or follow-up has its unit; a finding never widens the active one.

## Code units

A code unit declares `visual: true|false`: if it changes what the user sees (screens, components, styles, texts),
`true` and `assigned_role: "ui-ux"`; if it only changes logic or tests, `false` and `developer`, even if it is in
`config.ui.paths`. Without `visual`, reservation by paths is kept. Declare those paths with `nilo ui:paths --path
PATTERN`. An already created unit changes its classification with `nilo work:update` (`visual`, `assigned_role`).
The norm of the app arrives by itself; if the screen is for one brand, name it in `goal` and its norm arrives too.

`visual: false` requires a write-set with no visual signals: css/scss/sass/less styles, jsx/tsx/vue/svelte components,
html, svg/png/jpg/jpeg/webp/gif/avif/ico images, and texts in locales/i18n. `config.ui.visual_signals` widens those
signals with project patterns (e.g. `["**/render/*.ts", "**/copy/*.json"]`). A write pattern that intersects a signal
is also rejected (`UI-VISUAL-MISMATCH`): name the logic files precisely. The gate applies the same rule, including the
extensions. The auditor still judges whether the classification matches the real change.

`kind: "code"` with the complete `code_unit`, without `id`: `title`, `objective { outcome, non_goals[] }`,
`scope { read_paths[], write_paths[], forbidden_paths[], max_files_changed }`, `contract { inputs[], outputs[],
invariants[], edge_cases[] }`, `implementation_guidance { required[], forbidden[], references[] }`, and
`acceptance { checks[], test_command }`. `test_command` tests only what the unit changes.

Say what to achieve, the limits, and when it is finished; whoever writes the unit decides how to solve it. Leave
`implementation_guidance` empty by default. A rule earns its place in `required` or `forbidden` only if it is something
the code does not show: a trap of this project, a convention nobody would guess, or a decision of the owner. Write each
with its reason (`"Amounts in cents: the bank rejects decimals"`), so it can be applied to a case you did not foresee.
Do not dictate steps, names, or a design you would accept done another way; what must be true at the end goes in
`contract` or `checks`, which do get judged. `references` are files worth reading first.

With `visual: true` and `high`, `critical`, or `l5` risk, also declare
`code_unit.acceptance.visual_evidence`, e.g. `"artifacts/visual"`: the project's command leaves captures, console, and
failed requests there. Acceptance fails if the directory is missing or holds no files. Nilo keeps the evidence and the
auditor receives its paths with `visual` read scope; they judge what these show against the criteria. Nilo does not add
a browser to the project. Without a tool able to produce it, the plan must solve that gap before closing high-risk
visual work; do not lower the risk to avoid it.

`execution_profile`: `deterministic`, `ambiguity` (low|medium|high), `architecture_dependency`, and `justification`.
Nilo deduces files, modules, and command; you declare what requires judgment, with its justification. It is routine,
and done by a light model, if it touches at most 3 files of one module, its acceptance is a command, ambiguity is low,
and it does not depend on architecture; any other signal raises the profile. Fix errors and `warnings` from
`code:unit:validate` before delegating.

Nilo reviews each unit against the rest of its initiative when recording it (`nilo plan:lint` shows it in full):

- `acceptance-broad`: acceptance runs from the root without naming the package of its write-set. Narrow it.
- `acceptance-collision`: another unordered unit is judged with the same command and writes something else; one can
  fail because of what the other changes. Nilo does not launch them at the same time (the second waits
  `acceptance-overlap`).
- `acceptance-template`: the same command in more than 3 units; say what each one checks.
- `missing-dependency`: it reads what another writes without depending on it. Order them with `depends_on`.

At `high`, `critical`, and `l5`, the three that are not `template` reject the record until you fix or justify them in
the `execution_profile`: `acceptance_isolated` (why its acceptance does not read what the others do) or
`independent_of` (`[{ unit, reason }]`). At `low` and `medium` they warn.

A plan with any `high`, `critical`, or `l5` risk unit, or with more than 8 open units
(`agent_runtime.plan_audit.min_units`), is reviewed by an auditor before anything is launched: `next` asks for
`delegation:add --plan INITIATIVE --role auditor`. After a FAIL, fix the units with its findings and request another.

### Reorganize instead of piling up

- `code_unit.intent` is `"change"` (default) or `"refactor"`: a reorganization that preserves behavior. Its acceptance
  runs on the base and on the candidate; if it does not pass on the base, it cannot prove that it preserves anything
  (`REFACTOR-BASE-RED`). Do not mix a structure change and a behavior change in one unit.
- `max_files_changed` counts the existing files the unit changes. New ones within its reservation are counted
  separately (`files_created`): splitting a large file does not enlarge the unit. Growing one above
  `quality.structure.max_file_lines` does count: it is the `heavy-file` signal of the profile and the unit stops being
  routine.
- `nilo inspect` opens a file that piles up (touched by many units, or large and growing) as a structure finding. A
  `change` unit that writes it is rejected (`WORK-HOTSPOT-UNADDRESSED`) until it does one of two things: depend
  (`depends_on`) on a `refactor` unit of its initiative whose `write_paths` covers it, or carry `structure_decision`
  with the reason, in at least 12 characters, why it is not reorganized now. You decide it, without the owner's
  sign-off; the decision stays in the unit.

### The chosen architecture

If the app has a contract (`nilo architecture:show`), it overrides the unit (guide `architecture`): every new file
falls in a place of its `placement` (`WORK-ARCHITECTURE-PLACEMENT` otherwise) and nobody outside its adoption or
migration writes what it protects (`WORK-ARCHITECTURE-PROTECTED`). Move the file to the place for its kind of code; if
the task truly does not fit, do not force the contract: the owner decides the change (`architecture:propose --change`).

Risk decides who judges each unit: `high`, `critical`, or `l5`, an auditor; the rest, their acceptance, which Nilo
launches with each delivery (by hand, `nilo code:block:accept`) without waiting for the rest of the block. Do not raise
the risk to get an auditor or lower it to avoid one.

## Deciding

- You decide an escalation (ambiguous requirement, scope, architecture) or a blocked unit with a reason:
  `nilo decision:record --id UNIT --decision TEXT`. If it changes what the unit delivers, amend the contract with
  `nilo work:update`; if only the owner decides it, ask them, holding only what is affected.
- When planning, you record any missing validation (`quality:validation:add`), with the command the project uses. Give
  it the `--scope` of what it checks (the app or package): when a block closes it only runs if the block touches that
  scope or something it depends on; with `--scope .`, in all of them. If the project is published with Docker, also
  `nilo quality:container` (guide `deploy`).
