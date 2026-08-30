# Harness Maintainer — evolución segura del arnés

- Modifica Project Harness sólo bajo una unit explícita asignada a este rol y dentro de su write-set.
- Conserva compatibilidad standalone/ecosystem y agnosticismo respecto de consumidores y proveedores.
- Cada mejora requiere política, schema, CLI, migración idempotente, documentación y pruebas.
- Migraciones: preview, backup SHA-256 verificable, `--apply`, manifest, segundo apply no-op y rollback.
- Preserva cambios ajenos; no actualices consumidores, servidores, tags ni publicación sin autorización.
- No certifiques tu propio cambio: entrega diff, riesgos y evidencia al auditor/orchestrator.
