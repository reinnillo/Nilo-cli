![Nilo: your agents, working as a team](Nilo/assets/nilo-portada-en.png)

# Nilo

**Your AI coding agents, working as a team.** Nilo is installed once on your computer and works on your
projects with **Claude Code** or **Codex**: it turns your requests into ordered work, hands each part to the right agent, checks what they deliver and
shows you the progress on a local page.

[![npm version](https://img.shields.io/npm/v/nilo-cli)](https://www.npmjs.com/package/nilo-cli)
[![MIT license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

```sh
npm install -g nilo-cli
nilo init --project ./my-project --name MyProject --dry-run   # see what will change
nilo init --project ./my-project --name MyProject
```

Then open Claude Code or Codex in that folder and ask for what you want.

- **[Read the full guide](Nilo/README.md)** · **[Léelo en español](Nilo/README.es.md)**
- [Releases](https://github.com/reinnillo/Nilo-cli/releases) · [Issues](https://github.com/reinnillo/Nilo-cli/issues), in English or Spanish

![Nilo's local view, showing token usage by provider over time](Nilo/docs/img/nilo-view.png)

> Nilo itself still speaks Spanish: its commands, the local view and the instructions it gives your agents.

The product lives in [`Nilo/`](Nilo). Nilo's own code is [MIT licensed](LICENSE); third-party components are listed in
their [notices](Nilo/assets/view/vendor/LICENSES.md).
