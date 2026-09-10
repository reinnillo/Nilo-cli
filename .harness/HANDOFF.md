# Project Harness — handoff operativo

WORK-ITEM: QUALITY-VALIDATE-SCOPE-INTEGRITY
STATUS: IN_PROGRESS
RISK: critical
HUMAN-GATE: none

## Objetivo

Implementar validate --scope integrity vinculante al candidato y prohibir el comando de salud global como validacion vinculante

## Read-set

- `.harness/**`
- `src/**`
- `test/**`

## Write-set

- `.harness/config.json`
- `src/cli.mjs`
- `src/quality-validations.mjs`
- `src/quality.mjs`
- `src/validate.mjs`
- `test/findings-durability.test.mjs`
- `test/quality-v2.test.mjs`
- `test/quality-validations.test.mjs`

## Aceptación

- `validate --scope integrity devuelve ok true sobre un arbol con cardinalidad excedida y findings OPEN de otras units, y ok false ante drift de hashes, lifecycle o evidencia de la propia unit`
- `El comando de salud global sin --scope integrity es rechazado por quality:validation:add y filtrado del plan hacia global_health.excluded_validations, sin romper configuraciones existentes`
- `El plan conserva integration en required y missing_required_categories no crece`
- `close sigue rechazando un DIRECT-CANDIDATE OPEN de la propia unit`
- `node --test pasa sin regresion`

## Pruebas

- `node --test test/quality-v2.test.mjs`
- `node --test test/quality-validations.test.mjs`
- `node --test test/findings-durability.test.mjs`
- `node --test`

## Documentación mínima

- `.harness/docs/STATUS.md`
- `.harness/docs/DEVELOPMENT_RULES.md`
