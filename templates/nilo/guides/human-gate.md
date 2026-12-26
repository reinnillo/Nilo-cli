# Guide: the initiative's Human-Gate

## Owner identity

- Check `nilo owner:show`. If the project profile is empty or missing, ask once who the owner is and what data they
  want saved. If they give data, put it together with `"identity_prompted": true` in a temporary JSON in
  `.Nilo/runtime/planning/` (Git ignores it); apply `nilo owner:set --scope project --from PATH --apply` and delete the
  JSON. If they do not want to give data, record
  `nilo owner:set --scope project --field identity_prompted --value true --apply` and do not ask again.
  The profile is private: do not include their contact details in reports or delegations.

- The Human-Gate is the only thing the owner is asked, and it belongs to the initiative. You declare it when planning
  it (`nilo human-gate:add --initiative ID --from FILE`) with what only they decide: product and authorizations with
  external effect (release, deployment, active testing). What the flow decides is not asked.
  It takes questions while it has work in progress: plan its first unit before asking, and if it is already closed,
  reopen it with its work.
- Each question, in everyday words, without commands, paths, files, ids, or codes (`human-gate:add` rejects technical
  ones): a concrete `question` ending in "?", a `header` of up to 12 characters, 2 to 4 `options` with their
  consequence, the `recommended` one, and `affects` / `needed_before` (which units it holds and up to which phase). Do
  not hide uncertainty, costs, or irreversible consequences; if an option is safe and reversible, choose it and say so.
- With the owner present (when you finish planning, when a session opens, or if a new question appears), run
  `nilo human-gate:list` and ask each batch as is with your provider's multiple-choice tool. In Claude Code,
  AskUserQuestion, with the batch as its `questions` parameter (up to 4). In Codex, request_user_input with the batch
  as is (up to 3, with `id` and `isOther`): the integration sets `NILO_PROVIDER=codex` and the batch already comes out
  in its shape (or `--provider codex`). Only if the tool is not there, present the questions numbered with their
  options.
- Save the `answers` the tool returns (by question text in Claude Code, by `id` in Codex; and their `annotations`, if
  any) in `.Nilo/runtime/human-gate-answers.json` and record it with
  `nilo human-gate:answer --initiative ID --answers .Nilo/runtime/human-gate-answers.json`. One at a time:
  `--question Q-001 --choice LABEL` or `--other TEXT`.
- Everything you need from the owner outside the gate (authorizing a commit, a push, or a deploy, a piece of data) is
  asked the same way: with that tool and in everyday words, without commands, paths, files, or codes.
- Then carry on on your own.
 An unanswered question holds only the units it affects: `next` works on the rest.
  Do not repeat it every turn or wait for them to answer.
- The permission to use another provider's agent is added by Nilo, without holding units, when planning a unit that
  needs it or the first time you request it in the initiative (guide `external-agents`); ask it like the others. If its
  isolation does not start on the machine, Nilo also adds whether they authorize it to work without it. When Nilo has
  prepared the fix for the machine, the question recommends it: not authorizing means waiting for that fix.
- Only you write questions. If something that only the owner decides comes up mid-work, whoever works the unit
  escalates it through their result (`BLOCKED` with the reason, or `nilo code:run:escalate` in a code cycle). You
  decide with a reason (`nilo decision:record`) or ask it, holding only that unit, and `next` continues with the rest.
