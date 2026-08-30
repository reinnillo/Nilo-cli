# {{PROJECT_NAME}} — operaciones

## Objetivos de servicio

TODO: disponibilidad, latencia, frescura, capacidad y error budget.

## Observabilidad

TODO: logs, métricas, trazas, dashboards y alertas accionables.

El Harness registra tiempos runtime y métricas de Developer, Auditor, validaciones, orquestación, Debugger,
ciclos, cache, builds, E2E y duplicados. Consultar con `project-harness metrics`.

`.harness/sessions/` se reserva para close receipts conformes; evidencia y artefactos auxiliares deben vivir
en `.harness/runtime/evidence/`.

## Runbooks

TODO: degradación, dependencia caída, saturación, datos corruptos y recuperación.

Antes de ejecutar herramientas externas: revisar `execution:doctor`, `connectors:doctor` y `roles:doctor`, mostrar al
propietario ejecutable, argumentos, cwd, entorno y red, y consumir una aprobación exacta. `storage:inspect`
es analysis-only y no concede red, comandos ni herramientas mutables.

## Backups y restauración

TODO: alcance, frecuencia, retención y ensayo de restauración.

Los upgrades usan preview sin escritura, backup con hashes verificado antes del primer cambio, `--apply`
explícito, reconciliación de manifest, segundo apply no-op y rollback verificable.

## Propiedad

TODO: responsables, escalamiento y horarios de cobertura.
