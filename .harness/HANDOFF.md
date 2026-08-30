# Project Harness — handoff operativo

WORK-ITEM: UPGRADE-2.0.0
STATUS: IN_PROGRESS
RISK: critical
HUMAN-GATE: none

## Objetivo

Implementar Project Harness 2.0 con aislamiento de datos no confiables, aprobación exacta de ejecuciones, red denegada por defecto, gobierno de conectores y migración transaccional

## Read-set

- `**`

## Write-set

- `.github/**`
- `.harness/**`
- `AGENTS.md`
- `CLAUDE.md`
- `README.md`
- `bin/**`
- `docs/**`
- `package.json`
- `src/**`
- `templates/**`
- `test/**`

## Aceptación

- `Contenido no confiable nunca se convierte en instrucciones ni acciones`
- `Todo proceso externo requiere aprobación humana exacta, vigente y de un solo uso`
- `La red queda denegada por defecto y los conectores requieren revisión`
- `Migración 1.5-1.9 ofrece preview, backup verificable, apply idempotente, manifest y rollback`
- `Standalone y ecosystem conservan compatibilidad`

## Pruebas

- `npm test`
- `npm pack --dry-run`
- `git diff --check`

## Documentación mínima

- `.harness/docs/STATUS.md`
- `.harness/docs/DEVELOPMENT_RULES.md`
