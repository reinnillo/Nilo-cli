# Project Harness — estado

```text
DOC-ID: DOC-STATUS
STATUS: CURRENT
OWNER: Project Harness
LAST-VERIFIED: 2026-09-13
```

## Estado publicado

- El último release publicado es `v2.10.4`, con tag y GitHub Release sobre `a26be76`; no es draft ni
  prerelease. `work-plan.json` pasa a ser un manifiesto de ids de iniciativa; el árbol curado vive en
  `queue/<id>/initiative.json`, que deja de regenerarse en cada build del índice y pasa a ser autoritativo.
- El release adjunta `portable-project-harness-2.10.4.tgz` (207736 bytes) y su `.sha256`. SHA-256:
  `e6dc8f91417633ed877097379e0e6e8dd4a3edf93b04439b974e7bd5e76ee72e`.
- `v2.10.3` es histórico e inmutable, con tag y GitHub Release sobre `53a8e80`. Refuerza la frontera
  productor → consumidor del artefacto distribuido. Este documento no reflejaba ese release hasta la
  publicación de `v2.10.4` porque su commit no siguió la convención `release: X` habitual.
- `v2.10.2` es histórico e inmutable, con tag y GitHub Release sobre `66c4a8e`. Incluye Units de código
  persistidas obligatorias, rechazo de entrada legacy/externa y atribución de cada ronda a claim y
  delegación `DISPATCHED` del rol correspondiente.
- El release adjunta `portable-project-harness-2.10.2.tgz` (247416 bytes) y su `.sha256`. SHA-256:
  `27b6d47a89e1cba767baf35033dd298cfc56ab25811b01a422b2a5a36042218e`.
- La versión `2.10.2` coincide en `package.json`, ambas entradas de `package-lock.json` y
  `src/version.mjs`. También contiene [#29](https://github.com/reinnillo-labs/HARNESS/issues/29):
  `quality:run` deduplica operaciones idénticas por corrida.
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
  contrato, rondas y evidencia estructurada. `v2.10.2` inicia sólo desde la Unit persistida y
  exige claim/delegación activa antes de cada transición.
- `requireRoundActor` (`src/code-run.mjs`) compara el claim contra el `assigned_role` real de la
  unit, no contra el rol de la fase actual; el mismo claim persiste durante todo el ciclo y la
  identidad/autorización por fase la garantiza la delegación (`agent_id`+`to_role`+`DISPATCHED`).
  Corrige el bug que impedía siempre completar `code:run:audit`/`code:run:debug` (2026-09-14).
- `src/claims.mjs` (`allowedRole`) sigue teniendo el mismo patrón de bug sin corregir para units con
  `assigned_role: auditor` planeadas para verificación pura: no pueden reclamarse desde `READY`
  (ver `FB-20260914-2c730590`). Cerrarlas hoy exige verificación y evidencia directa del
  orquestador, documentada explícitamente, en vez del ciclo claim→history normal.
- El propietario decidió (2026-09-14) que el próximo release del Harness será **3.0.0**, no 2.10.5:
  el trabajo de la sesión `HARNESS-NEXT-UPGRADE` (status API, dashboard, instalador, fix de
  `code:run`) se considera mayor que un parche, y previsiblemente incluirá el renombrado de marca
  (`HUPGRADE-BRAND-SYSTEM`/`HUPGRADE-BRAND-MIGRATION`, bloqueadas por `human_gate` en espera del
  nombre final — ver `.harness/docs/BRAND_DISCOVERY.md` y `BRAND_DISCOVERY_2.md`). La unit
  `HUPGRADE-DISTRIBUTION-BOUNDARY-RELEASE-2.10.3` quedó obsoleta (2.10.3 y 2.10.4 ya publicados) y
  su retiro/redirección a 3.0.0 queda pendiente hasta que se decida el nombre.
- El propietario eligió (2026-09-14) el nombre final: **Nilo**. Paquete npm `nilo-cli` (verificado
  libre; `nilo` suelto está ocupado por un paquete real y activo de inyección de dependencias).
  Repo GitHub `reinnillo-labs/nilo` o `reinnillo-labs/nilo-cli` (ambos libres bajo el org actual;
  el usuario/org `nilo` global ya existe, irrelevante porque el proyecto vive bajo `reinnillo-labs`).
  Desbloquea `HUPGRADE-BRAND-SYSTEM` y, tras él, `HUPGRADE-BRAND-MIGRATION`.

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
