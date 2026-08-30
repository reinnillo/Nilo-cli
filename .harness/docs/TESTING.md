# Project Harness — pruebas canónicas

```text
DOC-ID: DOC-TESTING
STATUS: ACTIVE
OWNER: Project Harness
LAST-VERIFIED: 2026-08-30
```

Gates obligatorios:

```text
npm test
npm pack --dry-run
git diff --check
```

La regresión 2.0 cubre payloads LogJack, contenido disfrazado de runbook, ausencia de texto crudo en
contexto, asignación de confianza, aprobaciones exactas, expiración, tampering, replay, shell=false,
entorno mínimo, fallo cerrado de red, override explícito, drift de connectors y outputs no confiables.

Las migraciones se prueban desde config 1.5, 1.6 y 1.7, en standalone y ecosystem: preview sin escritura,
backup con hashes, corrupción, apply, manifest, segundo apply no-op y rollback.

Antes de publicar: Node 20/22/24 en Windows y Linux. La matriz CI es evidencia complementaria; el producto
no depende de CI, Docker ni un proveedor.
