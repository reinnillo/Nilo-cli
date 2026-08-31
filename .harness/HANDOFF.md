# Project Harness — handoff operativo

WORK-ITEM: PATCH-2.0.2
STATUS: READY
RISK: critical
HUMAN-GATE: none

## Objetivo

Certificar ejecuciones de calidad con runner Docker opcional que demuestre red denegada y corregir el binding claim/aprobación y receipts audit FAIL

## Read-set

- `.harness/config.json`
- `.harness/schema`
- `src/agents.mjs`
- `src/audit.mjs`
- `src/cli.mjs`
- `src/execution.mjs`
- `src/findings.mjs`
- `src/install.mjs`
- `src/migrations.mjs`
- `src/quality-executor.mjs`

## Write-set

- `.harness/config.json`
- `.harness/docs`
- `.harness/manifest.json`
- `.harness/queue/PATCH-2.0.2.json`
- `.harness/schema`
- `README.md`
- `src/agents.mjs`
- `src/audit.mjs`
- `src/cli.mjs`
- `src/execution.mjs`
- `src/findings.mjs`
- `src/install.mjs`
- `src/migrations.mjs`
- `src/quality-executor.mjs`
- `src/storage.mjs`
- `src/validate.mjs`
- `src/version.mjs`
- `package.json`
- `templates`
- `test`

## Aceptación

- `Docker es un runner opcional, explícitamente configurado y su ausencia mantiene ejecución fail-closed`
- `Las operaciones de red deny se ejecutan sin shell, con --network none y un recibo que prueba el runner e imagen fijados`
- `Los metadatos runtime generados por claim no invalidan una aprobación del mismo commit candidato, sin excluir cambios de producto`
- `Un audit FAIL o BLOCKED emite recibo verificable con evidencia de Quality Run fallido; un audit PASS sigue exigiendo Quality Run PASS`
- `Configuración, schema, CLI, migración idempotente, manifest, plantillas, documentación y pruebas se mantienen coherentes`
- `La versión 2.0.2, tag, tarball, checksum y documentación se publican sólo tras Quality Plan, aprobación y auditoría PASS`

## Pruebas

- `npm test`
- `npm pack --dry-run`
- `git diff --check`
- `node --test test/security-boundary.test.mjs`
- `project-harness upgrade --project .`
- `project-harness upgrade --project . --apply`
- `project-harness upgrade:verify --backup <backup>`

## Documentación mínima

- `.harness/docs/STATUS.md`
- `.harness/docs/DEVELOPMENT_RULES.md`
