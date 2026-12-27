# Guide: move a project to another computer

`nilo project:pack` saves in a folder, encrypted, everything the project needs to run somewhere else: its
programs, its files, its data and its keys. It does not call it good without first installing it in an empty Docker.

## Save it

1. The project must be running on that computer, started with `docker compose`.
2. `nilo project:pack`. It reads the data and the keys, so from a session ask the owner's permission first: show them
   what it is going to read. It cannot be done from the chat or in an unattended session.
3. Check `status`:
   - `PASS`: it was installed in an empty Docker without internet, every file and the rows of every table match, and it
     started.
   - `REFUSED`: there is something it cannot copy. `refused` names it with what has to be done. Nothing was saved.
   - `FAIL`: the rehearsal failed; `rehearsal.why` says where. With `data`, the data is fine and what fails is starting:
     it may be because the rehearsal has no internet. Do not say it works without explaining this to them.
4. Tell the owner where it ended up (`package`), where the key is (`key`), to keep the two separately, and read
   `stays` with them: what does not travel. Do not open or show the key.

## What it understands

PostgreSQL, which is copied while running, and files. Another database (MySQL, Redis, MongoDB, SQLite…) only when
stopped: `refused` gives the command to stop it, and the owner decides whether to stop it. Whatever is outside the
project folder is moved inside or knowingly left behind with `--leave`.

## Actually switching computers

1. Rehearse it a day before with the project running.
2. On the day of the switch, stop what receives users (the database stays on) and repeat `nilo project:pack`: what comes
   in after `taken_at` does not go.
3. Copy the folder to the other computer and, there, `sh instalar.sh`. It asks for the key. It only needs Docker with
   compose, neither Nilo nor internet, and it checks every piece of data again. It touches nothing that already exists.
4. When it works, point the domain. The old computer is shut down afterward, not before.

## Taking Nilo and its memory along

`project:pack` takes what the project publishes, not `.Nilo/`. To keep working on it with the same memory, copy the
whole folder, hidden ones included (`.Nilo/`, `.claude/`, `.codex/`, `.git/`), with its sessions closed. The first
Nilo command in the new place notices, rebuilds the connections to Claude and Codex and says so (`moved` in `next`):

- Ask the owner to close the session and open it again: the one that is open still has the old connections.
- Tell them what `moved` says is missing on this computer. Signing in, keys, accounts and approving the hooks are
  theirs.
- Memory entries that cite old paths are left `OBSOLETA`: check them here and rewrite them (guide
  `knowledge-placement`).
- If the old folder is still in use, they are two memories from then on. Do not copy one over the other.

`nilo project:rehearse --package CARPETA` repeats the rehearsal of a package. Room for about three copies of the
project is needed.
