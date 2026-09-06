---
$schema: "../schema/work-item.schema.json"
schema_version: "1.3.0"
id: "REFRESH-AUDIT-HARNESS-REINNILLO"
goal: "Reaplicar la actualización de Harness en audit con el launcher global actualizado, validarla y publicar sólo los cambios de Harness"
status: "READY"
risk: "high"
read_set: ["remote/ssh.reinnillo.com/home/alex/products/audit/**"]
write_set: ["remote/ssh.reinnillo.com/home/alex/products/audit/.harness/**"]
acceptance: ["Cambios previos se preservan y sólo .harness se confirma/pushea","Upgrade y validate pasan en audit"]
tests: ["project-harness upgrade --project . --apply","project-harness validate --project .","git diff --check"]
relations: []
assigned_role: "harness-maintainer"
depends_on: []
security: null
human_gate: null
created_at: "2026-09-01T19:31:42.211Z"
updated_at: "2026-09-01T19:31:42.212Z"
initiative_id: "UNASSIGNED"
initiative_title: "Trabajo sin clasificación"
phase_id: "UNASSIGNED"
phase_title: "Sin fase asignada"
session_id: "UNASSIGNED"
session_title: "Sin sesión asignada"
block_id: "UNASSIGNED"
block_title: "Sin bloque asignado"
unit_title: "Reaplicar la actualización de Harness en audit con el launcher global actualizado, validarla y publicar sólo los cambios de Harness"
title: "Reaplicar la actualización de Harness en audit con el launcher global actualizado, validarla y publicar sólo los cambios de Harness"
source_schema: "1.3.0"
migrated_from: ".harness/queue/REFRESH-AUDIT-HARNESS-REINNILLO.json"
migrated_at: "2026-09-01T19:31:42.212Z"
source_sha256: "dcb2d9807c5a4b60184279128c2636307cd740b42bdaf6caf4b461018d3d677a"
---

Generado por project-harness upgrade; no editar como fuente operativa.
