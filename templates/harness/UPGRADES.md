# {{PROJECT_NAME}} — upgrades del Harness

## L5 security-adversary

`security-adversary` es un rol adversarial autorizado de impacto L5. L5 informa riesgo, alcance,
validación y rollback; no concede permisos automáticos ni bloquea por sí mismo.

- Modo predeterminado: lectura sobre código local, fixtures o entornos locales controlados.
- Pruebas activas: requieren recibo vigente del propietario con objetivo, entorno, targets y rollback.
- Prohibido por iniciativa propia: producción, terceros, DNS, pagos, secretos, datos reales e
  infraestructura externa.
- No implementa fixes, no hace commits y no altera producto.
- Hallazgos relacionados crean o enlazan una unit L5 mediante `RELATED-FOLLOW-UP` bidireccional.
- Developer corrige; auditor certifica; el rol sólo repite `safe_test` tras el PASS del auditor.

Los upgrades de producto y los upgrades del Harness mantienen units y ownership separados.

## Quality Plan V2 y telemetría 1.3

- Historial 1.0–1.2 sigue siendo legible; eventos nuevos añaden tiempos runtime, ciclo y operation type.
- `quality.commands` sigue soportado. `quality.validations` permite IDs, categorías, scopes, dependencias,
  recursos mutables, fixtures y servicios compartidos sin inventar comandos.
- Planes nuevos separan `required`, `recommended` y `prohibited_unless_justified`.
- Auditor sólo puede añadir una validación con justificación estructurada relacionada al candidato.
- El presupuesto es una señal basada en históricos cuando hay muestra suficiente; nunca es timeout duro.
- Evidencia se deduplica por candidato lógico/superficie, comando, scope, configuración, entorno y fixture.
- `sessions/` contiene exclusivamente close receipts; artefactos auxiliares viven en `runtime/evidence/`.

La migración no reescribe historiales, config ni documentación existente. Los proyectos 1.2 pueden usar
Quality Plan V2 con sus listas `quality.commands`; adopte `quality.validations` cuando necesite DAG explícito.
