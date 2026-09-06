---
$schema: "../schema/work-item.schema.json"
schema_version: "1.3.0"
id: "PRESERVE-AND-REFRESH-VARIAQR-HARNESS"
goal: "Preservar íntegramente el trabajo existente de variaqr y actualizar completamente su Harness con el launcher actualizado"
status: "READY"
risk: "critical"
read_set: ["remote/ssh.reinnillo.com/home/alex/products/variaqr/**"]
write_set: ["remote/ssh.reinnillo.com/home/alex/products/variaqr/.git/**","remote/ssh.reinnillo.com/home/alex/products/variaqr/.harness/**"]
acceptance: ["Todos los commits y cambios existentes quedan preservados por una referencia de respaldo antes de actualizar","Harness queda actualizado, validado y publicado sin sobrescribir historial"]
tests: ["git status --short --branch","project-harness upgrade --project . --apply","project-harness validate --project .","git diff --check"]
relations: []
assigned_role: "harness-maintainer"
depends_on: []
security: null
human_gate: null
created_at: "2026-09-01T19:39:00.828Z"
updated_at: "2026-09-01T19:39:00.829Z"
initiative_id: "UNASSIGNED"
initiative_title: "Trabajo sin clasificación"
phase_id: "UNASSIGNED"
phase_title: "Sin fase asignada"
session_id: "UNASSIGNED"
session_title: "Sin sesión asignada"
block_id: "UNASSIGNED"
block_title: "Sin bloque asignado"
unit_title: "Preservar íntegramente el trabajo existente de variaqr y actualizar completamente su Harness con el launcher actualizado"
title: "Preservar íntegramente el trabajo existente de variaqr y actualizar completamente su Harness con el launcher actualizado"
source_schema: "1.3.0"
migrated_from: ".harness/queue/PRESERVE-AND-REFRESH-VARIAQR-HARNESS.json"
migrated_at: "2026-09-01T19:39:00.829Z"
source_sha256: "dd7e762a831c12c78054def9c3e40777f8f1e06ffec9b8e92ee251c7bfd21d93"
---

Generado por project-harness upgrade; no editar como fuente operativa.
