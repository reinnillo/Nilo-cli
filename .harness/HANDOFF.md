# Project Harness — handoff operativo

WORK-ITEM: CODE-WINDOWS-CMD-EXECUTION
STATUS: IN_PROGRESS
RISK: high
HUMAN-GATE: none

## Objetivo

Permitir que la ejecucion gobernada lance npm en Windows sin shell y sin spawn EINVAL

## Read-set

- `src/**`
- `test/**`

## Write-set

- `src/execution.mjs`
- `src/execution-policy.mjs`
- `test/runtime.test.mjs`
- `test/security-boundary.test.mjs`

## Aceptación

- `npm test se ejecuta por el carril gobernado en Windows sin shell y sin spawn EINVAL`
- `El binding firma el ejecutable Node y el npm-cli.js exactos; no interpreta cmd arbitrario`
- `Linux y los ejecutables nativos conservan su comportamiento`
- `node --test pasa sin regresion`

## Pruebas

- `node --test test/security-boundary.test.mjs`
- `node --test test/runtime.test.mjs`
- `node --test`

## Documentación mínima

- `.harness/docs/STATUS.md`
- `.harness/docs/DEVELOPMENT_RULES.md`
