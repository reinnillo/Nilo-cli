# Project Harness 2.0.2

Project Harness es un arnés portable y agnóstico para gobernar proyectos `standalone` y `ecosystem`.
La única verdad documental y operativa vive en `.harness`; adapters y documentos distribuidos son
artefactos generados.

## Garantías principales

- Node.js puro, sin dependencia central de Docker, cloud, tickets ni proveedores de modelos.
- Work-items, claims, write-sets, auditoría, CAS, receipts y rollback.
- Conocimiento PROJECT/ECOSYSTEM con aprobación explícita y sin memorias privadas del proveedor.
- Storage universal con límites, redacción, deduplicación y automatización determinista de sólo lectura.
- Datos externos marcados `UNTRUSTED` y excluidos del contexto efectivo.
- Procesos externos sin shell, con entorno mínimo y aprobación humana exacta de un solo uso.
- Red denegada por defecto; ausencia de enforcement falla cerrada.
- Conectores opcionales inventariados, revisados, hasheados y con permisos expiran.
- Matriz completa de roles con contratos canónicos, profiles Claude/Codex y fallo visible ante drift.
- Migraciones con preview, backup verificable, `--apply`, manifest, idempotencia y rollback.

## Instalación

```text
npm install --global https://github.com/reinnillo/HARNESS/releases/download/v2.0.2/portable-project-harness-2.0.2.tgz
project-harness init --project /path/to/project --name Example --dry-run
project-harness init --project /path/to/project --name Example
project-harness doctor --project /path/to/project
project-harness validate --project /path/to/project
```

## Preflight de agentes

```text
project-harness storage:run --project /path/to/project
project-harness context:build --project /path/to/project
project-harness knowledge:doctor --project /path/to/project
project-harness execution:doctor --project /path/to/project
project-harness connectors:doctor --project /path/to/project
project-harness roles:doctor --project /path/to/project
project-harness session:start --project /path/to/project --provider generic
```

## Señales no confiables

```text
project-harness storage:submit --project /path/to/project --kind log --risk L3 --summary "blocked request"
project-harness storage:run --project /path/to/project
project-harness storage:list --project /path/to/project --status NEW
project-harness storage:inspect --project /path/to/project --id SIG-ID
project-harness storage:review --project /path/to/project --id SIG-ID --reviewed-by owner --apply
```

`storage:inspect` no concede red, comandos ni herramientas. Revisar una señal tampoco crea trabajo.

## Ejecución gobernada

```text
project-harness execution:plan --project /path/to/project --work-item-id WORK-001 --command "node --test"
project-harness execution:approve --project /path/to/project --proposal .harness/runtime/execution/proposals/ID.json --approved-by owner --apply
project-harness execution:run --project /path/to/project --proposal .harness/runtime/execution/proposals/ID.json --approval .harness/runtime/execution/approvals/ID.json --apply
```

Los modos `deny`, `loopback` y `allowlist` requieren un runner externo verificable. Un override
`unrestricted` es excepcional, visible y requiere aprobación explícita.

## Upgrade 2.0.2

```text
project-harness upgrade --project /path/to/project
project-harness upgrade --project /path/to/project --apply
project-harness upgrade:verify --backup /absolute/backup/path
project-harness upgrade:rollback --project /path/to/project --backup /absolute/backup/path
project-harness upgrade:rollback --project /path/to/project --backup /absolute/backup/path --apply
```

Documentos normativos: `ARCHITECTURE.md`, `SECURITY.md`, `OPERATIONS.md`, `TESTING.md` y
`UPGRADE-2.0.0-TRUST-AND-EXECUTION.md` y `UPGRADE-2.0.1-EXECUTION-ROLLBACK-STORAGE.md` dentro de esta carpeta.
