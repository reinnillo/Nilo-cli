# Project Harness — versiones y distribución

```text
DOC-ID: DOC-RELEASES
STATUS: ACTIVE
OWNER: Project Harness
LAST-VERIFIED: 2026-09-13
```

## Candidato local 2.10.3

- `v2.10.3` es un candidato local pendiente de commit, tag y publicación.
- Refuerza la frontera productor → consumidor: el artefacto no distribuye rutas,
  credenciales ni comandos hacia el repositorio productor.
- Su tarball y checksum se generan y verifican localmente antes de cualquier
  publicación. Esta entrada no afirma un release remoto.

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
