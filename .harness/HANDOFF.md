# Project Harness — handoff operativo

WORK-ITEM: CODE-RUN-ACTOR-BINDING
STATUS: IN_PROGRESS
RISK: critical
HUMAN-GATE: none

## Objetivo

Vincular rondas de código a claims y delegaciones.

## Read-set

- `src/agents.mjs`
- `src/claims.mjs`
- `src/cli.mjs`
- `src/code-run.mjs`
- `test`

## Write-set

- `src/cli.mjs`
- `src/code-run.mjs`
- `test`

## Aceptación

- `Cada comando code run exige claim y delegación del rol`
- `Mismatch o expiración fallan sin transición`

## Pruebas

- `node --test test/code-run.test.mjs`
- `npm test`

## Documentación mínima

- `.harness/docs/STATUS.md`
- `.harness/docs/DEVELOPMENT_RULES.md`
