# Project Harness — estado

```text
DOC-ID: DOC-STATUS
STATUS: CURRENT
OWNER: Project Harness
LAST-VERIFIED: 2026-09-12
```

## Estado publicado

- `v2.10.2` está preparado localmente como candidato de patch, sin tag, GitHub Release ni assets remotos.
  Incluye units de código persistidas obligatorias, rechazo de entrada legacy/externa y atribución de cada
  ronda a claim y delegación `DISPATCHED` del rol correspondiente. Hasta publicar ese corte, `v2.10.1` sigue
  siendo el último release verificable para consumidores.

- El último release publicado es `v2.10.1`, con tag y GitHub Release sobre
  `bd034935ce8ac0c5f0183923f1c5fa5d8b599d45`; no es draft ni prerelease.
- El release adjunta `portable-project-harness-2.10.1.tgz` (242730 bytes) y
  `portable-project-harness-2.10.1.tgz.sha256` (102 bytes). SHA-256 del tarball:
  `ac0b914ccff28ec9cb95b3be91131a3060543100c58abebe8f7981ebac4ee3ba`, idéntico en el tarball remoto y
  en el `.sha256` publicado.
- La versión `2.10.1` coincide en `package.json`, ambas entradas de `package-lock.json` y
  `src/version.mjs`. Incorpora [#29](https://github.com/reinnillo-labs/HARNESS/issues/29): `quality:run`
  deduplica operaciones idénticas por corrida y reutiliza el resultado por categoría sin serializar
  operaciones distintas.
- `v2.10.0` es histórico e inmutable, con tag y GitHub Release sobre
  `f8aef2a2999426fd521f390fdb9eaef4ae948f52`; `origin/main` está un commit por delante
  (`2d1208e08657435668d420bc321c90f7120a4112`, cierre de la unit). El tag y el GitHub Release apuntan al commit auditado exacto.
- El release adjunta `portable-project-harness-2.10.0.tgz` (241341 bytes) y
  `portable-project-harness-2.10.0.tgz.sha256` (102 bytes). SHA-256 del tarball:
  `ad6698405482be27a85098bd306d417d2385daf54b79cf183d97969ef0a41192`, idéntico en el tarball local, en
  el descargado del release y en el `.sha256` publicado.
- Publicado el `2026-09-12T03:54:33Z` por `reinnillo`; no es draft ni prerelease. Evidencia verificada en
  `.harness/runtime/release-verification/v2.10.0.json`.
- El push del tag se ejecutó por carril gobernado. El push de `main` y el GitHub Release los ejecutó el
  propietario con su CLI autenticada, fuera del carril gobernado (issue [#27](https://github.com/reinnillo-labs/HARNESS/issues/27)
  y [#28](https://github.com/reinnillo-labs/HARNESS/issues/28)).
- `v2.9.0`, `v2.8.3`, `v2.8.2` y `v2.8.1` son históricos e inmutables. Esta documentación no modifica sus tags ni assets.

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
  contrato, rondas y evidencia estructurada. El candidato `v2.10.2` inicia sólo desde la Unit persistida y
  exige claim/delegación activa antes de cada transición.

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
