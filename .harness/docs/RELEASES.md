# Project Harness — releases

```text
DOC-ID: DOC-RELEASES
STATUS: ACTIVE
OWNER: Project Harness
LAST-VERIFIED: 2026-08-30
```

- Release actual: `v2.0.0`, commit de release documentado en Git y artefacto adjunto con SHA-256.
- Los cambios identificados documentalmente como 1.6.0–1.9.0 existen en `main` pero no tienen tags remotos.
- No se crearán tags retroactivos sin evidencia inequívoca de cada corte.
- El canal GitHub Release es el canal verificable inicial. La publicación en npm es independiente y exige
  autenticación del propietario; nunca se declara publicada si el registro no la confirma.

Antes de publicar, `package.json`, CLI, manifest, schemas, tarball y tag deben coincidir. La matriz CI cubre
Windows/Linux con Node 20/22/24. Si GitHub no inicia jobs por facturación, el release debe registrar el
bloqueo y conservar la evidencia local; no se presenta como un PASS remoto.
