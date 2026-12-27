# Guide: passing the unit from one role to another

A unit's claim is unique: the next role cannot claim while the previous one keeps it.

- `next` gives the exact command with the values it already knows. If it asks for `nilo release`, release the claim of
  the role that finished.
- A delegated role's claim is taken by the subagent with its `agent_id`: its `launch_prompt` brings the command. The
  orchestrator does not claim on its behalf, because the `claim_id` is the credential of whoever works, each round
  requires the claim owner to be the one who records, and a second claim of the same role collides. Without a
  delegation, `next` asks for `delegation:add`; with one, it names the subagent (`actor`) and, if it is not running, it
  is relaunched with its `launch_prompt`. The orchestrator claims only as orchestrator.
- `Conflict with an active claim` means another role holds it: whoever holds it releases it. Do not force it or edit
  `.Nilo/runtime/claims`.
- The claim lives while its holder is still alive in the subagent registry or in a run with a heartbeat, even past the
  4 h TTL. A `stale` subagent does not keep it. When the holder finishes (SubagentStop, role run, unattended session,
  or block run), what it did not deliver is released and the unit returns to its previous state.
  If it wrote its delivery file and did not record it, before leaving Nilo reminds it once with the exact command:
  complete it if needed and deliver it.
  Stopping to wait for a long test or a message also releases it. If the same agent continues and nobody took the unit,
  Nilo returns the claim, with the same `claim_id` and the routes it had added, on its next write or `nilo` command: do
  not claim again. If it cannot, the error says who holds the unit or the exact `nilo claim` command.
  Without a live holder, the expiry is announced in `next` and the claim is recovered. The delegation keeps
  `DISPATCHED` for the following rounds: `agent_ended_at` indicates it was left stopped and can be relaunched.
- A unit's reservation (its write-set and what it wrote outside it) stays alive while it has a write claim or an
  unclosed delivery. `RESERVATION-CONFLICT` means another unit holds it: yours waits.
- `code:run:develop` releases the developer's claim when it records the delivery; the auditor releases theirs when they
  have their verdict: with PASS, Nilo releases it automatically.
- The auditor takes a block's high-risk delivered work with `nilo claim --block INITIATIVE/B-000`: one `claim_id` in
  each unit they judge, released in full with `release --block`.
  `code:block:audit` releases it if a unit fails, so the culprit goes back to its developer. While the run of a block
  acceptance or audit is beating, its claim belongs to the run: nothing else releases it, and its closing releases it
  or, if its supervisor dies, whoever detects it (`code:block:status`, `next`).
