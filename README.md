<!-- GENERATED-FROM: .harness/docs/README.md -->

# Project Harness 2.10.4

Gobernanza portable para proyectos `standalone` y raíces `ecosystem`. Este
repositorio construye el producto; el paquete instalado lo consume.

## Distribución de una sola vía

El producto fluye del productor al consumidor mediante un artefacto publicado y
verificado. La instalación no incluye identidad del productor, credenciales,
remotos configurados, automatizaciones de desarrollo ni una ruta integrada para
alterar el origen del producto.

Una copia local siempre puede ser editada por quien controla su disco. Eso no la
convierte en el producto ni le concede una vía para cambiar su origen. Para
actualizar, el consumidor reemplaza su instalación por un artefacto posterior
entregado por el productor.

## Instalación del artefacto recibido

```text
npm install -g /ruta/al/portable-project-harness-X.Y.Z.tgz --prefix ~/.local
~/.local/bin/project-harness --version
```

Comprueba el checksum suministrado junto al artefacto antes de instalarlo.

Para crear o actualizar un proyecto, revisa primero su árbol de trabajo y no
descartes cambios locales:

```text
project-harness init --project /path/to/project --name Example --dry-run
project-harness init --project /path/to/project --name Example
project-harness validate --project /path/to/project --scope integrity
git diff --check
```

## Capacidades actuales

- `validate --scope integrity` verifica el candidato atribuible; `--scope global-health` es diagnóstico global.
- Quality Plans y recibos ligan validaciones, candidato y auditoría al commit exacto.
- Sin runner verificable, el carril local sólo existe con aprobación explícita `--allow-unisolated-local`;
  el recibo declara `network_enforced: false` y `UNVERIFIED`.
- `code:*` valida units de código y registra el flujo developer → auditor → debugger con alcance y rondas persistidas.

Consulta [la documentación canónica](.harness/docs/README.md) y el
[registro de versiones](.harness/docs/RELEASES.md).
