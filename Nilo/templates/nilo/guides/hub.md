# Guide: the hub and shared initiatives

Nilo is installed once on each machine (a server, a PC), and there it works on all its projects with that machine's AI
account; the hub is the common memory all of them read. Nilo does not work on another machine over ssh: what crosses
machines is a shared initiative that each one does with its own account.

## Creating the hub and joining each machine

1. Create a **private, empty** Git repo (e.g. `nilo-hub` on GitHub).
2. On each machine, its **own deploy key** with write access to that repo (revocable on its own if the machine is
   lost). Never the same key on two machines.
3. On the first one: `nilo hub:init --remote URL --project PATH`. On the others:
   `nilo hub:join --remote URL --project PATH`.
4. `nilo hub:sync --project PATH` adds another project of the machine. Projects woken by its autonomy publish
   themselves.

The clone lives in `NILO_HOME/hub` and the configuration in `NILO_HOME/hub.json`, which the agent does not write.

## What is published and what is not

- `nodes/<machine>/card.json`: what the machine is, its projects, its accounts **by name**, its last wake-up (at the
  time), its local inventory (the probes it ran on itself, redacted), the Human-Gate questions waiting for the owner and
  its report.
- `projects/<project>/card.json`: purpose (the first paragraph of the README), stack, contracts it exposes, initiatives
  with priority and open high-severity findings. Only its home machine writes it.
- `projects/<project>/contracts/<ID>.json`: the contracts it publishes (`nilo hub:contract:publish`).
- `initiatives/<project>.<initiative>/request/<part>.json` and `.../parts/<machine>/status.json`: the assignments and
  the status of each part.

Never: tokens, keys, passwords, connection strings or anything shaped like them. Every write goes through the
sensitive-material detector before committing (`HUB-SENSITIVE`), and a machine cannot write another's paths
(`HUB-PATH-FOREIGN`, `HUB-SYNC-REFUSED`).

## Reading the hub

- When a session opens, SessionStart injects a compact index (one line per machine, project and contract) within a
  fixed budget; what does not fit is named as "N more".
- `nilo hub:show` gives the whole index; `nilo hub:show --project-id ID`, `--machine ID` or `--contract PROJECT/ID`, the
  detail.
- `nilo hub:report` gathers the Human-Gate and the report of all machines: a pending question on another machine is
  answered there.

## Contracts between projects

The project that exposes something publishes its contract with its code revision and its fingerprint:
`nilo hub:contract:publish --id ID --from FILE`. The consumer reads it and pins it:
`nilo hub:contract:read --project-id ID --id ID --pin`. An altered one does not validate; a pinned one that changed in
the hub is not overwritten: the change is reviewed.

## Shared initiatives

1. **Coordinator (machine A).** With a local initiative, it leaves the assignment for each part:
   `nilo initiative:share --initiative ID --part PROJECT --objective TEXT --contract ID --session-id ID`. It returns the
   dependency `part:<shared>/<part>`: the unit that needs that part puts it in its `depends_on`
   (`nilo work:update`).
2. **Part (machine B).** Its `wake` takes the assignment from the mailbox, creates the local initiative
   `parte-<initiative>` linked to the shared one, and its orchestrator plans and works it with B's account. When done it
   publishes the expected contract and marks the delivery: `nilo hub:part:deliver --share ID --session-id ID`.
3. **Delivery.** On A, the units waiting for the part become ready only with the part delivered (and the contract with
   the fingerprint that was delivered). Meanwhile, `next` says what B is doing according to what it published: working,
   paused until X, waiting for the owner or not woken up.

A launches nothing for B's part and spends none of its tokens on it. If the contract does not serve it, it leaves
another assignment (`nilo initiative:share` with another objective or contract): it never touches B.

## Without network

Each machine works with the last thing it downloaded. `wake` syncs on every tick with autonomy active; a failure (no
network, revoked key) stays in the wake-up record and stops nothing.
