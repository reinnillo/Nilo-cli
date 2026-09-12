# Project Harness — handoff operativo

WORK-ITEM: DOC-2.10.0-PUBLISHED
STATUS: IN_PROGRESS
RISK: docs
HUMAN-GATE: none

## Objetivo

Registrar v2.10.0 como el release publicado vigente en la documentacion canonica, sustituyendo su descripcion como candidato local

## Read-set

- `.harness/docs/CHANGELOG.md`
- `.harness/docs/RELEASES.md`
- `.harness/docs/STATUS.md`
- `.harness/runtime/release-verification/v2.10.0.json`

## Write-set

- `.harness/docs/CHANGELOG.md`
- `.harness/docs/README.md`
- `.harness/docs/RELEASES.md`
- `.harness/docs/STATUS.md`
- `README.md`

## Aceptación

- `STATUS, RELEASES y CHANGELOG declaran v2.10.0 publicado sobre f8aef2a con sus dos assets y checksum verificado, y mueven v2.9.0 a historico inmutable`
- `Los README ofrecen v2.10.0 como la version instalable publicada`
- `La documentacion registra que el push de rama y el GitHub Release se ejecutaron fuera del carril gobernado, citando los issues 27 y 28`

## Pruebas

- `git diff --check`
- `node ./bin/project-harness.mjs validate --project . --scope integrity`

## Documentación mínima

- `.harness/docs/STATUS.md`
- `.harness/docs/DEVELOPMENT_RULES.md`
