---
$schema: "../schema/work-item.schema.json"
schema_version: "1.3.0"
id: "RELEASE-2.0.4-UPGRADE-VISIBILITY"
goal: "Mostrar upgrades documentados pendientes en work:list/status con estado READY/BLOCKED/DOCUMENTED y publicar v2.0.4"
status: "AWAITING_AUDIT"
risk: "high"
read_set: ["src/**","templates/**","test/**"]
write_set: ["README.md","package.json","src/**","templates/**","test/**"]
acceptance: ["work:list/status reportan upgrades no implementados sin confundir bloqueados con listos","v2.0.4 publicada"]
tests: ["npm test","npm pack --dry-run","git diff --check"]
relations: []
assigned_role: "developer"
depends_on: []
security: null
human_gate: null
created_at: "2026-09-02T18:42:37.393Z"
updated_at: "2026-09-02T18:50:38.536Z"
initiative_id: "UNASSIGNED"
initiative_title: "Trabajo sin clasificación"
phase_id: "UNASSIGNED"
phase_title: "Sin fase asignada"
session_id: "UNASSIGNED"
session_title: "Sin sesión asignada"
block_id: "UNASSIGNED"
block_title: "Sin bloque asignado"
unit_title: "Mostrar upgrades documentados pendientes en work:list/status con estado READY/BLOCKED/DOCUMENTED y publicar v2.0.4"
title: "Mostrar upgrades documentados pendientes en work:list/status con estado READY/BLOCKED/DOCUMENTED y publicar v2.0.4"
source_schema: "1.3.0"
migrated_from: ".harness/queue/RELEASE-2.0.4-UPGRADE-VISIBILITY.json"
migrated_at: "2026-09-02T18:50:38.536Z"
source_sha256: "94055203440a5a1bb5620a49932dbca3c84a64a127c0cadaddeb42e0e24886ca"
---

Generado por project-harness upgrade; no editar como fuente operativa.
