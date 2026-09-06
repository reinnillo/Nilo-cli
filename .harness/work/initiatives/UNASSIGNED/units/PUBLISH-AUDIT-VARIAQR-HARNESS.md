---
$schema: "../schema/work-item.schema.json"
schema_version: "1.3.0"
id: "PUBLISH-AUDIT-VARIAQR-HARNESS"
goal: "Comitear y pushear las actualizaciones verificadas de Project Harness en audit y variaqr"
status: "READY"
risk: "critical"
read_set: ["remote/ssh.reinnillo.com/home/alex/products/audit/**","remote/ssh.reinnillo.com/home/alex/products/variaqr/**"]
write_set: ["remote/ssh.reinnillo.com/home/alex/products/audit/**","remote/ssh.reinnillo.com/home/alex/products/variaqr/**"]
acceptance: ["Sólo se incluyen cambios de Harness previamente verificados","Cada commit queda empujado al remoto configurado sin sobrescribir historial"]
tests: ["git diff --check","git status --short --branch"]
relations: []
assigned_role: "developer"
depends_on: []
security: null
human_gate: null
created_at: "2026-09-01T06:17:18.502Z"
updated_at: "2026-09-01T06:25:50.280Z"
initiative_id: "UNASSIGNED"
initiative_title: "Trabajo sin clasificación"
phase_id: "UNASSIGNED"
phase_title: "Sin fase asignada"
session_id: "UNASSIGNED"
session_title: "Sin sesión asignada"
block_id: "UNASSIGNED"
block_title: "Sin bloque asignado"
unit_title: "Comitear y pushear las actualizaciones verificadas de Project Harness en audit y variaqr"
title: "Comitear y pushear las actualizaciones verificadas de Project Harness en audit y variaqr"
source_schema: "1.3.0"
migrated_from: ".harness/queue/PUBLISH-AUDIT-VARIAQR-HARNESS.json"
migrated_at: "2026-09-01T06:25:50.280Z"
source_sha256: "d1f8075acc289dc5e17487a3b44d67ef96785bb247c4efee72f5bdef1f122786"
---

Generado por project-harness upgrade; no editar como fuente operativa.
