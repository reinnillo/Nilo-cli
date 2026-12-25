# Guide: a failure that repeats becomes a check

`REPEATED-FAILURES` says that several units failed on defects that no command detected: only an auditor saw them.
It holds no unit back; do it when there is no work waiting.

1. Look at them together with `nilo failures:list`: each one carries what the auditor observed, where, and the unit's
   paths. Decide which are the same defect by what they mean, even if they are worded differently.
2. If a command can detect it, write it: a test, a linter rule or a project script. Its code is
   a unit like any other. If a command that detects it already exists, nothing new is needed.
3. Test it and register it with `nilo failures:check --failures F-…:UNIT,F-…:UNIT --id ID --category CATEGORY
   --scope SCOPE --command COMMAND`. With `--files` name the check's files that did not exist when those units
   failed. Nilo runs it on what failed, where it has to fail, and on what was approved, where it has to
   pass, in at least two units with `provable: true`. If not, it says what happened with each one and registers nothing.
   It runs from its `scope`, the same as in the audit. `detected` carries what it said about each failure: check that
   it names the defect and not that the command broke. Do not fit it to those files: it has to detect the defect in
   any other.
4. Those that share nothing checkable are dismissed with `nilo failures:dismiss --failures … --reason TEXT`.

A check registered this way runs in every block that touches its `scope`, whatever its risk. What failed is
kept for 90 days.
