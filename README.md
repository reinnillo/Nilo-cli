<!-- GENERATED-FROM: .harness/docs/README.md -->

# Project Harness 2.0.3

Portable, provider-neutral governance for `standalone` projects and multi-project `ecosystem` roots.

The canonical documentation lives in [`.harness/docs`](.harness/docs/README.md). This root README is a
generated distribution adapter and must not become an independent source of policy.

## Safe bootstrap

```text
npm install --global https://github.com/reinnillo/HARNESS/releases/download/v2.0.3/portable-project-harness-2.0.3.tgz
project-harness init --project /path/to/project --name Example --dry-run
project-harness init --project /path/to/project --name Example
project-harness doctor --project /path/to/project
```

Version 2.0.3 allows authorized executions to proceed without Docker while recording unverified network
enforcement, and permits expired active connector reviews with an `EXPIRED_UNVERIFIED` receipt. Revoked,
unknown, or changed connectors remain blocked.
