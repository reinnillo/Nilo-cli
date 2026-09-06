---
$schema: "../schema/work-item.schema.json"
schema_version: "1.3.0"
id: "DISCOVER-RRHH-ITRESOLVE"
goal: "Localizar el checkout RRHH en itresolve y verificar su estado Git y versión de Project Harness sin modificar el servidor"
status: "READY"
risk: "medium"
read_set: ["remote/itresolve/**"]
write_set: []
acceptance: ["Se identifica la ruta absoluta del checkout RRHH","Se reportan rama, HEAD, remoto y estado Git sin modificar archivos","Se reporta la versión global y la versión disponible en el proyecto, sin aplicar upgrade"]
tests: ["git status --short --branch","git rev-parse HEAD","project-harness --version"]
relations: []
assigned_role: "harness-maintainer"
depends_on: []
security: null
human_gate: null
created_at: "2026-09-01T06:44:10.805Z"
updated_at: "2026-09-01T06:44:10.806Z"
initiative_id: "UNASSIGNED"
initiative_title: "Trabajo sin clasificación"
phase_id: "UNASSIGNED"
phase_title: "Sin fase asignada"
session_id: "UNASSIGNED"
session_title: "Sin sesión asignada"
block_id: "UNASSIGNED"
block_title: "Sin bloque asignado"
unit_title: "Localizar el checkout RRHH en itresolve y verificar su estado Git y versión de Project Harness sin modificar el servidor"
title: "Localizar el checkout RRHH en itresolve y verificar su estado Git y versión de Project Harness sin modificar el servidor"
source_schema: "1.3.0"
migrated_from: ".harness/queue/DISCOVER-RRHH-ITRESOLVE.json"
migrated_at: "2026-09-01T06:44:10.806Z"
source_sha256: "c74f8419f1656ea4b12523dcd8ec6acfba010842b09eff4570192e336cd6e1f0"
---

Generado por project-harness upgrade; no editar como fuente operativa.
