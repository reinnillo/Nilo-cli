# Guide: each project's Docker

A computer's Docker belongs to everyone: whoever can use it sees, stops and deletes the containers of any project,
including the ones customers use. With `nilo docker:on`, this project has its own and the agent works in that one.

## Turning it on

1. `nilo docker:on`, in the project folder. The first time it downloads its image (about 150 MB). Linux only; if the
   computer is missing something, the command says what and how to fix it. Whatever needs `sudo` the owner runs.
2. The chat, the tests Nilo runs and the Claude sessions opened afterwards already use it. In an open session, in Codex
   or in a terminal, copy the `use` lines into the same command, before `docker`.
3. It turns itself off after 30 minutes without running containers and turns on when needed. In a session, if it does
   not answer, `nilo docker:on` turns it on. What it stores is not lost when it turns off.

## What changes compared to the usual Docker

- **The address.** What a container opens (`-p 3000:3000`) is seen at `NILO_DOCKER_ADDRESS`, not at `localhost`, and
  only from that computer. Between containers, by their name, as usual.
- **The folders.** Only the project's one is mounted. Mounting another fails. A block's tests run in a copy outside it:
  a compose file that mounts the code does not see it there; copy it into the image (`COPY`).
- **The keys.** Mounted `.env` files appear masked, as in the chat; `env_file:` and `environment:` do work, because the
  command reads them. The owner changes it with `nilo chat:project --secrets`. `.git/hooks`, `.claude` and `.codex` are
  not writable.
- **The caps.** Memory and processor apply to the whole (`nilo docker:on --memory MB --cpus N`); a per-container limit
  has no effect.
- **Deploying.** `nilo deploy` still uses the computer's Docker: this one is for building and testing.

## How far it protects

The chat works sandboxed: there the agent cannot reach another Docker. A terminal session runs with the owner's account,
and could deliberately go back to the computer's one; this prevents carelessness. Unattended sessions still do not use
`docker`. A container can reach the internet, and whatever this computer offers on its network.

## Removing it

`nilo docker:off` says which containers and what data are lost, and deletes nothing; with `--yes`, it removes it
completely. If there is a database with something that matters, get it out first.
