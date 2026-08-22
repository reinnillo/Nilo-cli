# Piloto VPS — service_n8n

```text
PRODUCT: portable-project-harness 1.0.1
HOST: ssh.reinnillo.com (hostname reinnillo)
REPOSITORY: /home/alex/homelab/reinnillo/service_n8n
REMOTE: reinnillo/reinnillo-service-n8n
BRANCH: codex/install-project-harness
COMMIT: c65a4595978913f0481334827c7d1676a9ee6a25
DATE: 2026-08-22
```

## Resultado

- Baseline previo: `main` limpio, sincronizado con origin, sin `docs/`, sin `AGENTS.md` y sin `.harness/`.
- Dry-run: 45 creaciones, cero escrituras comprobadas.
- Apply: 36 documentos Markdown más nueve archivos de integración/estado/schema/manifest.
- Segundo montaje: cero creaciones y 45 preservados.
- `doctor`: todos los checks PASS con Node 22.22.1 y Git 2.53.0.
- `validate`: PASS, 36 documentos, cero work-items.
- Rollback preview: 44 archivos generados removibles y manifest como eliminación final; cero archivos
  modificados a preservar.
- Alcance Git: sólo `.harness/**`, `AGENTS.md` y `docs/**`; ningún archivo de aplicación, workflow,
  Docker, requirements, metadata o entorno fue versionado/modificado.
- Rama remota y working tree: SHA idéntico y árbol limpio.

## Inventario para expansión

El host expuso 11 repositorios de trabajo relevantes. No se debe instalar en lote todavía.

### Wave 1 — candidatos limpios sin docs

- `service_nilo`
- `service_portfolio`
- `web`

Aplicar uno por uno: baseline, dry-run, rama propia, apply, doctor, validate, idempotencia, rollback
preview y revisión de diff antes de push.

### Wave 2 — reconciliación previa

- `service_renn`: limpio, pero ya contiene documentación y es consumidor previsto del producto.
- `service_audit`: limpio, con `docs/` y `AGENTS.md`; puede contener un harness anterior. Requiere
  inventario de contratos antes de crear `.harness/docs`.

### No tocar hasta limpiar o decidir migración

- `homelab/reinnillo`: 10 cambios locales.
- `db`: 2 cambios locales.
- `service_media`: 1 cambio local.
- `service_payments`: 1 cambio local.
- `variaqr`: 13 cambios locales y harness propio activo; necesita migración de compatibilidad, no init.

## Regla de rollout

El PASS del piloto autoriza evidencia, no un despliegue masivo. Cada repositorio conserva su propio
manifest, docs root y commit. Un fallo, árbol sucio, documentación previa o harness existente detiene
esa instalación sin afectar a las demás.
