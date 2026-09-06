---
$schema: "../schema/work-item.schema.json"
schema_version: "1.3.0"
id: "HIERARCHICAL-WORK-PLAN"
goal: "Añadir plan de trabajo JSON jerárquico con fases, sesiones, bloques y units; cada nivel con título y estado derivado"
status: "READY"
risk: "high"
read_set: ["src/**","templates/**","test/**"]
write_set: [".harness/schema/**","src/**","templates/**","test/**"]
acceptance: ["Cada nivel tiene id, title y status","Estados padre se derivan de hijos sin perder compatibilidad con units existentes"]
tests: ["npm test","git diff --check"]
relations: []
assigned_role: "developer"
depends_on: []
security: null
human_gate: null
created_at: "2026-09-04T04:19:10.334Z"
updated_at: "2026-09-04T04:19:10.335Z"
initiative_id: "UNASSIGNED"
initiative_title: "Trabajo sin clasificación"
phase_id: "UNASSIGNED"
phase_title: "Sin fase asignada"
session_id: "UNASSIGNED"
session_title: "Sin sesión asignada"
block_id: "UNASSIGNED"
block_title: "Sin bloque asignado"
unit_title: "Añadir plan de trabajo JSON jerárquico con fases, sesiones, bloques y units; cada nivel con título y estado derivado"
title: "Añadir plan de trabajo JSON jerárquico con fases, sesiones, bloques y units; cada nivel con título y estado derivado"
source_schema: "1.3.0"
migrated_from: ".harness/queue/HIERARCHICAL-WORK-PLAN.json"
migrated_at: "2026-09-04T04:19:10.335Z"
source_sha256: "0cb4a8ada8718c57c765072a5bf44b602ced361d87aacaec4f65ce153db70529"
---

Generado por project-harness upgrade; no editar como fuente operativa.
