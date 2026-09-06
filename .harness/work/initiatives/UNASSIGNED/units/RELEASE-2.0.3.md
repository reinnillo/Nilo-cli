---
$schema: "../schema/work-item.schema.json"
schema_version: "1.3.0"
id: "RELEASE-2.0.3"
goal: "Publicar Project Harness v2.0.3 que distribuye la ejecución sin gate de runner"
status: "READY"
risk: "critical"
read_set: ["README.md","package.json","src/**","test/**"]
write_set: ["README.md","package.json","src/**","test/**"]
acceptance: ["La versión distribuible es 2.0.3 y contiene el commit 2b196cb","Tag y release se publican sin sobrescribir versiones existentes"]
tests: ["npm test","npm pack --dry-run","git diff --check"]
relations: []
assigned_role: "harness-maintainer"
depends_on: []
security: null
human_gate: null
created_at: "2026-09-02T16:10:13.484Z"
updated_at: "2026-09-02T16:10:13.485Z"
initiative_id: "UNASSIGNED"
initiative_title: "Trabajo sin clasificación"
phase_id: "UNASSIGNED"
phase_title: "Sin fase asignada"
session_id: "UNASSIGNED"
session_title: "Sin sesión asignada"
block_id: "UNASSIGNED"
block_title: "Sin bloque asignado"
unit_title: "Publicar Project Harness v2.0.3 que distribuye la ejecución sin gate de runner"
title: "Publicar Project Harness v2.0.3 que distribuye la ejecución sin gate de runner"
source_schema: "1.3.0"
migrated_from: ".harness/queue/RELEASE-2.0.3.json"
migrated_at: "2026-09-02T16:10:13.485Z"
source_sha256: "3c3cdfaab5dcd05ac2a5e63f63f274a8db7ce1e681d82bf4f48f436512de01da"
---

Generado por project-harness upgrade; no editar como fuente operativa.
