---
$schema: "../schema/work-item.schema.json"
schema_version: "1.3.0"
id: "CONSOLIDATE-ACTIVE-REINNILLO-INSTRUCTIONS"
goal: "Instalar Harness donde falte, consolidar instrucciones activas de raíz y retirar sólo los archivos redundantes tras importación verificada"
status: "READY"
risk: "critical"
read_set: ["remote/ssh.reinnillo.com/home/alex/**"]
write_set: ["remote/ssh.reinnillo.com/home/alex/**/.harness/**","remote/ssh.reinnillo.com/home/alex/**/AGENTS.md","remote/ssh.reinnillo.com/home/alex/**/CLAUDE.md"]
acceptance: ["Cada proyecto activo tiene Harness instalado antes de consolidar","Cada archivo eliminado cuenta con copia/importación verificable en Harness"]
tests: ["project-harness doctor --project ."]
relations: []
assigned_role: "developer"
depends_on: []
security: null
human_gate: null
created_at: "2026-09-01T20:27:21.865Z"
updated_at: "2026-09-01T20:27:21.866Z"
initiative_id: "UNASSIGNED"
initiative_title: "Trabajo sin clasificación"
phase_id: "UNASSIGNED"
phase_title: "Sin fase asignada"
session_id: "UNASSIGNED"
session_title: "Sin sesión asignada"
block_id: "UNASSIGNED"
block_title: "Sin bloque asignado"
unit_title: "Instalar Harness donde falte, consolidar instrucciones activas de raíz y retirar sólo los archivos redundantes tras importación verificada"
title: "Instalar Harness donde falte, consolidar instrucciones activas de raíz y retirar sólo los archivos redundantes tras importación verificada"
source_schema: "1.3.0"
migrated_from: ".harness/queue/CONSOLIDATE-ACTIVE-REINNILLO-INSTRUCTIONS.json"
migrated_at: "2026-09-01T20:27:21.866Z"
source_sha256: "e5354d5aacc4cbb46c803f60df823ac48c4f0d16c2ad165f74ce5b1a899eb8e7"
---

Generado por project-harness upgrade; no editar como fuente operativa.
