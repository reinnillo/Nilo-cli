# {{PROJECT_NAME}} — arquitectura

## Contexto

TODO: actores, sistemas externos y límites de confianza.

## Componentes

TODO: componente, responsabilidad, propietario y dependencias permitidas.

Separar explícitamente los planos de control, datos confiables, datos no confiables, ejecución gobernada
y conectores opcionales. `.harness` es la única autoridad documental y operativa.

## Datos

TODO: fuentes de verdad, persistencia, migraciones, retención y recuperación.

## Flujos críticos

TODO: describir entradas, decisiones, salidas y fallos seguros.

La ejecución externa sigue `proposal → aprobación humana exacta → consumo único → receipt`. El core no
usa shell ni hereda el entorno. Los modos de red restringidos sin aislamiento demostrable se ejecutan
sólo con aprobación exacta y el recibo declara que el enforcement no fue verificado.

Documentar el impact map de validación: rutas → workspaces/packages → superficies → riesgo → pruebas.
Declarar dependencias DAG, recursos mutables que exigen serialización y servicios/builds reutilizables sólo
cuando configuración, entorno y fixtures sean compatibles.

## Restricciones

TODO: rendimiento, disponibilidad, compatibilidad, coste y cumplimiento.

## Decisiones

Las decisiones transversales se registran en `.harness/docs/adr/`.
