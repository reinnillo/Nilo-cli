---
$schema: "../schema/work-item.schema.json"
schema_version: "1.3.0"
id: "DEPLOY-2.0.2-SERVER"
goal: "Actualizar el launcher Project Harness del usuario alex en ssh.reinnillo.com desde el checkout 8dbf01b"
status: "AWAITING_AUDIT"
risk: "high"
read_set: ["remote/ssh.reinnillo.com/home/alex/.local/lib/node_modules/portable-project-harness/**","remote/ssh.reinnillo.com/home/alex/HARNESS/**"]
write_set: ["remote/ssh.reinnillo.com/home/alex/.local/bin/project-harness","remote/ssh.reinnillo.com/home/alex/.local/lib/node_modules/portable-project-harness/**"]
acceptance: ["El launcher /home/alex/.local/bin/project-harness reporta Project Harness 2.0.2","La ayuda del launcher corresponde a Project Harness 2.0.2"]
tests: ["/home/alex/.local/bin/project-harness --version","/home/alex/.local/bin/project-harness --help"]
relations: []
assigned_role: "developer"
depends_on: []
security: null
human_gate: null
created_at: "2026-08-31T20:34:22.615Z"
updated_at: "2026-08-31T20:36:09.427Z"
initiative_id: "UNASSIGNED"
initiative_title: "Trabajo sin clasificación"
phase_id: "UNASSIGNED"
phase_title: "Sin fase asignada"
session_id: "UNASSIGNED"
session_title: "Sin sesión asignada"
block_id: "UNASSIGNED"
block_title: "Sin bloque asignado"
unit_title: "Actualizar el launcher Project Harness del usuario alex en ssh.reinnillo.com desde el checkout 8dbf01b"
title: "Actualizar el launcher Project Harness del usuario alex en ssh.reinnillo.com desde el checkout 8dbf01b"
source_schema: "1.3.0"
migrated_from: ".harness/queue/DEPLOY-2.0.2-SERVER.json"
migrated_at: "2026-08-31T20:36:09.427Z"
source_sha256: "a35a347105f10ebcc7721b09c6d4ea482a001f49e36e81999e6372b69731f858"
---

Generado por project-harness upgrade; no editar como fuente operativa.
