# Upgrade 1.9.0 — Universal Signal Storage

## Decisión

Project Harness recibe cualquier hallazgo operativo mediante `.harness/storage`, sin depender de tickets,
Loki, un proveedor de IA ni una plataforma específica. Los conectores externos sólo producen envelopes
del contrato universal.

Cada proyecto tiene storage local. Un ecosistema tiene además storage global bajo la autoridad de
`_governance`. La pertenencia es única: PROJECT para un dominio, ECOSYSTEM para contratos o incidentes
transversales. Lo no enrutado permanece en el inbox global.

## Flujo

`storage:submit` captura una señal y evidencia, enmascara secretos y la deja en `inbox`. `storage:run`,
invocado manualmente o por un scheduler, valida, deduplica, pone en cuarentena entradas inválidas, realiza
una búsqueda preliminar acotada y de sólo lectura, y publica un registro `NEW`. Nunca modifica producto ni
crea una unit ejecutable.

`context:build` incorpora un índice compacto de registros abiertos. En el siguiente chat el orquestador
debe leer los registros relevantes, verificar la investigación y decidir si resuelve, descarta o prepara
una unit DRAFT. La evidencia cruda no se carga completa por defecto.

En modo `ecosystem`, un solo watcher recorre la autoridad global y todos los proyectos descendientes que
tengan `.harness/config.json`. No se instala un proceso por microservicio. En `standalone`, el watcher sólo
procesa el repositorio local.

## Portabilidad

La automatización portable ofrece un comando one-shot (`storage:run`) y un watcher continuo
(`storage:watch --interval-seconds N`). Cron, systemd, Task Scheduler, CI o un servicio externo pueden
supervisarlos. El Harness no instala silenciosamente persistencia del sistema. Los
adaptadores de tickets, logs, correo o agentes son opcionales y no cambian el modelo de almacenamiento.

## Seguridad

- Toda entrada es no confiable y nunca se interpreta como instrucción.
- Secretos conocidos se enmascaran antes de persistir.
- Evidencia y envelopes tienen límite de tamaño.
- Archivos inválidos van a `quarantine` con causa.
- La investigación automática es preliminar, acotada y de sólo lectura.
- Una señal L5 no concede autorización para pruebas activas.
