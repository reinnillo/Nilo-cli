# Project Harness — releases

```text
DOC-ID: DOC-RELEASES
STATUS: ACTIVE
OWNER: Project Harness
LAST-VERIFIED: 2026-08-30
```

- Último tag verificable: `v1.5.1`.
- Los cambios identificados documentalmente como 1.6.0–1.9.0 existen en `main` pero no tienen tags remotos.
- No se crearán tags retroactivos sin evidencia inequívoca de cada corte.
- Próximo candidato: `v2.0.0`, pendiente de suite, diff, revisión humana, commit y autorización de publicación.

Antes de publicar, `package.json`, CLI, manifest, schemas, tarball y tag deben coincidir. La CI prueba
Windows/Linux con Node 20/22/24. Tag, push y publicación requieren autorización separada.
