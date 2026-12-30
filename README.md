# Nilo 1.8.5

![Nilo: your agents, working as a team. A pink axolotl wearing a purple bandana.](https://unpkg.com/nilo-cli@latest/assets/nilo-portada-en.png)

**English** · [Español](https://github.com/reinnillo/Nilo-cli/blob/main/README.es.md)

### Your AI coding agents, working as a team. You say what you want; Nilo organizes it, checks it and shows you how it is going.

Nilo is installed once on your computer and works on your projects with **Claude Code** or **Codex**. It turns your requests into ordered work,
hands each part to the right agent, reviews what they deliver and remembers it all. You follow progress on one page
instead of chasing conversations and files.

## Get started

**With npm, on Windows, macOS or Linux:**

```sh
cd my-project
npx nilo-cli
```

It checks what you have, shows what it is going to do and, once you say yes, installs it, connects your accounts if you
have several, offers to connect your phone and gives you the line to start. The program stays once on your computer; each
project only gets a folder, `.Nilo`. For another project, open its folder and run `nilo setup`; for a script,
`npm install -g nilo-cli` and `nilo init`, which asks nothing (`--dry-run` shows what would change).

Then open Claude Code or Codex in that folder and talk to it. In Codex, approve Nilo's hooks in `/hooks`.

**On Windows, without a terminal:** download the `nilo-X.Y.Z-windows-x64.exe` installer from the
[GitHub releases](https://github.com/reinnillo/Nilo-cli/releases) (the latest one is in 1.3.0; run
`nilo update --apply` afterwards), choose your folder, and open it from **Code** in the Claude app.

> **Language:** Nilo speaks to you in your computer's language, English or Spanish. `nilo language es` or
> `nilo language en` changes it.

## Talk to it like you talk to your team

| You say | Nilo |
|---|---|
| "Explore the project and tell me what you would improve" | Goes through it, gathers evidence and shows you the findings so you can decide. |
| "Add an Excel export for invoices" | Splits it into tasks, hands them to agents and runs their acceptance checks before calling it done. High-risk parts also go to an independent auditor. |
| "Write this down for later" | Saves it as a note and brings it back when it matters again. |
| "This is urgent, do it first" | Pauses what was in progress and resumes it later where it stopped. |
| "I just want to know why this fails" | Investigates without changing code or pushing other work on you. |

## Why Nilo

- **Everything in one place.** `nilo view` opens a local page with progress, agents, what is waiting for your decision
  and the usage of each provider.
- **It does not forget.** Project memory has no size limit and is searchable; each message arrives with what Nilo knows
  about it. What you leave for later stays in notes.
- **Checked work.** Code deliveries run their acceptance checks before they are closed, and an auditor agent that did
  not write the code reviews the high-risk ones.
- **You are in charge.** Large requests are grouped into streams with their progress ("Sales 5/9") that you can pause
  and resume. Each session says whether it is there to work or to answer questions.
- **It keeps going without you.** Choose which work and in what order; Nilo moves it forward while you are away and
  leaves you a report and the questions it needs answered.
- **A Docker for each project.** On Linux, `nilo docker:on` gives it its own: the agent builds and tests without being
  able to touch anyone else's containers.
- **Take it anywhere.** `nilo project:pack` saves your running project, encrypted and with its data, and checks that it
  installs in an empty Docker. The other machine does not need Nilo.
- **Several machines, one project.** A private Git hub shares the work between installations.

## See the work

```sh
nilo view
```

![Nilo's local view, showing token usage by provider over time](https://unpkg.com/nilo-cli@latest/docs/img/nilo-view.png)

You can also answer Nilo's questions there with a click, pause work, switch accounts or let it work without you. The page only obeys a browser you allowed: `nilo view:allow`
gives you a one-time code in your terminal, and you type it in the page. Close it with `nilo view --stop`.

If you live in the terminal, `nilo top` shows it live there, also over SSH: who is working and for how long, how much of
each account's limit is used, and the questions waiting for you, which you can answer right there. `nilo` alone gives a
summary of the project, and `nilo help`, the commands you will use; `nilo help COMMAND` explains one.

To complete commands, options and the names of your accounts, profiles and initiatives with Tab, `nilo completion` tells
you the line to add once to your bash, zsh, fish or PowerShell profile.

## Talk to it from your phone

`nilo chat:connect` walks you through connecting Telegram, with a bot of your own, or your Nextcloud, where Nilo joins Talk
as one more user. You can do it without a terminal too: the page `nilo view` opens guides you from “Settings”. Then, in the folder of each project you want to reach from there, `nilo chat:project --allow`,
or `nilo chat:project --allow --all` to choose among all the ones on the computer. Each
conversation gets its own topic, you see what the agent is doing while it works, and you can stop it, switch accounts or
ask how things are going.

Nilo also writes first: when a question is waiting for your decision, and you answer it right there; when work finishes
while you are away; and when an account runs out of quota or signs out. `nilo chat:notify` chooses which ones.

- Everything runs on your machine, with your own Claude or Codex account. Nilo opens no ports to the outside, and only listens while a
  channel is connected. With Telegram, messages go through its servers; with Nextcloud, they stay on yours.
- If you already have a secure way into that machine (a tunnel with its own sign-in, or a private network), `nilo chat:connect webchat`
  gives you a chat page of your own, with no other app.
- Nilo only obeys the account you pair with a one-time code.
- On Linux the agent works locked inside the project folder, and shows you the exact command before anything goes out to
  GitHub. On Windows it does the same if you have WSL with Claude Code or Codex inside; without it, and on macOS, it can
  look and answer, but not change code.
- `nilo chat:status` says whether it is listening; `nilo chat:disconnect` cuts it off at once.

## Updating

In your terminal, `nilo update` does it all in one go: it installs the new version, brings your projects up to date with a
backup and checks them, asking before each thing (`--yes` skips the questions). A project with agents working is left for
later. For a single project there is `nilo upgrade --apply`; `init` does not replace that migration. More in the
[installation and update guide](https://unpkg.com/nilo-cli@latest/docs/private-organization-updates.md) (Spanish).

## If you have more than one account

`nilo account:connect` guides you, from the terminal, through connecting your other account with a sign-in that lasts a
year, and through giving that same year to the one you are already signed in to. Nilo also asks when you install and when
you update, and you can put it off for a week or a month. Each account is connected once, under any name you like. Then `nilo account:use work` switches between them without signing in again. With your
permission it also gets your terminal ready, opens a new one to check that it really signs in with that account, and tells
you if it does not; `nilo account:use --off` undoes it. `nilo account:list` shows which one is the main one, which projects use it and when it expires. Nilo never displays your
credentials.

Nilo can spread agents across your accounts: with `nilo account:share work personal`, or `--all` for every account, each
agent goes to the one with the most quota left at that moment. `nilo top` shows which account each agent is using, and
`--off` turns it off.

If you would rather decide yourself, `nilo profile:set --role developer --executor claude:work,codex` says who writes the
code, in order of preference. If the chosen account runs out, Nilo waits for it unless you say otherwise with
`--on-exhausted`.

With a single account, `nilo resume:on` makes Nilo wait until your quota is back and continue the same conversation by
itself, without publishing or deleting anything. `nilo resume:off` turns it off.

`nilo profile:set --profile adaptativo` uses lighter models for simple tasks and the best ones for delicate tasks. You can
also create your own profile, with the model, effort and account of each agent, and use it in all your projects:
`nilo profile:create --name mine --from economico`.

`nilo profile:advice` compares what each model has really cost in your project, with its repeated work, and proposes the
change that saves the most. `nilo profile:set --save-at 80` uses lighter models for simple tasks once 80 % of your quota is
gone.

## Requirements

- **Node.js 20.19.0 or later** and npm.
- A supported agent CLI (Claude Code or Codex) and its account.
- Git and GitHub CLI, depending on the project: `nilo setup` and `nilo init` tell you what is missing.

## Good to know

- The Windows installer is **not signed**: if Windows says it protected your PC, choose "More info" and "Run anyway".
  Its SHA-256 is published next to it.
- Autonomy and permissions depend on your settings and on the provider. In Codex, hook protection requires trusting the
  project and approving the hooks. `nilo agents:doctor` shows what your integration can do.
- Agents use your own Claude or Codex account and its limits.
- **Nothing about you or your projects reaches Nilo's maintainers.** The day you can help improve it by sending which errors
  it gives, Nilo will ask you first: `nilo improve` shows the exact report.
- Tests and audits help find problems; they do not guarantee that the result is free of errors.

## Components

The view uses **GSAP**, declared as an npm dependency. Its version, license and checksums are in the
[third-party notices](https://unpkg.com/nilo-cli@latest/assets/view/vendor/LICENSES.md). `npm run verify:package` checks
that the included files match those checksums; it is not a full security audit.

## Documentation (in Spanish)

- [Architecture and limits](https://unpkg.com/nilo-cli@latest/docs/product-architecture.md)
- [Agent integration and delegation](https://unpkg.com/nilo-cli@latest/docs/agent-delegation.md)
- [Moving a project with its Nilo](https://unpkg.com/nilo-cli@latest/docs/mover-el-proyecto.md) (Spanish)
- [Release notes](https://unpkg.com/nilo-cli@latest/docs/release-notes.md)

Questions, bugs and ideas are welcome in the [issues](https://github.com/reinnillo/Nilo-cli/issues), in English or Spanish.

Nilo's own code is MIT licensed. Third-party components have their own licenses: see
[LICENSE](https://unpkg.com/nilo-cli@latest/LICENSE) and the
[third-party notices](https://unpkg.com/nilo-cli@latest/assets/view/vendor/LICENSES.md).
