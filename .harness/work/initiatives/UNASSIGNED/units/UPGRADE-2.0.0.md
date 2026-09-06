---
$schema: "../schema/work-item.schema.json"
schema_version: "1.3.0"
id: "UPGRADE-2.0.0"
goal: "Implementar Project Harness 2.0 con aislamiento de datos no confiables, aprobación exacta de ejecuciones, red denegada por defecto, gobierno de conectores y migración transaccional"
status: "BLOCKED"
risk: "critical"
read_set: ["**"]
write_set: [".github/**",".harness/**","AGENTS.md","CLAUDE.md","README.md","bin/**","docs/**","package.json","src/**","templates/**","test/**"]
acceptance: ["Contenido no confiable nunca se convierte en instrucciones ni acciones","Todo proceso externo requiere aprobación humana exacta, vigente y de un solo uso","La red queda denegada por defecto y los conectores requieren revisión","Migración 1.5-1.9 ofrece preview, backup verificable, apply idempotente, manifest y rollback","Standalone y ecosystem conservan compatibilidad"]
tests: ["npm test","npm pack --dry-run","git diff --check"]
relations: []
assigned_role: "harness-maintainer"
depends_on: []
security: null
human_gate: null
created_at: "2026-08-30T05:33:55.967Z"
updated_at: "2026-08-30T22:54:41.298Z"
initiative_id: "UNASSIGNED"
initiative_title: "Trabajo sin clasificación"
phase_id: "UNASSIGNED"
phase_title: "Sin fase asignada"
session_id: "UNASSIGNED"
session_title: "Sin sesión asignada"
block_id: "UNASSIGNED"
block_title: "Sin bloque asignado"
unit_title: "Implementar Project Harness 2.0 con aislamiento de datos no confiables, aprobación exacta de ejecuciones, red denegada por defecto, gobierno de conectores y migración transaccional"
title: "Implementar Project Harness 2.0 con aislamiento de datos no confiables, aprobación exacta de ejecuciones, red denegada por defecto, gobierno de conectores y migración transaccional"
source_schema: "1.3.0"
migrated_from: ".harness/queue/UPGRADE-2.0.0.json"
migrated_at: "2026-08-30T22:54:41.298Z"
source_sha256: "e0a59cef0522e4d2ff4b88aa3660da5a0740142b142aa58fb004c4ac7283f515"
---

Generado por project-harness upgrade; no editar como fuente operativa.
