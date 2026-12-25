# Guide: deploying what was approved

Deployment comes behind the judge: only what is already committed and passed its block's joint check goes out. There is
no urgent mode that deploys earlier; speed comes from having no extra hops, not from skipping the auditor.

- The project declares how it is deployed: `nilo deploy:config --command TEXT`. Without a command, the PASS only
  commits and there is nothing to deploy.
- The owner authorizes it once, at the project's gate (`nilo human-gate:list --initiative @proyecto`), in the same batch
  as the rest of the Human-Gate. A new command asks for it again; a "Do not authorize" leaves the PASSes with no
  pending deployment.
- With the PASS of the last delivery, Nilo leaves the block pending deployment and `next` gives you `nilo deploy`: you
  run it, once for everything pending, from the project root. The result, with the output, is kept in each block's
  record (`nilo code:block:show --block REF`).
- `--verify TEXT` is a command that exits with 0 when what was deployed responds (it is repeated for up to a minute) and
  `--rollback TEXT` the one that goes back to the previous version if not. Going back does not undo a database's
  changes. Adding them asks for another authorization.
- From the chat, `nilo deploy` deploys the current commit from a copy, not the working folder: it lacks what git does
  not keep (dependencies, data, `.env`). The files it needs are named with `--path`; the command installs the
  dependencies, and data goes with its full path or from `$NILO_DEPLOY_PROJECT`, the usual folder.
  `$NILO_DEPLOY_COMMIT` is the version going out. Without git there is no deploying from the chat.
- If it is deployed with Docker, register it once: `nilo quality:container --file Dockerfile --port N --apply` (or
  `--file compose.yml`). From then on, on closing each block that touches the container Nilo builds it only with what
  gets saved and checks that it starts: a forgotten file shows up there and not on deploy. The variables it needs come
  from an example without real keys (`--env-file .env.example`). If it cannot start on its own, `--build-only`.
- With Docker Compose, two things have already failed: Docker 29 deletes the previous image when building the new one,
  so name it first (`docker tag app:latest app:anterior`) and go back to it in `--rollback`; and validate the file
  before bringing anything up (`docker compose config -q && …`), without opening ports the project does not need.
- If it fails, nothing is closed: what was pending stays pending and `next` shows it as `DEPLOY-FAILED` with the output.
  Fix the cause (a unit if it is in the code, the configuration if it is in the environment) and deploy again.
