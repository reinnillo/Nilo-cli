---
$schema: "../schema/work-item.schema.json"
schema_version: "1.3.0"
id: "UPDATE-AUDIT-HARNESS-2.0.2-SERVER"
goal: "Actualizar Project Harness de /home/alex/products/audit a 2.0.2 preservando commits y cambios locales"
status: "AWAITING_AUDIT"
risk: "critical"
read_set: ["remote/ssh.reinnillo.com/home/alex/products/audit/**"]
write_set: ["remote/ssh.reinnillo.com/home/alex/products/audit/**"]
acceptance: ["Los commits y cambios locales preexistentes de audit se preservan","El Harness de audit queda actualizado mediante preview, apply y verificación"]
tests: ["git status --short --branch","project-harness validate --project ."]
relations: []
assigned_role: "harness-maintainer"
depends_on: []
security: null
human_gate: null
created_at: "2026-09-01T06:12:15.144Z"
updated_at: "2026-09-01T06:14:56.579Z"
initiative_id: "UNASSIGNED"
initiative_title: "Trabajo sin clasificación"
phase_id: "UNASSIGNED"
phase_title: "Sin fase asignada"
session_id: "UNASSIGNED"
session_title: "Sin sesión asignada"
block_id: "UNASSIGNED"
block_title: "Sin bloque asignado"
unit_title: "Actualizar Project Harness de /home/alex/products/audit a 2.0.2 preservando commits y cambios locales"
title: "Actualizar Project Harness de /home/alex/products/audit a 2.0.2 preservando commits y cambios locales"
source_schema: "1.3.0"
migrated_from: ".harness/queue/UPDATE-AUDIT-HARNESS-2.0.2-SERVER.json"
migrated_at: "2026-09-01T06:14:56.579Z"
source_sha256: "f2c7c3592969af5d66dcdb9e6264f11f3eeff56ec67c658a982b5aee6f604637"
---

Generado por project-harness upgrade; no editar como fuente operativa.
