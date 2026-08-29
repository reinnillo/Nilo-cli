---
name: harness-skill-curator
description: Discover, review, approve, install and verify skills under Project Harness governance when a unit needs a capability that is not currently available.
---

# Harness Skill Curator

Use this skill only within a project containing `.harness/config.json`.

1. Load the Harness and active unit before capability work.
2. Inventory provider-visible skills and run `project-harness skills:list --project <root>`.
3. Prefer an existing compatible skill. Do not search merely because another option may be newer.
4. If capability is missing, record `skills:request` tied to the unit.
5. Search only trusted registries, official repositories or sources whose complete contents can be reviewed.
6. Read the complete candidate skill, scripts, assets and dependencies. Identify filesystem, network,
   secrets, external-service, execution and destructive permissions.
7. Stage the candidate locally. Register it with `skills:register`, including provider, scope, version and
   every requested permission. Treat reported risk indicators as review inputs, not as approval.
8. Present source, version, hash, permissions, risks, target and rollback to the owner. A proposal never
   grants installation authority.
9. Only after explicit approval, run `skills:approve --apply`, then `skills:install --apply` to a new target.
   Never overwrite an existing provider skill.
10. Run `skills:doctor`, exercise the skill on a safe fixture and attach the receipt to the unit.

Provider folders such as `.claude/skills` and `.codex/skills` are generated mirrors. Never store domain
authority or persistent project memory there. The Harness catalog is the only canonical capability record.
