# Project Harness — versiones y distribución

```text
DOC-ID: DOC-RELEASES
STATUS: ACTIVE
OWNER: Project Harness
LAST-VERIFIED: 2026-09-13
```

## v2.10.4 — publicado

- `v2.10.4` está tageado y con GitHub Release sobre `a26be76`, publicado el
  `2026-09-14T03:02:30Z` por `reinnillo`; no es draft ni prerelease.
- `work-plan.json` pasa a ser un manifiesto de ids de iniciativa; el árbol curado
  (phases/sessions/blocks/units) vive en `queue/<id>/initiative.json`, que deja de
  regenerarse en cada build del índice y pasa a ser autoritativo.
- Assets: `portable-project-harness-2.10.4.tgz` (207736 bytes,
  `e6dc8f91417633ed877097379e0e6e8dd4a3edf93b04439b974e7bd5e76ee72e`) y su `.sha256`.

## v2.10.3 — publicado

- `v2.10.3` está tageado y empujado a `origin` sobre
  `53a8e802e4d6a14b385d2746693af0dd18e26f98`. Refuerza la frontera productor →
  consumidor: el artefacto no distribuye rutas, credenciales ni comandos hacia el
  repositorio productor.
- Nota de mantenimiento: este release no pasó por el commit `release: 2.10.3`
  habitual (el bump de versión y el tarball se incluyeron dentro de
  `fix: enforce consumer distribution boundary`), por eso esta sección y el
  Changelog no lo tenían documentado hasta ahora.

## Contrato de distribución

El artefacto de consumo se mueve únicamente del productor al consumidor. No
incluye remotos del producto, credenciales, material de autenticación, flujos de
automatización del productor ni comandos que permitan publicar cambios hacia el
origen del producto.

El productor es la única autoridad para construir, versionar y distribuir un
artefacto. El consumidor puede instalarlo y reemplazarlo por una versión posterior
que reciba; no obtiene capacidades integradas para cambiar el producto original.
Editar una copia propia en disco sigue siendo posible, pero esa modificación sólo
afecta a esa copia y no crea acceso al producto.

## Verificación del artefacto

Antes de distribuir un artefacto, el productor debe conservar su checksum,
contenido verificable y evidencia de pruebas. Antes de instalarlo, el consumidor
debe comparar el checksum que recibió con el del archivo local.

Las versiones históricas son inmutables. Este documento no contiene instrucciones
operativas para administrar la infraestructura del productor.
