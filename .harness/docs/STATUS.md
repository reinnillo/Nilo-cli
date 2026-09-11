# Project Harness — estado

```text
DOC-ID: DOC-STATUS
STATUS: CURRENT
OWNER: Project Harness
LAST-VERIFIED: 2026-09-11
```

## Estado publicado

- El último release publicado es `v2.8.2`, con tag y GitHub Release sobre
  `6430b67e7e316545cf2b766caa7c73687a191654`; `main` apunta al mismo commit.
- El release adjunta `portable-project-harness-2.8.2.tgz` (242471 bytes) y
  `portable-project-harness-2.8.2.tgz.sha256`. SHA-256 del tarball:
  `38ef1c85385a84d55a715232736a53b82da3b5ef361125a4a0178c801a652089`.
- La versión `2.8.2` coincide en `package.json`, ambas entradas de `package-lock.json` y
  `src/version.mjs`.
- `v2.8.1` es histórico e inmutable. Esta documentación no modifica ese tag ni sus assets.

## Candidato actual no publicado

- `v2.8.3` alinea el README de distribución y la documentación canónica con el estado verificable de
  `v2.8.2`; actualiza la versión local en `package.json`, ambas entradas de `package-lock.json` y
  `src/version.mjs`.
- El candidato aún no tiene tag, GitHub Release ni assets remotos. No se declara publicado hasta completar
  esas tres verificaciones sobre el commit exacto que se envíe a `main`.

## Contratos vigentes

- El feedback [#24](https://github.com/reinnillo-labs/HARNESS/issues/24) quedó incorporado por el PR
  [#25](https://github.com/reinnillo-labs/HARNESS/pull/25), merge `765bec7`. El carril local aprobado
  `--allow-unisolated-local` permite `quality:run` sin Docker ni broker, con recibo explícito
  `network_enforced: false` / `UNVERIFIED`.
- Ese recibo no prueba aislamiento y no habilita operaciones sensibles ni de release; ambas siguen
  requiriendo autoridad externa y aprobación exacta.
- `validate --scope integrity` es la comprobación atribuible a un candidato. `--scope global-health`
  conserva el diagnóstico global y no reemplaza la evidencia de integridad.
- La capa `code:*` persiste un flujo developer → auditor → debugger con unit de código, alcance,
  contrato, rondas y evidencia estructurada.

## Límites conocidos

- La publicación en npm está fuera de alcance; un GitHub Release no equivale a publicación en npm.
- La salud global puede reflejar deuda histórica ajena al candidato. Debe registrarse como tal, sin
  presentarla como fallo directo de un release.

El historial de cambios y candidatos anteriores permanece en [CHANGELOG.md](CHANGELOG.md) y
[RELEASES.md](RELEASES.md); no constituye el estado actual.
