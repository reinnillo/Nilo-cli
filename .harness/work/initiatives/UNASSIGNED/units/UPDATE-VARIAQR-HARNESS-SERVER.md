---
$schema: "../schema/work-item.schema.json"
schema_version: "1.3.0"
id: "UPDATE-VARIAQR-HARNESS-SERVER"
goal: "Verificar cambios locales y actualizar Project Harness en variaqr sobre ssh.reinnillo.com sin perder trabajo"
status: "AWAITING_AUDIT"
risk: "critical"
read_set: ["remote/ssh.reinnillo.com/home/alex/**"]
write_set: ["remote/ssh.reinnillo.com/home/alex/products/VARIAQR/**","remote/ssh.reinnillo.com/home/alex/products/variaqr/**"]
acceptance: ["Los cambios locales preexistentes de variaqr se preservan","El Harness de variaqr queda actualizado mediante preview, apply y verificación"]
tests: ["git status --short --branch","project-harness validate --project ."]
relations: []
assigned_role: "harness-maintainer"
depends_on: []
security: null
human_gate: null
created_at: "2026-08-31T21:36:31.333Z"
updated_at: "2026-09-01T05:59:29.887Z"
initiative_id: "UNASSIGNED"
initiative_title: "Trabajo sin clasificación"
phase_id: "UNASSIGNED"
phase_title: "Sin fase asignada"
session_id: "UNASSIGNED"
session_title: "Sin sesión asignada"
block_id: "UNASSIGNED"
block_title: "Sin bloque asignado"
unit_title: "Verificar cambios locales y actualizar Project Harness en variaqr sobre ssh.reinnillo.com sin perder trabajo"
title: "Verificar cambios locales y actualizar Project Harness en variaqr sobre ssh.reinnillo.com sin perder trabajo"
source_schema: "1.3.0"
migrated_from: ".harness/queue/UPDATE-VARIAQR-HARNESS-SERVER.json"
migrated_at: "2026-09-01T05:59:29.887Z"
source_sha256: "2150ab30a0099e2da7f6916989f67f64c67b922631a7901da07ba9d4af668fa8"
---

Generado por project-harness upgrade; no editar como fuente operativa.
