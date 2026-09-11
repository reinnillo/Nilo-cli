# Project Harness 2.8.3

Project Harness gobierna proyectos `standalone` y `ecosystem` sin depender de un proveedor de modelos.
La verdad operativa y documental reside en `.harness`; los adapters de distribución se derivan de ella.

## Capacidades actuales

- Units con objetivo, write-set, aceptación, claims, historial y auditoría independiente.
- Quality Plans que atan las validaciones y la evidencia al candidato exacto.
- `validate --scope integrity` para la integridad atribuible al candidato; `--scope global-health` informa
  salud global, pero no certifica ni invalida por sí solo un release.
- Ejecución con comando, entorno y aprobación exactos. Un runner verificable puede aplicar aislamiento;
  sin él, `--allow-unisolated-local` sólo permite el carril local aprobado y produce un recibo
  `network_enforced: false` / `UNVERIFIED`.
- `code:*` para validar una unit de código y persistir el recorrido developer → auditor → debugger.
- Storage de señales no confiables, conocimiento PROJECT/ECOSYSTEM aprobado y conectores inventariados.

## Instalación desde el último release publicado

`v2.8.2` está publicado en `reinnillo-labs/HARNESS` con el tarball
`portable-project-harness-2.8.2.tgz` (242471 bytes) y SHA-256
`38ef1c85385a84d55a715232736a53b82da3b5ef361125a4a0178c801a652089`.

```bash
gh auth login
gh release download v2.8.2 --repo reinnillo-labs/HARNESS \
  --pattern 'portable-project-harness-2.8.2.tgz' --dir /tmp
npm install -g /tmp/portable-project-harness-2.8.2.tgz --prefix ~/.local
~/.local/bin/project-harness --version
```

Cada persona usa su propia credencial de GitHub con acceso de lectura al repositorio privado. No compartas
tokens ni los incluyas en scripts, tickets o repositorios.

## Candidato documental actual

El árbol prepara `v2.8.3` para publicar la alineación entre README, estado, releases y changelog. No está
publicado todavía: hasta crear su tag, GitHub Release y assets, `v2.8.2` sigue siendo el último release
instalable y verificable. Esta distinción evita que la documentación convierta un candidato local en un
hecho remoto.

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
project-harness code:run:start --unit unit.json
project-harness code:run:brief --id UNIT-ID
```

La unit de código declara alcance, contrato y pruebas; el estado persistido conserva las rondas y evita que
un auditor certifique una entrega distinta de la que revisó.

Consulta [STATUS.md](STATUS.md), [RELEASES.md](RELEASES.md) y [CHANGELOG.md](CHANGELOG.md) para el estado,
los artefactos publicados y el historial.
