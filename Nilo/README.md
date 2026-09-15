# Nilo 4.0.0

![Símbolo de Nilo: garza geométrica en vuelo](assets/nilo-heron.svg)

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

## Cambio incompatible

Esta es una migración major: el paquete es `nilo-cli` y el único comando
distribuido es `nilo`. No hay alias, wrapper ni ruta de transición para la
identidad anterior.

## Release 4.0.0

La implementación se reorganizó por dominios: CLI, infraestructura, instalación,
conocimiento, agentes, trabajo, ejecución, calidad, runtime, validación, UI y
gobierno. Los imports internos quedan sujetos a una prueba arquitectónica que
bloquea ciclos y dependencias invertidas. El único estado instalado admitido es
`.Nilo/`.

Cada release construye su tarball en `../artifacts/` desde la raíz del paquete:

```text
npm run pack:artifact
```

Antes de publicar, `prepublishOnly` ejecuta la verificación de distribución y
guarda ese artefacto local.

## Instalación del artefacto recibido

```text
npm install -g /ruta/al/nilo-cli-X.Y.Z.tgz --prefix ~/.local
~/.local/bin/nilo --version
```

Comprueba el checksum suministrado junto al artefacto antes de instalarlo.

Para crear o actualizar un proyecto, revisa primero su árbol de trabajo y no
descartes cambios locales:

```text
nilo init --project /path/to/project --name Example --dry-run
nilo init --project /path/to/project --name Example
nilo validate --project /path/to/project --scope integrity
git diff --check
```

## Capacidades actuales

- `validate --scope integrity` verifica el candidato atribuible; `--scope global-health` es diagnóstico global.
- Quality Plans y recibos ligan validaciones, candidato y auditoría al commit exacto.
- Sin runner verificable, el carril local sólo existe con un grant externo firmado que autorice la operación exacta;
  el recibo declara `network_enforced: false` y `UNVERIFIED`.
- `code:*` valida units de código y registra el flujo developer → auditor → debugger con alcance y rondas persistidas.

El directorio `.Nilo/` es estado local del proyecto, no la identidad del
producto ni documentación distribuida por este paquete.
