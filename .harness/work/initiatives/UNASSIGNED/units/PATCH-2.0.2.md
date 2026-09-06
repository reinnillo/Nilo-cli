---
$schema: "../schema/work-item.schema.json"
schema_version: "1.3.0"
id: "PATCH-2.0.2"
goal: "Certificar ejecuciones de calidad con runner Docker opcional que demuestre red denegada y corregir el binding claim/aprobación y receipts audit FAIL"
status: "AWAITING_AUDIT"
risk: "critical"
read_set: [".harness/config.json",".harness/schema","src/agents.mjs","src/audit.mjs","src/cli.mjs","src/execution.mjs","src/findings.mjs","src/install.mjs","src/migrations.mjs","src/quality-executor.mjs"]
write_set: [".harness/config.json",".harness/docs",".harness/manifest.json",".harness/queue/PATCH-2.0.2.json",".harness/schema","README.md","src/agents.mjs","src/audit.mjs","src/cli.mjs","src/execution.mjs","src/findings.mjs","src/install.mjs","src/migrations.mjs","src/quality-executor.mjs","src/storage.mjs","src/validate.mjs","src/version.mjs","package.json","templates","test"]
acceptance: ["Docker es un runner opcional, explícitamente configurado y su ausencia mantiene ejecución fail-closed","Las operaciones de red deny se ejecutan sin shell, con --network none y un recibo que prueba el runner e imagen fijados","Los metadatos runtime generados por claim no invalidan una aprobación del mismo commit candidato, sin excluir cambios de producto","Un audit FAIL o BLOCKED emite recibo verificable con evidencia de Quality Run fallido; un audit PASS sigue exigiendo Quality Run PASS","Configuración, schema, CLI, migración idempotente, manifest, plantillas, documentación y pruebas se mantienen coherentes","La versión 2.0.2, tag, tarball, checksum y documentación se publican sólo tras Quality Plan, aprobación y auditoría PASS"]
tests: ["npm test","npm pack --dry-run","git diff --check","node --test test/security-boundary.test.mjs","project-harness upgrade --project .","project-harness upgrade --project . --apply","project-harness upgrade:verify --backup <backup>"]
relations: []
assigned_role: "developer"
depends_on: []
security: null
human_gate: null
created_at: "2026-08-31T16:06:04.629Z"
updated_at: "2026-08-31T20:28:23.996Z"
initiative_id: "UNASSIGNED"
initiative_title: "Trabajo sin clasificación"
phase_id: "UNASSIGNED"
phase_title: "Sin fase asignada"
session_id: "UNASSIGNED"
session_title: "Sin sesión asignada"
block_id: "UNASSIGNED"
block_title: "Sin bloque asignado"
unit_title: "Certificar ejecuciones de calidad con runner Docker opcional que demuestre red denegada y corregir el binding claim/aprobación y receipts audit FAIL"
title: "Certificar ejecuciones de calidad con runner Docker opcional que demuestre red denegada y corregir el binding claim/aprobación y receipts audit FAIL"
source_schema: "1.3.0"
migrated_from: ".harness/queue/PATCH-2.0.2.json"
migrated_at: "2026-08-31T20:28:23.996Z"
source_sha256: "fe9336ede058dca6b34efd65696bcd87001204f501779fef1238ce5e8bc6575b"
---

Generado por project-harness upgrade; no editar como fuente operativa.
