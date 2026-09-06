---
$schema: "../schema/work-item.schema.json"
schema_version: "1.3.0"
id: "UPDATE-AUDIT-SERVER"
goal: "Actualizar el checkout Git del proyecto audit en ssh.reinnillo.com preservando cambios existentes"
status: "READY"
risk: "high"
read_set: ["remote/ssh.reinnillo.com/home/alex/**"]
write_set: ["remote/ssh.reinnillo.com/home/alex/AUDIT/**","remote/ssh.reinnillo.com/home/alex/audit/**"]
acceptance: ["El checkout audit queda actualizado desde origin mediante fast-forward","No se sobrescriben cambios locales existentes"]
tests: ["git status --short --branch","git rev-parse HEAD"]
relations: []
assigned_role: "developer"
depends_on: []
security: null
human_gate: null
created_at: "2026-08-31T20:52:24.255Z"
updated_at: "2026-08-31T20:56:04.898Z"
initiative_id: "UNASSIGNED"
initiative_title: "Trabajo sin clasificación"
phase_id: "UNASSIGNED"
phase_title: "Sin fase asignada"
session_id: "UNASSIGNED"
session_title: "Sin sesión asignada"
block_id: "UNASSIGNED"
block_title: "Sin bloque asignado"
unit_title: "Actualizar el checkout Git del proyecto audit en ssh.reinnillo.com preservando cambios existentes"
title: "Actualizar el checkout Git del proyecto audit en ssh.reinnillo.com preservando cambios existentes"
source_schema: "1.3.0"
migrated_from: ".harness/queue/UPDATE-AUDIT-SERVER.json"
migrated_at: "2026-08-31T20:56:04.898Z"
source_sha256: "0493fec2cd4ef9d9459269e109a85de3601bb4298846b194476884c8c6312fd7"
---

Generado por project-harness upgrade; no editar como fuente operativa.
