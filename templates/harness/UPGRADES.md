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

