# Project Harness — estado

```text
DOC-ID: DOC-STATUS
STATUS: CURRENT
OWNER: Project Harness
LAST-VERIFIED: 2026-09-11
```

## Estado publicado

- El último release publicado es `v2.9.0`, con tag y GitHub Release sobre
  `3adfa6ca9e7023dfb51cf6132ec10a15afd7c3a6`; `origin/main` apunta al mismo commit.
- El release adjunta `portable-project-harness-2.9.0.tgz` (238585 bytes) y
  `portable-project-harness-2.9.0.tgz.sha256` (101 bytes). SHA-256 del tarball:
  `d2094c251bae11301a1254e390a62b31fb1ead06b517d69fe3dc14a69cd9aa8c`, idéntico en el tarball local, en
  el descargado del release y en el `.sha256` publicado.
- Publicado el `2026-09-11T22:34:32Z` por `reinnillo`; no es draft ni prerelease. Evidencia verificada en
  `.harness/runtime/release-verification/v2.9.0.json`.
- La versión `2.9.0` coincide en `package.json`, ambas entradas de `package-lock.json` y
  `src/version.mjs`.
- El push del tag se ejecutó por carril gobernado. El push de `main` y el GitHub Release los ejecutó el
  propietario con su CLI autenticada, fuera del carril gobernado (issue [#27](https://github.com/reinnillo-labs/HARNESS/issues/27)
  y [#28](https://github.com/reinnillo-labs/HARNESS/issues/28)).
- `v2.8.3`, `v2.8.2` y `v2.8.1` son históricos e inmutables. Esta documentación no modifica esos tags ni sus assets.

## Candidato actual no publicado

- `v2.10.0` migra el `schema_version` de las units abiertas en `upgrade`, expone `work:definition-report` para
  clasificar la conformidad de cada unit sin modificarlas, y añade señales de sobredimensión en `work:add` que
  avisan de write-set desproporcionado o aceptaciones multi-entregable (advisory, nunca blocking). Actualiza la
  versión local en `package.json`, ambas entradas de `package-lock.json` y `src/version.mjs`. Los tests crecen
  a 278/278 PASS.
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
