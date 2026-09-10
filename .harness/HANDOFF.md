# Project Harness — handoff operativo

WORK-ITEM: DEPLOY-2.0.2-SERVER
STATUS: AWAITING_AUDIT
RISK: high
HUMAN-GATE: none

## Objetivo

Actualizar el launcher Project Harness del usuario alex en ssh.reinnillo.com desde el checkout 8dbf01b

## Read-set

- `remote/ssh.reinnillo.com/home/alex/.local/lib/node_modules/portable-project-harness/**`
- `remote/ssh.reinnillo.com/home/alex/HARNESS/**`

## Write-set

- `remote/ssh.reinnillo.com/home/alex/.local/bin/project-harness`
- `remote/ssh.reinnillo.com/home/alex/.local/lib/node_modules/portable-project-harness/**`

## Aceptación

- `El launcher /home/alex/.local/bin/project-harness reporta Project Harness 2.0.2`
- `La ayuda del launcher corresponde a Project Harness 2.0.2`

## Pruebas

- `/home/alex/.local/bin/project-harness --version`
- `/home/alex/.local/bin/project-harness --help`

## Documentación mínima

- `.harness/docs/STATUS.md`
- `.harness/docs/DEVELOPMENT_RULES.md`
