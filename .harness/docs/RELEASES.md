# Project Harness — releases

```text
DOC-ID: DOC-RELEASES
STATUS: ACTIVE
OWNER: Project Harness
LAST-VERIFIED: 2026-08-30
```

- Release actual: `v2.0.0`, commit `8b86ed9`, publicado en GitHub con tarball y SHA-256
  `ae96f4f71cef3b3c64275e5585b2d178372e254f6ee10fea9731c558ef3e5886`.
- Candidato preparado: `2.0.1`. No existe tag, tarball publicado ni checksum remoto hasta que el propietario
  autorice el release después de auditoría; nunca se sobrescribe `v2.0.0`.
- Los cambios identificados documentalmente como 1.6.0–1.9.0 existen en `main` pero no tienen tags remotos.
- No se crearán tags retroactivos sin evidencia inequívoca de cada corte.
- El canal GitHub Release es el canal verificable inicial. La publicación en npm es independiente y exige
  autenticación del propietario; nunca se declara publicada si el registro no la confirma.

Antes de publicar, `package.json`, CLI, manifest, schemas, tarball y tag deben coincidir. La matriz CI cubre
Windows/Linux con Node 20/22/24. Si GitHub no inicia jobs por facturación, el release debe registrar el
bloqueo y conservar la evidencia local; no se presenta como un PASS remoto.
