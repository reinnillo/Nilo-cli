# Guide: testing the deployed system like a user

## The test account

Nilo enters the real system only with an account the owner created for testing, and without anyone seeing its session.

1. The system must have a test account, with the minimum needed: what that account cannot do is the real limit.
   Creating it is the owner's decision.
2. Find or write the command that gets its session: it signs in as that account and writes the session to its output,
   and nothing else (a token, a cookie or the JSON the test tool uses). The account is written inside the command, not
   passed to it; no key is written in it.
3. `nilo persona:config --label "Test account holder" --scope "view and send test invoices" --command "…"`. Show the
   owner the account and the command, and ask them for permission (`nilo human-gate:list --initiative @proyecto`). It
   lasts until something changes.
4. `nilo persona:check` says whether the command gives a session.

Do not run that command yourself: its output is the session and it would stay in the conversation. Nilo runs it, keeps
it while it lasts in a file it deletes when done and masks it in everything it shows or records. If it fails, fix it with
the reason `persona:check` gives; do not try it by hand.

## The live check

It is a project test, with the tool it already uses (Playwright, Cypress, a script): it enters what is deployed and does
what a user would do in what matters most. It lives in the repository and is written and reviewed like any other unit.

- It receives `NILO_LIVE_URL` (the address), `NILO_PERSONA_SESSION` (the path of the file with the session; do not print
  it) and `NILO_LIVE_EVIDENCE` (a folder to leave screenshots and its report in). It exits with 0 only if everything
  worked.
- It must say each step as it does it: when it fails, that is what gets read. It must check what the user sees at the
  end, not just that pages open.
- Screenshots and videos, yes. Compressed things (Playwright's `trace.zip`) are deleted: they carry the session inside
  and cannot be masked.
- `nilo verify:config --command "npx playwright test --config vivo.config.ts" --url https://…` and the owner's
  permission, once. There is a time limit, the same as for any Nilo command; exceeded, it is a failure.

After each `nilo deploy`, `next` gives you `nilo verify:live`. A `FAIL` shows as `LIVE-FAILED`: look at `salida.txt` and
the screenshots in `evidence`, find the cause and fix it as a unit; when it is deployed, `next` asks for the live check
again. Do not repeat it without having changed anything, and do not soften it so it passes.

## What the test creates

A live check that writes leaves real data. It should record it as it creates it, not at the end, in the file named by
`NILO_LIVE_CREATED` (JSON, with whatever is needed to remove it). `nilo verify:config --cleanup "…"` declares the command
that removes it: it receives that file and the same session, runs even if the test failed, and can be repeated without
breaking anything. It exits with 0 only if nothing is left.

What could not be removed shows as `LIVE-LEFTOVERS`: fix the cleanup and repeat it with `nilo verify:clean`. Do not
delete it by hand or with another account: the limit is that the test account can only touch its own things.
