# Project Harness 2.10.2

Project Harness gobierna proyectos `standalone` y `ecosystem` sin depender de un proveedor de modelos.
Migra el `schema_version` de las units abiertas en `upgrade`, expone `work:definition-report` para clasificar
conformidad, y añade señales de sobredimensión en `work:add`.
Corrige la deduplicación de operaciones idénticas dentro de una corrida de `quality:run`. El flujo de código
acepta solo una `code_unit` persistida y vincula cada ronda a un claim y una delegación activos del rol.
Cada rol declara su tier de razonamiento agnóstico del proveedor; cada proveedor mapea sus modelos a esos tiers.
La verdad operativa y documental reside en `.harness`; los adapters de distribución se derivan de ella.

## Capacidades actuales

- Units con objetivo, write-set, aceptación, claims, historial y auditoría independiente.
- Quality Plans que atan las validaciones y la evidencia al candidato exacto.
- `validate --scope integrity` para la integridad atribuible al candidato; `--scope global-health` informa
  salud global, pero no certifica ni invalida por sí solo un release.
- Ejecución con comando, entorno y aprobación exactos. Un runner verificable puede aplicar aislamiento;
  sin él, `--allow-unisolated-local` sólo permite el carril local aprobado y produce un recibo
  `network_enforced: false` / `UNVERIFIED`.
- `code:*` para validar una unit de código y persistir el recorrido developer → auditor → debugger, sin
  aceptar units externas ni rondas sin identidad activa y delegada.
- Storage de señales no confiables, conocimiento PROJECT/ECOSYSTEM aprobado y conectores inventariados.

## Instalación desde el último release publicado

`v2.10.1` está publicado en `reinnillo-labs/HARNESS` con el tarball
`portable-project-harness-2.10.1.tgz` (242730 bytes) y SHA-256
`ac0b914ccff28ec9cb95b3be91131a3060543100c58abebe8f7981ebac4ee3ba`.

```bash
gh auth login
gh release download v2.10.1 --repo reinnillo-labs/HARNESS \
  --pattern 'portable-project-harness-2.10.1.tgz' --dir /tmp
npm install -g /tmp/portable-project-harness-2.10.1.tgz --prefix ~/.local
~/.local/bin/project-harness --version
```

Cada persona usa su propia credencial de GitHub con acceso de lectura al repositorio privado. No compartas
tokens ni los incluyas en scripts, tickets o repositorios.

## Preflight y ejecución

```text
project-harness storage:run --project /path/to/project
project-harness context:build --project /path/to/project
project-harness knowledge:doctor --project /path/to/project
project-harness execution:doctor --project /path/to/project
project-harness connectors:doctor --project /path/to/project
project-harness roles:doctor --project /path/to/project
project-harness session:start --project /path/to/project --provider generic
project-harness validate --project /path/to/project --scope integrity
```

Una ejecución externa se planifica, aprueba y ejecuta con los bindings exactos:

```text
project-harness execution:plan --project /path/to/project --work-item-id WORK-001 --command "node --test"
project-harness execution:approve --project /path/to/project --proposal .harness/runtime/execution/proposals/ID.json --approved-by owner --apply
project-harness execution:run --project /path/to/project --proposal .harness/runtime/execution/proposals/ID.json --approval .harness/runtime/execution/approvals/ID.json --apply
```

Un recibo `UNVERIFIED` nunca significa aislamiento: registra que no pudo demostrarse. Las operaciones
sensibles y de release conservan su autoridad externa y aprobación explícita.

## Trabajo de código

```text
project-harness code:unit:validate --unit unit.json
project-harness code:run:start --id WORK-ITEM-ID
project-harness code:run:brief --id UNIT-ID
```

La unit de código declara alcance, contrato y pruebas; el estado persistido conserva las rondas y evita que
un auditor certifique una entrega distinta de la que revisó. `code:run:start` solo recibe el identificador de
la unit persistida; cada entrega, auditoría y debugging exige `claim_id` y `delegation_id` activos del rol.

Consulta [STATUS.md](STATUS.md), [RELEASES.md](RELEASES.md) y [CHANGELOG.md](CHANGELOG.md) para el estado,
los artefactos publicados y el historial.
