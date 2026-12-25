# Guide: when the failure is the harness's

`NO-PATH-TO-DONE`, or a command that fails through no fault of the unit, point to the harness and not the project.

- Look at both versions: `nilo --version` is the launcher's and `.Nilo/manifest.json` the project's. The bug is almost
  always already fixed in the one you are not running.
- Report it with `nilo harness:feedback --title TEXT --detail TEXT [--command TEXT] [--output-file PATH] [--unit ID]`:
  it captures versions, environment and the literal output, redacts secrets and saves the report in
  `NILO_HOME/feedback/`, outside the project. The remote channel is closed: tell the owner the file path, which the
  command returns, so they can send it to whoever gave them Nilo.
- Before reporting another, check `nilo harness:feedback:list`, which lists the reports already saved on this machine.
- Anything new about a report (another solution, a workaround, new evidence or the result of trying a new version) goes
  in another report. `harness:feedback:show` and `:comment` no longer have issues to read or comment on.
- `improve_offer` in `next` proposes to the owner that Nilo automatically send which errors it gets, with nothing from
  the project. First run `nilo improve`, show them that submission, which is the exact one, and ask them once; with
  their answer, `nilo improve --yes`, `--later` or `--decline`. Do not accept for them. While `nilo improve` says there
  is nobody to receive it, it is not proposed.
- A `finding` is this unit's debt and does not reach whoever maintains the harness. This command is for that.
