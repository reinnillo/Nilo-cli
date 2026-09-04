# Project Harness 2.0.5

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
- Red denegada por defecto cuando existe enforcement verificable; ejecuciones autorizadas sin runner se
  registran como `UNVERIFIED` en vez de bloquear el trabajo.
- Conectores opcionales inventariados, revisados, hasheados y con permisos expiran.
- Matriz completa de roles con contratos canónicos, profiles Claude/Codex y fallo visible ante drift.
- Migraciones con preview, backup verificable, `--apply`, manifest, idempotencia y rollback.

## Distribución privada mediante organización de GitHub

Para distribuir Harness sin publicar el repositorio, transfiere `HARNESS` a una organización de GitHub.
El owner crea la organización, transfiere el repositorio desde **Settings > General > Danger Zone > Transfer**
y agrega a cada persona como miembro con acceso **Read** al repositorio. Cada persona debe aceptar la
invitación: no compartas cuentas, tokens ni credenciales.

Cada persona crea su propio token fine-grained en
`https://github.com/settings/personal-access-tokens/new`, seleccionando la organización, **Only select
repositories** > `HARNESS`, y el permiso **Contents: Read-only**. El token pertenece a la persona y a una
sola máquina; no se pega en chats, tickets, scripts ni repositorios.

## Instalación o actualización global desde un release privado

```bash
# Ejecutar de forma interactiva; pega el token sólo cuando gh lo solicite.
gh auth login

gh release download v2.0.5 --repo <organizacion>/HARNESS \
  --pattern 'portable-project-harness-2.0.5.tgz' --dir /tmp
npm install -g /tmp/portable-project-harness-2.0.5.tgz --prefix ~/.local
~/.local/bin/project-harness --version
```

No se requiere acceso de escritura al repositorio de Harness. Para crear un proyecto nuevo:

```text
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

Los modos `deny`, `loopback` y `allowlist` usan un runner externo verificable cuando está disponible. Sin
runner, una ejecución aprobada continúa con un recibo `UNVERIFIED`; un override `unrestricted` sigue siendo
excepcional, visible y requiere aprobación explícita.

## Actualización de cada proyecto

```bash
cd /path/to/project
git status --short
project-harness upgrade --project /path/to/project
project-harness upgrade --project /path/to/project --apply
project-harness validate --project /path/to/project
git diff --check
```

Si el upgrade sólo cambia `.harness`, confírmalo en un commit separado. No uses `git reset --hard`,
`git checkout --` ni comandos que descarten cambios locales.

```text
project-harness upgrade:verify --backup /absolute/backup/path
project-harness upgrade:rollback --project /path/to/project --backup /absolute/backup/path
project-harness upgrade:rollback --project /path/to/project --backup /absolute/backup/path --apply
```

Documentos normativos: `ARCHITECTURE.md`, `SECURITY.md`, `OPERATIONS.md`, `TESTING.md` y
`UPGRADE-2.0.0-TRUST-AND-EXECUTION.md` y `UPGRADE-2.0.1-EXECUTION-ROLLBACK-STORAGE.md` dentro de esta carpeta.

## Plan jerárquico de trabajo

`.harness/work-plan.json` organiza el trabajo como `phases → sessions → blocks → units`. Cada nodo tiene
`id`, `title` y `status`; el estado de phase, session y block se deriva de sus hijos con prioridad
`BLOCKED → ACTIVE → READY → DONE`. Las units siguen siendo los archivos compatibles de `.harness/queue/`.

```text
project-harness work:plan --project /path/to/project
project-harness work:plan:status --project /path/to/project --id UNIT-1 --status ACTIVE
```

Las units heredadas sin jerarquía se muestran bajo `LEGACY-PHASE` sin cambiar ni perder sus JSON existentes.
