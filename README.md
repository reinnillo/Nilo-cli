<!-- GENERATED-FROM: .harness/docs/README.md -->

# Project Harness 2.0.2

Portable, provider-neutral governance for `standalone` projects and multi-project `ecosystem` roots.

The canonical documentation lives in [`.harness/docs`](.harness/docs/README.md). This root README is a
generated distribution adapter and must not become an independent source of policy.

## Safe bootstrap

```text
npm install --global https://github.com/reinnillo/HARNESS/releases/download/v2.0.2/portable-project-harness-2.0.2.tgz
project-harness init --project /path/to/project --name Example --dry-run
project-harness init --project /path/to/project --name Example
project-harness doctor --project /path/to/project
```

Version 2.0.2 certifies an optional Docker runner for network-denied quality executions, fixes the
claim/approval binding and FAIL/BLOCKED audit receipts, and keeps the guarantees from 2.0.1: untrusted
data separated from instructions, exact human approval before external processes, network denied by
default, governed optional connectors, and verifiable, idempotent migrations with contained rollback and
bounded storage runs.
