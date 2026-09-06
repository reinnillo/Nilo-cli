---
$schema: "../schema/work-item.schema.json"
schema_version: "1.3.0"
id: "UPDATE-AUDIT-PRODUCT-SERVER"
goal: "Actualizar /home/alex/products/audit desde origin preservando 16 commits locales y cambios no confirmados"
status: "AWAITING_AUDIT"
risk: "critical"
read_set: ["remote/ssh.reinnillo.com/home/alex/products/audit/**"]
write_set: ["remote/ssh.reinnillo.com/home/alex/products/audit/**"]
acceptance: ["Se preservan todos los commits y cambios locales existentes","Se integra origin/main sólo mediante una operación no destructiva compatible con la divergencia observada"]
tests: ["git status --short --branch","git rev-list --left-right --count HEAD...origin/main"]
relations: []
assigned_role: "developer"
depends_on: []
security: null
human_gate: null
created_at: "2026-08-31T20:56:02.161Z"
updated_at: "2026-08-31T20:58:56.963Z"
initiative_id: "UNASSIGNED"
initiative_title: "Trabajo sin clasificación"
phase_id: "UNASSIGNED"
phase_title: "Sin fase asignada"
session_id: "UNASSIGNED"
session_title: "Sin sesión asignada"
block_id: "UNASSIGNED"
block_title: "Sin bloque asignado"
unit_title: "Actualizar /home/alex/products/audit desde origin preservando 16 commits locales y cambios no confirmados"
title: "Actualizar /home/alex/products/audit desde origin preservando 16 commits locales y cambios no confirmados"
source_schema: "1.3.0"
migrated_from: ".harness/queue/UPDATE-AUDIT-PRODUCT-SERVER.json"
migrated_at: "2026-08-31T20:58:56.963Z"
source_sha256: "b26efb37bc1f4c33118b800d469e178effe96566fe8bac8d4d30bbff367560ee"
---

Generado por project-harness upgrade; no editar como fuente operativa.
