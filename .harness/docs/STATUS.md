# Project Harness — estado

```text
DOC-ID: DOC-STATUS
STATUS: CURRENT
OWNER: Project Harness
LAST-VERIFIED: 2026-09-11
```

## Estado publicado

- El último release publicado es `v2.8.3`, con tag y GitHub Release sobre
  `028e4269f5d2dfd4f002e9bd31d453339c659934`; `origin/main` apunta al mismo commit.
- El release adjunta `portable-project-harness-2.8.3.tgz` (234724 bytes) y
  `portable-project-harness-2.8.3.tgz.sha256` (101 bytes). SHA-256 del tarball:
  `f31be34a75e1a814f96a3d19b00b249c826fc3fb7159cf9faf0b86ebb3881e4e`, idéntico en el tarball local, en
  el descargado del release y en el `.sha256` publicado.
- Publicado el `2026-09-11T17:38:30Z` por `reinnillo`; no es draft ni prerelease. Evidencia verificada en
  `.harness/runtime/release-verification/v2.8.3.json`.
- La versión `2.8.3` coincide en `package.json`, ambas entradas de `package-lock.json` y
  `src/version.mjs`.
- El push del tag se ejecutó por carril gobernado, con recibo
  `.harness/runtime/execution/runs/762ccfc7-b859-4cc2-aeb2-8427c5629d7d.json`. El push de `main` y el
  GitHub Release los ejecutó el propietario con su CLI autenticada, fuera del carril gobernado.
- `v2.8.2` y `v2.8.1` son históricos e inmutables. Esta documentación no modifica esos tags ni sus assets.

## Candidato actual no publicado

- `v2.9.0` enlaza el modelo y el nivel de razonamiento al rol: cada rol declara su *tier* agnóstico del
  proveedor, cada proveedor mapea sus modelos a esos tiers, y `delegation:add` exige coherencia con
  `DELEGATION-MODEL-MISMATCH` si no la hay. Actualiza la versión local en `package.json`, ambas entradas
  de `package-lock.json` y `src/version.mjs`. Cambia `model_policy` de `recommendation-only` a
  `profile-binding` y retira `CODEX_SOL_RESEARCH_ROLES`.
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
- El carril gobernado no cubre hoy el release completo. Ninguna clase de ejecución modela el push de rama
  (feedback `FB-20260911-d0b2698f`) y `gh` no puede autenticarse bajo el entorno saneado de la clase
  `release` (feedback `FB-20260911-db437fea`, recibo del fallo
  `.harness/runtime/execution/runs/55d717e6-e677-4b3b-a34e-265676766321.json`). Esos dos pasos los
  ejecuta el propietario; no se describen como ejecución gobernada.
- La salud global puede reflejar deuda histórica ajena al candidato. Debe registrarse como tal, sin
  presentarla como fallo directo de un release.

El historial de cambios y candidatos anteriores permanece en [CHANGELOG.md](CHANGELOG.md) y
[RELEASES.md](RELEASES.md); no constituye el estado actual.
