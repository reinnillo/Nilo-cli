# Project Harness — handoff operativo

WORK-ITEM: PATCH-2.0.1
STATUS: AWAITING_AUDIT
RISK: critical
HUMAN-GATE: none

## Objetivo

Publicar Project Harness 2.0.1 corrigiendo replay de aprobaciones, containment de rollback, límites de storage y deadlock de roles de auditoría

## Read-set

- `.harness/**`
- `src/**`
- `templates/**`
- `test/**`

## Write-set

- `.harness/**`
- `README.md`
- `package.json`
- `src/**`
- `templates/**`
- `test/**`

## Aceptación

- `Una aprobación queda reservada antes de ejecutar y nunca puede reusarse tras resultado incierto`
- `Rollback sólo puede leer backups y escribir targets contenidos en autoridades permitidas`
- `Storage limita registros, proyectos, directorios, bytes y tiempo por ejecución con backpressure trazable`
- `assigned_role no bloquea auditor, security retest u orchestrator en sus fases`
- `Version, tag, tarball, checksum y documentación publican 2.0.1 sin sobrescribir 2.0.0`

## Pruebas

- `npm test`
- `npm pack --dry-run`
- `git diff --check`

## Documentación mínima

- `.harness/docs/STATUS.md`
- `.harness/docs/DEVELOPMENT_RULES.md`
