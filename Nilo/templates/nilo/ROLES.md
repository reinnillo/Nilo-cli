# Nilo — role matrix

The structured authority is `.Nilo/roles/catalog.json`. No silent fallback is allowed.

Every ID in the catalog must exist at the same time in:

- `.Nilo/prompts/<role>.md` as the canonical, provider-independent contract;
- `.Nilo/ownership.json` as the access limit and prohibitions.

The contracts are provider-independent: native profiles use the canonical prompt.

`roles:doctor` requires the sets to match exactly and checks that each profile references its prompt. A
session with an incomplete matrix stays `READ_ONLY`. `orchestrator` is the main session, from start to finish; the rest can be delegated.

Roles: orchestrator, explorer, ui-ux, developer, auditor, debugger and hack. There is no planner: the
orchestrator plans in its session, which already has the conversation. The explorer explores read-only. Skills belong to the provider.
The UI/UX agent replaces the product-designer: it owns everything the user sees, designs it and implements it
(`kind: code`), with the same code cycle as the developer.
The unit declares `visual: true|false`: visual work belongs to UI/UX; logic and tests with `visual: false`
can be the developer's inside `ui.paths` if its write-set has no visual signals. The project's signals
are extended in `config.ui.visual_signals`. Without declaring `visual`, the reservation by paths stays.
The hack agent replaces the security-adversary: the same L5 contract, and the owner authorizes its active test
in the Human-Gate, without a receipt.

The explorer answers "what is there and in what state"; the hack, "what could an attacker do".
If something needs adversarial intent, the explorer records `class: mejora` and asks in `action` for the hack to evaluate it;
it uses `category: seguridad` only if it belongs to the `seguridad` dimension. The classification takes the proposal
to the owner and, once approved, the orchestrator creates the hack's unit. The hack cites findings and probes
without repeating the inventory; pending descriptive work goes back to the explorer. The active test keeps its Human-Gate.

## Models

The model comes from the project's profile, its settings and the step down by risk; the orchestrator does not choose it.

{{ROLE_MODELS}}

Codex subagents inherit the session's model; the profile recommends it. Nilo's runs set it.
A native profile of the owner's may prevail: `nilo roles:doctor` reports its divergences.
SubagentStop stores the model observed and the one the delegation expected; if they differ, `next` and `roles:doctor`
show `model_warnings`. Claude's aliases are compared by family, without pinning a version.
Without an observed or expected model, no divergence is claimed.
{{LAUNCH_MEMORY}}
This view is regenerated when installing, with `nilo profile:set` and with `nilo upgrade`.

A code unit is judged by an auditor only if its risk is `high`, `critical` or `l5`; otherwise, by its acceptance, which Nilo
runs on delivery.

`debugger` only diagnoses blocked units, does not implement fixes and allows at most one escalation.
