---
$schema: "../schema/work-item.schema.json"
schema_version: "1.3.0"
id: "REMOVE-CONNECTOR-EXPIRY-GATE"
goal: "Eliminar el bloqueo por expiración de conector para ejecuciones autorizadas y conservarlo como advertencia registrada"
status: "READY"
risk: "high"
read_set: ["src/connectors.mjs","src/execution.mjs","test/**"]
write_set: ["src/connectors.mjs","src/execution.mjs","test/**"]
acceptance: ["Un conector aprobado previamente no bloquea por expiración","El recibo registra expiración como warning"]
tests: ["npm test","git diff --check"]
relations: []
assigned_role: "developer"
depends_on: []
security: null
human_gate: null
created_at: "2026-09-02T16:11:33.597Z"
updated_at: "2026-09-02T16:11:33.597Z"
initiative_id: "UNASSIGNED"
initiative_title: "Trabajo sin clasificación"
phase_id: "UNASSIGNED"
phase_title: "Sin fase asignada"
session_id: "UNASSIGNED"
session_title: "Sin sesión asignada"
block_id: "UNASSIGNED"
block_title: "Sin bloque asignado"
unit_title: "Eliminar el bloqueo por expiración de conector para ejecuciones autorizadas y conservarlo como advertencia registrada"
title: "Eliminar el bloqueo por expiración de conector para ejecuciones autorizadas y conservarlo como advertencia registrada"
source_schema: "1.3.0"
migrated_from: ".harness/queue/REMOVE-CONNECTOR-EXPIRY-GATE.json"
migrated_at: "2026-09-02T16:11:33.597Z"
source_sha256: "6a35c60cee2286ab7b0dc95c738ccc0e0523fd6d39527d28c38158f2da863d0f"
---

Generado por project-harness upgrade; no editar como fuente operativa.
