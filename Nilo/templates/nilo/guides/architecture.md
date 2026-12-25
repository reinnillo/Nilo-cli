# Guide: the architecture the owner chooses

Each app in the project (each directory with its manifest) can have an architecture chosen by the owner, and so can the
whole ecosystem. What they choose is kept in a contract (`.Nilo/architecture/`) that overrides any unit, prompt, or
agent decision.

## What the contract is

One per app and one for the ecosystem (`architecture-contract.schema.json`): the chosen `architecture`, its `units`
(the parts: features, layers, packages), the `rules` (what may import what), the `placement` (where each kind of code
goes), the `public_api` of each part, the `check` (the command of the tool that enforces the rules in that app), and
the `baseline` (what already existed and did not comply when it was adopted).

The alternatives offered to the owner come from Nilo's catalog: the available architectures and the tool each one
requires to check its rules.

## How it is asked

1. `next` brings `architecture_question` while there are apps without a contract and the owner is in the session.
2. The session runs `nilo architecture:propose --session-id ID`. Nilo detects, without a model, how each app is
   organized today and writes its question to the project's Human-Gate. The recommended one goes first and "Lock in the
   current one" is always there. Each option says what changes, which tool will enforce it, and what gets recorded as
   existing. What open units write counts as folders the app is going to have, so an app with no code yet also gets a
   recommendation; what is planned outside every app is listed separately (`planned_without_app`).
3. The session asks it in the Human-Gate batch (`nilo human-gate:list`). The question holds nothing: without a
   contract the app works as it does today, but a new file that does not fall where the proposed option would put it
   yields `ARCHITECTURE-PLACEMENT-ADVISORY` in `work:add`, `work:update`, and the block verdict. It warns without
   failing; with "Lock in the current one" it does not warn.
4. With the answer, the session runs `nilo architecture:apply --session-id ID`. Without an answer from the owner, or in
   an unattended session, it refuses (`ARCHITECTURE-OWNER-REQUIRED`). An answer with their own text is not applied:
   `next` brings `architecture_question` for that app again, and the new question takes in what they said.

`nilo architecture:show [--app DIR]` says which contract each app has.

## What the project already declared

Detection looks at more than folders and imports. It also reads what the project already put in writing about its
architecture, in the app and in the root. The result is in `detections[].declared` of `architecture:propose`, and each
item carries its `path:line`:

- `documents`: `ARCHITECTURE.md`, `docs/architecture*`, the ADRs (`docs/adr/`, `doc/adr/`, `adr/`), and the structure
  sections of the README and `CONTRIBUTING.md`.
  - It records each catalog architecture they name, by its title or known names (FSD, ports and adapters…), and the
    code locations they describe.
  - A structure document that names none is the project's own organization (`own`).
- `enforcement`: the configurations that already enforce boundaries: Steiger, dependency-cruiser, ESLint with
  `import/no-restricted-paths` or `boundaries/` rules, Nx, and Turborepo.

It is evidence the owner sees, not a decision:

- **The proposal:** what the project documents goes first, and the option says which document describes it and on
  which line. If the document describes an organization of its own, "Lock in the current one" goes first. "Lock in the
  current one" is always among the options.
- **Adoption does not install a second check.** If the app already has the configuration of the architecture's tool,
  or one that already checks boundaries and works for any (ESLint with its rules, dependency-cruiser), the contract's
  `check` uses it:
  - `check.config` points to it;
  - the command is the project script that already runs it, or the tool's command with that configuration;
  - the record of what exists is its own, if it has one.

  The adoption unit extends it in place, and it is protected as if Nilo had installed it.

## How it is adopted

`architecture:apply` writes the contract and, if the architecture has a tool, opens its adoption unit in the
`arquitectura-<app>` initiative: a reorganization (`code_unit.intent: "refactor"`) that installs the `check` tool with
the contract's rules and records what exists and does not comply as `baseline`. The contract applies from before that
unit is born. What exists does not block: it is debt that only shrinks, in other refactor units. What is new complies
from day one. Without a tool (or the ecosystem without one) there is nothing to adopt: only placement applies.

## What it rejects at planning

`work:add` and `work:update` check this with paths, regardless of language:

- `WORK-ARCHITECTURE-PLACEMENT`: a new file of the unit does not fall anywhere in its app's `placement`. Move it to
  the place for its kind of code; if the task truly does not fit, ask the owner for a change.
- `WORK-ARCHITECTURE-PROTECTED`: the unit writes what the contract protects (its tool's configuration, its record).
  Only the unit for its adoption or migration changes it.

The agent's brief carries the contract of every app the unit writes: parts, rules, places, and what is protected.

## What it rejects at delivery

- The `check` of each app a block touches runs in that block's acceptance, once and in its isolated tree. A new
  violation fails (`ARCHITECTURE-CHECK-FAILED`) whatever the block's risk.
- The write gate denies what is protected to any unit other than that of its approved change, and
  `.Nilo/architecture/` to all.

## Documentation that contradicts the contract

With a contract in force, `nilo inspect` compares each app's documents against it (not the ADRs: they record a past
decision). A document that names another architecture, or that describes a place for code that `placement` does not
have, opens a `documentacion-que-engana` finding with both pieces of evidence. One is opened per document and it is not
duplicated.

- It is high risk: human documentation belongs to the owner, and its fix waits for their authorization.
- Nilo never edits that document on its own. The contract rules, and a unit corrects the document.
- When the document matches the contract again, the finding is resolved.

## What nobody but the owner does

No agent writes or changes the contract. `decision:record` and `work:update` do not touch it, and the write gate denies
`.Nilo/architecture/`. A task that contradicts the contract is escalated; it is not solved by breaking it.

Changing it is another answer of theirs: `nilo architecture:propose --change --app DIR --session-id ID` asks them with
the alternatives and "Keep the chosen one". If they choose another, `architecture:apply` opens its own migration
initiative, separate from the features; the previous contract stays in its history and new work follows the new
contract right away.

## File size

Apart from the contract, `nilo structure:check` is a ratcheted size limit, without a model: it fails if a file above
`quality.structure.max_file_lines` (400 by default) grows or is born above it. `architecture:propose` adds the "Size"
question to the same batch; with "No growth", `architecture:apply` records it as a `lint` validation of the project.
With `adoption.enforce_existing_debt: true`, files that were already above it also block.
