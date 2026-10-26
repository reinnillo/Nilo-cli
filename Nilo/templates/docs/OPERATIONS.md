# {{PROJECT_NAME}} — operaciones

## Objetivos de servicio

TODO: disponibilidad, latencia, frescura, capacidad y error budget.

## Observabilidad

TODO: logs, métricas, trazas, dashboards y alertas accionables.

El Harness registra las métricas por rol de cada unit, su enrutamiento y recuperación y lo que miden sus
subagentes. Consultar con `nilo metrics`; el uso y el coste los da el proveedor.

`.Nilo/sessions/` guarda las sesiones de agente (las abre el hook de SessionStart); evidencia y artefactos auxiliares viven
en `.Nilo/runtime/evidence/`.

## Runbooks

TODO: degradación, dependencia caída, saturación, datos corruptos y recuperación.

Los comandos de una unit corren en el host, contenidos en red y entorno, con el claim de la unit; antes de una
herramienta externa con efectos fuera del proyecto, el propietario la autoriza por adelantado en el
Human-Gate (también la prueba activa del agente hack). `roles:doctor` revisa la matriz de roles.

## Backups y restauración

TODO: alcance, frecuencia, retención y ensayo de restauración.

Los upgrades usan preview sin escritura, backup con hashes verificado antes del primer cambio, `--apply`
explícito, reconciliación de manifest, segundo apply no-op y rollback verificable.

## Propiedad

TODO: responsables, escalamiento y horarios de cobertura.
