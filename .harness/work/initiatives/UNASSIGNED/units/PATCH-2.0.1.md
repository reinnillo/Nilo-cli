---
$schema: "../schema/work-item.schema.json"
schema_version: "1.3.0"
id: "PATCH-2.0.1"
goal: "Publicar Project Harness 2.0.1 corrigiendo replay de aprobaciones, containment de rollback, límites de storage y deadlock de roles de auditoría"
status: "BLOCKED"
risk: "critical"
read_set: [".harness/**","src/**","templates/**","test/**"]
write_set: [".harness/**","README.md","package.json","src/**","templates/**","test/**"]
acceptance: ["Una aprobación queda reservada antes de ejecutar y nunca puede reusarse tras resultado incierto","Rollback sólo puede leer backups y escribir targets contenidos en autoridades permitidas","Storage limita registros, proyectos, directorios, bytes y tiempo por ejecución con backpressure trazable","assigned_role no bloquea auditor, security retest u orchestrator en sus fases","Version, tag, tarball, checksum y documentación publican 2.0.1 sin sobrescribir 2.0.0"]
tests: ["npm test","npm pack --dry-run","git diff --check"]
relations: []
assigned_role: "developer"
depends_on: []
security: null
human_gate: null
created_at: "2026-08-30T22:30:15.427Z"
updated_at: "2026-08-31T15:34:58.543Z"
initiative_id: "UNASSIGNED"
initiative_title: "Trabajo sin clasificación"
phase_id: "UNASSIGNED"
phase_title: "Sin fase asignada"
session_id: "UNASSIGNED"
session_title: "Sin sesión asignada"
block_id: "UNASSIGNED"
block_title: "Sin bloque asignado"
unit_title: "Publicar Project Harness 2.0.1 corrigiendo replay de aprobaciones, containment de rollback, límites de storage y deadlock de roles de auditoría"
title: "Publicar Project Harness 2.0.1 corrigiendo replay de aprobaciones, containment de rollback, límites de storage y deadlock de roles de auditoría"
source_schema: "1.3.0"
migrated_from: ".harness/queue/PATCH-2.0.1.json"
migrated_at: "2026-08-31T15:34:58.543Z"
source_sha256: "83eb3d4d282ea426b1b1e17f8d43267ad0ad48985f34a0f7acbe4315ca1ad055"
---

Generado por project-harness upgrade; no editar como fuente operativa.
