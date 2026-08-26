# {{PROJECT_NAME}} — arquitectura

## Contexto

TODO: actores, sistemas externos y límites de confianza.

## Componentes

TODO: componente, responsabilidad, propietario y dependencias permitidas.

## Datos

TODO: fuentes de verdad, persistencia, migraciones, retención y recuperación.

## Flujos críticos

TODO: describir entradas, decisiones, salidas y fallos seguros.

Documentar el impact map de validación: rutas → workspaces/packages → superficies → riesgo → pruebas.
Declarar dependencias DAG, recursos mutables que exigen serialización y servicios/builds reutilizables sólo
cuando configuración, entorno y fixtures sean compatibles.

## Restricciones

TODO: rendimiento, disponibilidad, compatibilidad, coste y cumplimiento.

## Decisiones

Las decisiones transversales se registran en `docs/adr/`.
