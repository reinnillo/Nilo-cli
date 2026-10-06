# {{PROJECT_NAME}} — arquitectura

## Contexto

TODO: actores, sistemas externos y límites de confianza.

## Componentes

TODO: componente, responsabilidad, propietario y dependencias permitidas.

Separar explícitamente los planos de control, datos confiables, datos no confiables, ejecución gobernada
y conectores opcionales. `.Nilo` es la única autoridad documental y operativa.

## Datos

TODO: fuentes de verdad, persistencia, migraciones, retención y recuperación.

## Flujos críticos

TODO: describir entradas, decisiones, salidas y fallos seguros.

La ejecución corre por el carril de la unit, sin propuesta ni aprobación: en el host por defecto, o en el runner
Docker con `execution.isolation: docker`. El core no usa shell ni hereda el entorno. Fuera del runner, la red no se
verifica y el registro de la ejecución lo declara.

Documentar el impact map de validación: rutas → workspaces/packages → superficies → riesgo → pruebas.
Declarar dependencias DAG, recursos mutables que exigen serialización y servicios/builds reutilizables sólo
cuando configuración, entorno y fixtures sean compatibles.

## Restricciones

TODO: rendimiento, disponibilidad, compatibilidad, coste y cumplimiento.

## Decisiones

Las decisiones transversales se registran en `.Nilo/docs/adr/`.
