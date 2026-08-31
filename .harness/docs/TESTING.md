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

Estos gates están declarados también en `quality.validations` de `.harness/config.json`, junto con
`security-boundary`, `harness-validate` y `roles-doctor`. Para esta unidad `critical`, `quality:plan`
debe seleccionar los seis como `required` y devolver `READY`. Un catálogo vacío se trata como
`CONFIGURATION_REQUIRED`; nunca equivale a una aprobación implícita.

La regresión 2.0 cubre payloads LogJack, contenido disfrazado de runbook, ausencia de texto crudo en
contexto, asignación de confianza, aprobaciones exactas, expiración, tampering, replay, shell=false,
entorno mínimo, fallo cerrado de red, override explícito, drift de connectors y outputs no confiables.

Las migraciones se prueban desde config 1.5, 1.6 y 1.7, en standalone y ecosystem: preview sin escritura,
backup con hashes, corrupción, apply, manifest, segundo apply no-op y rollback.

La regresión 2.0.1 reproduce caída después de `RESERVED`/`EXECUTING`, replay posterior, manifests rehasheados
con traversal, binding del backup a otro proyecto, backpressure de storage y transición de roles entre fases.
También verifica que drift `UNRELATED-EVIDENCE` sea warning en API, validate y auditoría, mientras
`DIRECT-CANDIDATE`/`RELATED-FOLLOW-UP` siguen bloqueando, y que `assignedRole: developer` no impida el retest L5.
El lifecycle DIRECT reproduce OPEN → audit FAIL → corrección → retest auditor exacto → RESOLVED → audit
PASS/cierre; preserva el body histórico, degrada sólo su drift posterior a warning y rechaza drift de
resolución. Claims expirados deben restaurar el estado previo antes de aceptar un nuevo claim.

Antes de publicar: Node 20/22/24 en Windows y Linux. La matriz CI es evidencia complementaria; el producto
no depende de CI, Docker ni un proveedor.
