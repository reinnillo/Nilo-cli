---
$schema: "../schema/work-item.schema.json"
schema_version: "1.3.0"
id: "REMOVE-NETWORK-RUNNER-GATE"
goal: "Eliminar el bloqueo por falta de runner verificable para que las ejecuciones aprobadas puedan correr sin Docker"
status: "READY"
risk: "high"
read_set: [".harness/config.json","src/cli.mjs","src/execution.mjs","test/**"]
write_set: [".harness/config.json",".harness/docs/**","src/cli.mjs","src/execution.mjs","test/**"]
acceptance: ["Una ejecución aprobada puede correr sin runner Docker verificable","Las aprobaciones de un solo uso, el entorno saneado y los recibos se conservan"]
tests: ["npm test","git diff --check"]
relations: []
assigned_role: "developer"
depends_on: []
security: null
human_gate: null
created_at: "2026-09-01T07:37:39.982Z"
updated_at: "2026-09-01T07:37:39.984Z"
initiative_id: "UNASSIGNED"
initiative_title: "Trabajo sin clasificación"
phase_id: "UNASSIGNED"
phase_title: "Sin fase asignada"
session_id: "UNASSIGNED"
session_title: "Sin sesión asignada"
block_id: "UNASSIGNED"
block_title: "Sin bloque asignado"
unit_title: "Eliminar el bloqueo por falta de runner verificable para que las ejecuciones aprobadas puedan correr sin Docker"
title: "Eliminar el bloqueo por falta de runner verificable para que las ejecuciones aprobadas puedan correr sin Docker"
source_schema: "1.3.0"
migrated_from: ".harness/queue/REMOVE-NETWORK-RUNNER-GATE.json"
migrated_at: "2026-09-01T07:37:39.984Z"
source_sha256: "ec0e2ad21d1221f1230b8dc023be3be494fa9481e732bead22a801b41ba9e21b"
---

Generado por project-harness upgrade; no editar como fuente operativa.
