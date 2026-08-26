# Pruebas

```bash
npm test
npm run check
npm pack --dry-run
```

La suite cubre proyecto vacío, brownfield con `docs` humano, dry-run, idempotencia, path traversal,
carreras de creación, uninstall seguro, work-items, handoff, claims, ownership, workflow de alto riesgo,
quality plan, auditor independiente, CAS y cierre.

La suite también cubre separación entre salud global y candidato, clasificación de findings, rechazo de
FAIL sin causalidad directa, destino obligatorio y relaciones bidireccionales antes del cierre.

La regresión L5 verifica perfil obligatorio, claim read-only, rechazo de actividad sin autorización,
autorización limitada y vigente, follow-up únicamente hacia una unit L5 y retest idéntico después del PASS
independiente del auditor.

Quality Plan V2 añade regresiones para timestamps/duración, determinismo, CSS/auth, política adicional del
Auditor, presupuesto, capas DAG, recursos mutables, servidor compartido, cache/revalidación, duplicados,
receipts mal formados, métricas, Debugger único e idempotencia histórica.

Antes de publicar se debe probar Node 20/22/24 en Linux y Windows. Docker sólo es un entorno de prueba;
no es dependencia del producto.
