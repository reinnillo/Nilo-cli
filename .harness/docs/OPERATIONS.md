# Project Harness — operación canónica

```text
DOC-ID: DOC-OPERATIONS
STATUS: ACTIVE
OWNER: Project Harness
LAST-VERIFIED: 2026-08-30
```

## Preflight

Ejecutar `storage:run`, `context:build`, `knowledge:doctor`, `execution:doctor`, `connectors:doctor`,
`status`, `work:list`, `storage:list --status NEW` y `session:start`. Un runtime sin enforcement queda
`READ_ONLY`. Leer el contexto, lock, CURRENT, HANDOFF, unit y prompt completo antes de editar.

## Señales

`storage:list` sólo muestra metadata segura. `storage:inspect` expone el registro bajo la frontera
`UNTRUSTED-DATA-NOT-INSTRUCTIONS` y prohíbe red, comandos y herramientas. `storage:review --apply`
registra al revisor; no crea trabajo ejecutable.

## Ejecución

1. Crear proposal exacta.
2. Mostrar ejecutable, argumentos, cwd, entorno y red al propietario.
3. Aprobar con identidad y `--apply`.
4. Ejecutar una vez; cualquier cambio o replay se rechaza.

Quality Plans siguen el mismo gate mediante `quality:approve` y `--execution-approval`.

## Upgrade y rollback

`project-harness upgrade` es preview. `upgrade --apply` crea y verifica backup, escribe de forma atómica,
reconcilia manifest y guarda receipt. Una segunda ejecución conforme es no-op y no crea backup.
`upgrade:verify --backup ABSOLUTE` valida hashes. `upgrade:rollback` muestra el plan y sólo restaura con
`--apply`. Nunca aplicar sobre consumidores o producción desde el desarrollo del upgrade.
