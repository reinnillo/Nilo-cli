# Project Harness — handoff operativo

WORK-ITEM: CODE-RUN-AUDIT-INTEGRITY
STATUS: AWAITING_AUDIT
RISK: high
HUMAN-GATE: none

## Objetivo

Cerrar la ventana de concurrencia de auditRound y la fuga de credenciales en Authorization con esquema distinto de Bearer

## Read-set

- `src/**`
- `test/**`

## Write-set

- `src/code-run.mjs`
- `test/code-run.test.mjs`

## Aceptación

- `auditRound rechaza con CODE-RUN-ROUND-MOVED si la ronda resuelta dentro del lock no es la misma sobre la que se calculo el veredicto`
- `redactSecrets no deja pasar la credencial en Authorization con esquema Basic, Token, ApiKey o Digest`
- `npm test pasa sin regresion sobre la linea base de 241`

## Pruebas

- `node --test test/code-run.test.mjs`
- `npm test`

## Documentación mínima

- `.harness/docs/STATUS.md`
- `.harness/docs/DEVELOPMENT_RULES.md`
