---
$schema: "../schema/work-item.schema.json"
schema_version: "1.3.0"
id: "CONSOLIDATE-REINNILLO-INSTRUCTIONS"
goal: "Inventariar instrucciones externas en /home/alex, conservar conocimiento relevante en Harness y eliminar sólo archivos redundantes confirmados"
status: "READY"
risk: "critical"
read_set: ["remote/ssh.reinnillo.com/home/alex/**"]
write_set: ["remote/ssh.reinnillo.com/home/alex/**/.harness/**"]
acceptance: ["Se inventarían AGENTS.md, CLAUDE.md y archivos de instrucciones sin borrar durante descubrimiento","La eliminación posterior sólo afecta una lista exacta revisada"]
tests: ["find /home/alex -type f"]
relations: []
assigned_role: "harness-maintainer"
depends_on: []
security: null
human_gate: null
created_at: "2026-09-01T20:03:10.413Z"
updated_at: "2026-09-01T20:03:10.414Z"
initiative_id: "UNASSIGNED"
initiative_title: "Trabajo sin clasificación"
phase_id: "UNASSIGNED"
phase_title: "Sin fase asignada"
session_id: "UNASSIGNED"
session_title: "Sin sesión asignada"
block_id: "UNASSIGNED"
block_title: "Sin bloque asignado"
unit_title: "Inventariar instrucciones externas en /home/alex, conservar conocimiento relevante en Harness y eliminar sólo archivos redundantes confirmados"
title: "Inventariar instrucciones externas en /home/alex, conservar conocimiento relevante en Harness y eliminar sólo archivos redundantes confirmados"
source_schema: "1.3.0"
migrated_from: ".harness/queue/CONSOLIDATE-REINNILLO-INSTRUCTIONS.json"
migrated_at: "2026-09-01T20:03:10.414Z"
source_sha256: "899126ec73c259f5efcc49ab3639b4b8404eb209fc91c043436296b40f0b1e14"
---

Generado por project-harness upgrade; no editar como fuente operativa.
