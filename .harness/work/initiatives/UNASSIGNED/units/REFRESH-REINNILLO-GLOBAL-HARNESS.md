---
$schema: "../schema/work-item.schema.json"
schema_version: "1.3.0"
id: "REFRESH-REINNILLO-GLOBAL-HARNESS"
goal: "Actualizar el checkout y launcher global de Project Harness en ssh.reinnillo.com al main que incluye ejecución sin gate de runner"
status: "READY"
risk: "high"
read_set: ["remote/ssh.reinnillo.com/home/alex/.local/**","remote/ssh.reinnillo.com/home/alex/HARNESS/**"]
write_set: ["remote/ssh.reinnillo.com/home/alex/.local/bin/project-harness","remote/ssh.reinnillo.com/home/alex/.local/lib/node_modules/portable-project-harness/**","remote/ssh.reinnillo.com/home/alex/HARNESS/**"]
acceptance: ["El checkout remoto queda en origin/main mediante fast-forward sin sobrescribir cambios","El launcher global ejecuta el código actualizado"]
tests: ["/home/alex/.local/bin/project-harness --version","/home/alex/.local/bin/project-harness --help"]
relations: []
assigned_role: "developer"
depends_on: []
security: null
human_gate: null
created_at: "2026-09-01T19:29:47.740Z"
updated_at: "2026-09-01T19:29:47.741Z"
initiative_id: "UNASSIGNED"
initiative_title: "Trabajo sin clasificación"
phase_id: "UNASSIGNED"
phase_title: "Sin fase asignada"
session_id: "UNASSIGNED"
session_title: "Sin sesión asignada"
block_id: "UNASSIGNED"
block_title: "Sin bloque asignado"
unit_title: "Actualizar el checkout y launcher global de Project Harness en ssh.reinnillo.com al main que incluye ejecución sin gate de runner"
title: "Actualizar el checkout y launcher global de Project Harness en ssh.reinnillo.com al main que incluye ejecución sin gate de runner"
source_schema: "1.3.0"
migrated_from: ".harness/queue/REFRESH-REINNILLO-GLOBAL-HARNESS.json"
migrated_at: "2026-09-01T19:29:47.741Z"
source_sha256: "875dbca8c348f3e9b175c0c67bbc48b7afe15fcc5c81f9bafa25afe2c7b29efd"
---

Generado por project-harness upgrade; no editar como fuente operativa.
