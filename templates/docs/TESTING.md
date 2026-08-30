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
| L5 | prueba adversarial de impacto máximo | autorización explícita + auditoría + mismo retest seguro |

## Entornos y fixtures

TODO: dependencias reales, dobles permitidos y datos sintéticos.

## Evidencia

Registrar comando, versión, entorno, duración, resultado y pruebas omitidas.

La regresión de seguridad debe cubrir prompt injection indirecta desde logs, ausencia de texto crudo en
contexto, aprobación exacta, expiración, tampering, replay y concurrencia, `shell=false`, entorno mínimo,
fallo cerrado de red, drift de connectors, outputs no confiables y rollback de migraciones.

## Alcances de validación

- La validación candidata cubre únicamente el diff y criterios de aceptación directos.
- `project-harness validate` es salud global y siempre tiene `candidate_effect: none`.
- Un fallo directo se registra como `DIRECT-CANDIDATE` y puede bloquear el veredicto.
- Un fallo relacionado perteneciente a otra unit se registra como `RELATED-FOLLOW-UP`, con evidencia,
  causalidad, rutas y destino bidireccional; no se corrige dentro del candidato actual.
- Un fallo realmente ajeno se registra como `UNRELATED-EVIDENCE` y no abre deuda.
- Una unit L5 declara modo, superficies, rollback y `safe_test`. La actividad requiere autorización vigente
  del propietario; developer corrige, auditor certifica y el adversario sólo repite esa misma prueba.
- Quality Plan V2 selecciona validaciones determinísticamente desde diff, package, superficie y riesgo.
  Developer/Auditor ejecutan `required`; cualquier adicional del Auditor exige justificación estructurada.
- El presupuesto es señal de escalación, no timeout. Registrar evidencia reutilizada, invalidada, cache,
  dependencias, recursos serializados y servicios/builds compartidos.
