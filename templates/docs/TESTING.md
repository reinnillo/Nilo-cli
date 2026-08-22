# {{PROJECT_NAME}} — estrategia de pruebas

## Comandos canónicos

TODO: instalación, unitarias, integración, end-to-end, lint, typecheck, build y seguridad.

## Matriz por riesgo

| Riesgo | Ejemplos | Verificación mínima |
|---|---|---|
| Bajo | documentación o presentación | validación afectada |
| Medio | comportamiento interno | unitarias + integración afectada |
| Alto | API, datos, auth, despliegue | regresión + integración + seguridad |
| Crítico | disponibilidad, migración destructiva | auditoría independiente + rollback |

## Entornos y fixtures

TODO: dependencias reales, dobles permitidos y datos sintéticos.

## Evidencia

Registrar comando, versión, entorno, duración, resultado y pruebas omitidas.
