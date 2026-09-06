---
$schema: "../schema/work-item.schema.json"
schema_version: "1.3.0"
id: "GLOBAL-INITIATIVES-MIGRATION"
goal: "Convertir iniciativas en una migración global versionada e idempotente del Harness, no una operación local por proyecto"
status: "READY"
risk: "critical"
read_set: ["src/**","templates/**","test/**"]
write_set: [".harness/schema/**","README.md","src/**","templates/**","test/**"]
acceptance: ["upgrade --apply genera workspace de iniciativas desde snapshot estable sin crear units de control","La migración es verificable, idempotente y reversible"]
tests: ["npm test","git diff --check"]
relations: []
assigned_role: "harness-maintainer"
depends_on: []
security: null
human_gate: null
created_at: "2026-09-04T22:55:59.057Z"
updated_at: "2026-09-04T22:55:59.061Z"
initiative_id: "UNASSIGNED"
initiative_title: "Trabajo sin clasificación"
phase_id: "UNASSIGNED"
phase_title: "Sin fase asignada"
session_id: "UNASSIGNED"
session_title: "Sin sesión asignada"
block_id: "UNASSIGNED"
block_title: "Sin bloque asignado"
unit_title: "Convertir iniciativas en una migración global versionada e idempotente del Harness, no una operación local por proyecto"
title: "Convertir iniciativas en una migración global versionada e idempotente del Harness, no una operación local por proyecto"
source_schema: "1.3.0"
migrated_from: ".harness/queue/GLOBAL-INITIATIVES-MIGRATION.json"
migrated_at: "2026-09-04T22:55:59.061Z"
source_sha256: "35a1cfbdda5c6732166dbb430e39a393e63035d5451c0c9a3953f1933137058c"
---

Generado por project-harness upgrade; no editar como fuente operativa.
