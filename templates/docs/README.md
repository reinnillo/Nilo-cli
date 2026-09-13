# Documentacion de {{PROJECT_NAME}}

Este directorio dentro de `.harness` es la documentación canónica local. Fue inicializado el {{DATE}}
con el perfil `{{DOCS_PROFILE}}`. En modo `ecosystem`, extiende los contratos globales activos y nunca
los reemplaza silenciosamente. Documentos homónimos fuera de `.harness` son evidencia a reconciliar,
no una segunda autoridad.

## Mapa

- [PROJECT.md](PROJECT.md): propósito, usuarios, alcance e invariantes.
- [STATUS.md](STATUS.md): estado actual, evidencia y siguiente trabajo.
- [ROADMAP.md](ROADMAP.md): resultados futuros y dependencias.
- [ARCHITECTURE.md](ARCHITECTURE.md): componentes, límites y decisiones técnicas.
- [DEVELOPMENT_RULES.md](DEVELOPMENT_RULES.md): reglas para cambios seguros.
- [TESTING.md](TESTING.md): estrategia y comandos reales de verificación.
- [SECURITY.md](SECURITY.md): activos, amenazas, controles y respuesta.
- [ENVIRONMENTS.md](ENVIRONMENTS.md): entornos y configuración, sin secretos.
- [DEPLOYMENT.md](DEPLOYMENT.md): build, release, rollout y rollback.
- [OPERATIONS.md](OPERATIONS.md): observabilidad, incidentes y continuidad.
- [adr/README.md](adr/README.md): registro de decisiones transversales.

Elimina del índice únicamente enlaces que no apliquen al perfil elegido; conserva una sola fuente
canónica local para cada tema y declara cualquier extensión de un contrato global.

## Plan jerárquico de trabajo

`.harness/work-plan.json` organiza el trabajo como `phases → sessions → blocks → units`. Cada nodo tiene
`id`, `title` y `status`; el estado de phase, session y block se deriva de sus hijos con prioridad
`BLOCKED → ACTIVE → READY → DONE`. Las units viven en `.harness/work/queue/<INICIATIVA>/units/<slug>.json`; el nombre del fichero es una etiqueta y la identidad es su campo `id`.

## Trabajo de código persistido

Una unit que cambia código declara `kind: "code"`, un `code_unit` estructurado y se asigna a `developer`.
Su `code_unit` no puede ampliar los `read_set` o `write_set` persistidos, y su comando de prueba debe
figurar en `tests`. El único
inicio válido es `project-harness code:run:start --id WORK-ITEM-ID`; no se aceptan archivos `--unit`
externos ni units legacy.
