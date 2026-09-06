---
$schema: "../schema/work-item.schema.json"
schema_version: "1.3.0"
id: "DELETE-MERGED-PATCH-BRANCH"
goal: "Eliminar la rama patch 2.0.2 ya integrada en main, local y remota"
status: "READY"
risk: "medium"
read_set: [".git/**"]
write_set: [".git/**"]
acceptance: ["Sólo se elimina fix/patch-2.0.2-docker-quality-and-version tras confirmar integración"]
tests: ["git branch --merged main"]
relations: []
assigned_role: "developer"
depends_on: []
security: null
human_gate: null
created_at: "2026-09-02T18:14:37.226Z"
updated_at: "2026-09-02T18:14:37.227Z"
initiative_id: "UNASSIGNED"
initiative_title: "Trabajo sin clasificación"
phase_id: "UNASSIGNED"
phase_title: "Sin fase asignada"
session_id: "UNASSIGNED"
session_title: "Sin sesión asignada"
block_id: "UNASSIGNED"
block_title: "Sin bloque asignado"
unit_title: "Eliminar la rama patch 2.0.2 ya integrada en main, local y remota"
title: "Eliminar la rama patch 2.0.2 ya integrada en main, local y remota"
source_schema: "1.3.0"
migrated_from: ".harness/queue/DELETE-MERGED-PATCH-BRANCH.json"
migrated_at: "2026-09-02T18:14:37.227Z"
source_sha256: "2161c6fb1b5253e6b30d4d25cb4ef169638fd60b04392b07ad67dfeeecd7eee3"
---

Generado por project-harness upgrade; no editar como fuente operativa.
