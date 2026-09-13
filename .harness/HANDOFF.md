# Project Harness — handoff operativo

WORK-ITEM: CONSUMER-FLOW-ALIGNMENT
STATUS: IN_PROGRESS
RISK: critical
HUMAN-GATE: none

## Objetivo

Alinear el flujo único de código para consumidores.

## Read-set

- `.harness/docs`
- `src`
- `templates`
- `test`

## Write-set

- `.harness/docs`
- `src`
- `templates`
- `test`

## Aceptación

- `Nuevas instalaciones y upgrades reciben schemas y prompts alineados`
- `El flujo código rechaza legacy, scope o rol inválido`
- `Documentación no sugiere unit externo`

## Pruebas

- `node --test test/code-run.test.mjs`
- `npm test`

## Documentación mínima

- `.harness/docs/STATUS.md`
- `.harness/docs/DEVELOPMENT_RULES.md`
