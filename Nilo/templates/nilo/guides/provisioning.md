# Guía: el runner aislado y lo que Nilo instala

- La certificación corre en el runner aislado (Docker, sin red ni credenciales, workspace de sólo lectura).
  Si el proyecto no lo tiene, no se pregunta a nadie: `nilo tools:ensure runner --apply` instala Docker si falta,
  lo arranca, construye la imagen desde la toolchain del proyecto (versión de Node de `.nvmrc`, `engines` o el
  host; gestor de `packageManager`; Python si lo hay) y la registra. Puede tardar minutos: lánzalo en segundo
  plano y sigue con otro trabajo.
- `nilo tools:status` dice qué hay en la máquina y qué registró la última provisión.
- Lo que el sistema operativo reserva a una persona (la ventana de administrador, la contraseña de `sudo`, un
  reinicio) queda PENDING y entra como pregunta en el Human-Gate de las initiatives que certifican. Sólo retiene
  su auditoría: el desarrollo sigue. Cuando el propietario responda "Instalar ahora", vuelve a lanzar
  `nilo tools:ensure runner --apply` mientras está presente; la ventana del sistema la acepta él.
- `RUNNER-PROVISION-REQUIRED` en `code:run:audit` o `quality:run` no es un fallo de la unit: falta el runner.
  `DOCKER-LOCAL-PINNED-IMAGE-UNAVAILABLE` tampoco: la imagen desapareció del host. Las dos se arreglan con
  `nilo tools:ensure runner --apply`, que la rehace (o vuelve a descargar una imagen por ámbito ya pineada) y
  repite el comando.
- `RUNNER-EXECUTABLE-MISSING` en una unit de otro directorio con otra toolchain (p. ej. Python en un monorepo
  Node) se resuelve dando a ese directorio su propia imagen: el architect la decide y se registra con
  `nilo quality:runner:configure --image REFERENCIA --path RUTA --apply`, sin cambiar la del proyecto.
- No edites `.Nilo/config.json` para rodear el runner, ni lo saltes. Fuera de él sólo certifica una unit cuyo
  contrato declara el carril de host (`code_unit.acceptance.runner: host` con `host_reason`), y eso lo decide el planner.
