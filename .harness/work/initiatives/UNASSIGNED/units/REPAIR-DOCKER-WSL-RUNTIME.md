---
$schema: "../schema/work-item.schema.json"
schema_version: "1.3.0"
id: "REPAIR-DOCKER-WSL-RUNTIME"
goal: "Restaurar el runtime Docker/WSL necesario para ejecuciones aisladas de Project Harness sin borrar datos de Docker"
status: "READY"
risk: "high"
read_set: ["local-system/Docker/**","local-system/WSL/**"]
write_set: ["local-system/Docker/**","local-system/WSL/**"]
acceptance: ["WSL queda actualizado y Docker Desktop puede iniciar sin bucles de fallo","No se ejecuta reset, clean, purge ni factory reset de Docker"]
tests: ["wsl --status","docker version"]
relations: []
assigned_role: "developer"
depends_on: []
security: null
human_gate: null
created_at: "2026-09-01T07:35:14.136Z"
updated_at: "2026-09-01T07:35:14.137Z"
initiative_id: "UNASSIGNED"
initiative_title: "Trabajo sin clasificación"
phase_id: "UNASSIGNED"
phase_title: "Sin fase asignada"
session_id: "UNASSIGNED"
session_title: "Sin sesión asignada"
block_id: "UNASSIGNED"
block_title: "Sin bloque asignado"
unit_title: "Restaurar el runtime Docker/WSL necesario para ejecuciones aisladas de Project Harness sin borrar datos de Docker"
title: "Restaurar el runtime Docker/WSL necesario para ejecuciones aisladas de Project Harness sin borrar datos de Docker"
source_schema: "1.3.0"
migrated_from: ".harness/queue/REPAIR-DOCKER-WSL-RUNTIME.json"
migrated_at: "2026-09-01T07:35:14.137Z"
source_sha256: "34dda8d263b4ac91fa320205d3e0a3c81f25f45953f442684172cfc9c67a5bd9"
---

Generado por project-harness upgrade; no editar como fuente operativa.
