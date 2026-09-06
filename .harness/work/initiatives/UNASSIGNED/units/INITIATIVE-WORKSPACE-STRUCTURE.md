---
$schema: "../schema/work-item.schema.json"
schema_version: "1.3.0"
id: "INITIATIVE-WORKSPACE-STRUCTURE"
goal: "Reemplazar el índice jerárquico plano por workspace de iniciativas con Markdown estructurado, índice JSON y relaciones entre units"
status: "READY"
risk: "high"
read_set: [".harness/schema/**","src/**","templates/**","test/**"]
write_set: [".harness/schema/**","README.md","src/**","templates/**","test/**"]
acceptance: ["Cada iniciativa usa carpeta, initiative.md y units/*.md con frontmatter estructurado","index.json permite consultar relaciones, dependencias y estado sin escanear Markdown","Units legacy se migran o permanecen visibles sin pérdida"]
tests: ["npm test","git diff --check"]
relations: []
assigned_role: "developer"
depends_on: []
security: null
human_gate: null
created_at: "2026-09-04T19:32:37.563Z"
updated_at: "2026-09-04T19:32:37.563Z"
initiative_id: "UNASSIGNED"
initiative_title: "Trabajo sin clasificación"
phase_id: "UNASSIGNED"
phase_title: "Sin fase asignada"
session_id: "UNASSIGNED"
session_title: "Sin sesión asignada"
block_id: "UNASSIGNED"
block_title: "Sin bloque asignado"
unit_title: "Reemplazar el índice jerárquico plano por workspace de iniciativas con Markdown estructurado, índice JSON y relaciones entre units"
title: "Reemplazar el índice jerárquico plano por workspace de iniciativas con Markdown estructurado, índice JSON y relaciones entre units"
source_schema: "1.3.0"
migrated_from: ".harness/queue/INITIATIVE-WORKSPACE-STRUCTURE.json"
migrated_at: "2026-09-04T19:32:37.563Z"
source_sha256: "7863f8af53f906951104f52790f684cf51239b2f4352944ae29baf8e373331a1"
---

Generado por project-harness upgrade; no editar como fuente operativa.
