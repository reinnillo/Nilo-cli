---
$schema: "../schema/work-item.schema.json"
schema_version: "1.3.0"
id: "RELEASE-2.0.8-PRESERVE-CURATED-INITIATIVES"
goal: "Impedir que upgrade sobrescriba un workspace de iniciativas existente y publicar v2.0.8"
status: "READY"
risk: "critical"
read_set: ["package.json","src/migrations.mjs","src/version.mjs","src/work-plan.mjs","test/migrations-2.test.mjs"]
write_set: ["package.json","src/migrations.mjs","src/version.mjs","test/migrations-2.test.mjs"]
acceptance: ["Si existe .harness/work/initiatives/index.json, upgrade --apply no genera, modifica ni sobrescribe ningun archivo bajo .harness/work/initiatives/.","Si existe cualquier iniciativa previa bajo .harness/work/initiatives/ aunque falte index.json, upgrade --apply no genera, modifica ni sobrescribe ningun archivo de ese workspace.","Un .harness/work/initiatives/UNASSIGNED/initiative.md existente con metadatos curados se preserva byte-a-byte despues de upgrade --apply.","En una primera migracion, sin .harness/work/initiatives/index.json ni iniciativas existentes, upgrade --apply sigue generando el workspace de iniciativas y su index.json."]
tests: ["Agregar prueba de upgrade sobre workspace existente con index.json que compare byte-a-byte todos los archivos de .harness/work/initiatives/ antes y despues, incluyendo UNASSIGNED/initiative.md con metadatos curados.","Agregar prueba de upgrade sobre workspace existente con directorio de iniciativa pero sin index.json que verifique que no se escribe ni sobrescribe ningun archivo bajo .harness/work/initiatives/.","Mantener o agregar prueba de primera migracion sin workspace previo que verifique la creacion de .harness/work/initiatives/index.json y los archivos de iniciativas."]
relations: []
assigned_role: "harness-maintainer"
depends_on: []
security: null
human_gate: null
created_at: "2026-09-05T00:19:17.839Z"
updated_at: "2026-09-05T00:23:08.583Z"
initiative_id: "UNASSIGNED"
initiative_title: "Trabajo sin clasificación"
phase_id: "UNASSIGNED"
phase_title: "Sin fase asignada"
session_id: "UNASSIGNED"
session_title: "Sin sesión asignada"
block_id: "UNASSIGNED"
block_title: "Sin bloque asignado"
unit_title: "Impedir que upgrade sobrescriba un workspace de iniciativas existente y publicar v2.0.8"
title: "Impedir que upgrade sobrescriba un workspace de iniciativas existente y publicar v2.0.8"
source_schema: "1.3.0"
migrated_from: ".harness/queue/RELEASE-2.0.8-PRESERVE-CURATED-INITIATIVES.json"
migrated_at: "2026-09-05T00:23:08.583Z"
source_sha256: "ce23763f20bb6752ef6669be21479af1acaa62dec52fbe0e2bec67e225f2090a"
---

Generado por project-harness upgrade; no editar como fuente operativa.
