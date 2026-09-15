# Notas de release

## 4.1.2

- Crear units, corregir su riesgo y escribir la jerarquía de trabajo ahora exige
  una delegación activa de `planner`, un claim vigente y un contexto de
  planificación coincidente. Las operaciones sin esa autoridad fallan cerradas.

## 4.1.1

- Se retira el catálogo opcional `/.Nilo/upgrades`: `status` y `work:list` ya
  no lo leen ni muestran upgrades derivados de sus documentos.

## 4.1.0

- Las code units sólo corren desde contratos persistidos; sus entradas CLI no
  contaminan el diff candidato y la auditoría queda ligada al candidato exacto.
- El carril local no aislado exige un grant externo firmado y declara cuando la
  integridad de red no puede verificarse.
- La distribución privada incluye guías de instalación, actualización,
  recuperación, triage de feedback y arquitectura del producto.
- Antes de empaquetar un release, Nilo ahora exige notas actualizadas para toda
  modificación distribuible desde el tag semver anterior.

## 4.0.0

- Distribución privada documentada: instalación desde un tarball verificado,
  actualización separada del estado `.Nilo/` y recuperación con backup.
- Se documentan el recorrido de releases privados, el token de sólo lectura, el
  triage local de feedback y la arquitectura actual del producto.

## Regla para cada release futuro

Toda modificación distribuible debe añadir o actualizar una sección con la
versión exacta de `package.json`. Describe el cambio visible, sus límites y
cualquier paso de instalación, migración, seguridad o recuperación que cambie.
No copies el diff: explica el efecto para quien instala u opera Nilo.

`npm run verify:release-docs` compara el árbol que se va a publicar con el tag
de release anterior. Si detecta código, plantillas, assets, skills, binario o
metadatos de paquete modificados y esta nota no fue actualizada con la versión
actual, falla cerrado. `prepublishOnly` ejecuta esa verificación antes de crear
el tarball.
