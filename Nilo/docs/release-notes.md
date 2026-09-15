# Notas de release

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
