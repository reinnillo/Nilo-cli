---
$schema: "../schema/work-item.schema.json"
schema_version: "1.3.0"
id: "RELEASE-2.0.7-INITIATIVES-BACKUP-FIX"
goal: "Corregir el target duplicado de index.json en la migración de iniciativas y publicar v2.0.7"
status: "READY"
risk: "critical"
read_set: ["package.json","src/version.mjs","src/cli.mjs","src/migrations.mjs","src/work-plan.mjs","test/migrations-2.test.mjs","test/cli-version.test.mjs"]
write_set: ["package.json","src/version.mjs","src/cli.mjs","src/migrations.mjs","test/migrations-2.test.mjs","test/cli-version.test.mjs"]
acceptance: ["En una primera migración donde .harness/work/work-plan.json no existe, planUpgrade genera exactamente un target para .harness/work/index.json y no lanza 'backup target duplicado'.","El index.json que se escribirá proviene de buildInitiativesWorkspace y conserva el esquema canónico de iniciativas, no el scaffold legado schema_version 1.0.0.","La corrección no altera los demás targets, la creación de backup, rollback ni la idempotencia de upgrade --apply.","package.json y src/version.mjs declaran 2.0.7; project-harness --version imprime exclusivamente `Project Harness 2.0.7` (sin uso, ayuda ni otras líneas) y el tarball/release v2.0.7 contiene la corrección; no se modifica node_modules instalado en servidores como sustituto del release."]
tests: ["node --test test/migrations-2.test.mjs","Añadir o ajustar una prueba de primera migración sin .harness/work/work-plan.json que ejecute planUpgrade y compruebe un único target .harness/work/index.json.","La prueba anterior verifica que el contenido del único index.json corresponde al workspace canónico (schema_version 2.0.0 y mapas initiatives/phases/sessions/blocks/units), no al scaffold 1.0.0.","Añadir test/cli-version.test.mjs que ejecute project-harness --version y compruebe que stdout sea exactamente `Project Harness 2.0.7\\n` y stderr esté vacío.","Ejecutar node --test test/cli-version.test.mjs y comprobar que project-harness --version imprime exclusivamente `Project Harness 2.0.7` antes de etiquetar/publicar.","Ejecutar el conjunto de pruebas de migración afectado, git diff --check y npm pack --dry-run antes de etiquetar/publicar v2.0.7."]
relations: []
assigned_role: "harness-maintainer"
depends_on: []
security: null
human_gate: null
created_at: "2026-09-04T23:52:10.042Z"
updated_at: "2026-09-04T23:59:33.946Z"
initiative_id: "UNASSIGNED"
initiative_title: "Trabajo sin clasificación"
phase_id: "UNASSIGNED"
phase_title: "Sin fase asignada"
session_id: "UNASSIGNED"
session_title: "Sin sesión asignada"
block_id: "UNASSIGNED"
block_title: "Sin bloque asignado"
unit_title: "Corregir el target duplicado de index.json en la migración de iniciativas y publicar v2.0.7"
title: "Corregir el target duplicado de index.json en la migración de iniciativas y publicar v2.0.7"
source_schema: "1.3.0"
migrated_from: ".harness/queue/RELEASE-2.0.7-INITIATIVES-BACKUP-FIX.json"
migrated_at: "2026-09-04T23:59:33.946Z"
source_sha256: "3ffdb1c4d7a27161575772babccb6834da6753d8ac1cff091e046c7d0a92736b"
---

Generado por project-harness upgrade; no editar como fuente operativa.
