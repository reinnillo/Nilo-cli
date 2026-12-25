# Upgrade 2.0.1, from the earlier numbering — Execution, rollback, and storage

Security patch compatible with `standalone` and `ecosystem` installations.

- Approval: `APPROVED → RESERVED → EXECUTING → CONSUMED`; uncertain exception → `FAILED_UNCERTAIN`.
- Rollback: manifest bound to the project and discovered authorities; paths contained and hashes verified.
- Storage: per-run limits for records, projects, directories, queue, bytes, and deadline; receipt with truncation,
  usage, and backpressure.
- Roles: `assigned_role` restricts implementation, not the `AWAITING_AUDIT`, `AWAITING_SECURITY_RETEST`, or
  `AWAITING_ORCHESTRATOR` phases.
- Findings: `UNRELATED-EVIDENCE` drift is kept as a non-blocking warning; direct/related drift and structural
  corruption still block.
- DIRECT lifecycle: signed `OPEN|RESOLVED` wrapper without rewriting the body. `finding:resolve` is auditor-only and
  binds the exact clean candidate, READY plan, PASS run, and new evidence.
- Claims: expiry recovery restores the previous state and avoids leaving an orphaned unit in `IN_PROGRESS`.

The migration keeps pure preview, verifiable backup, explicit `--apply`, manifest reconciliation, rollback, and
idempotence. It does not install or update consumers automatically.
The migration adds a signed OPEN lifecycle to legacy runtime findings without altering their body/hash, and the second
apply is a no-op.
