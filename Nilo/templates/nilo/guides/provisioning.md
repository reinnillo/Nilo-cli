# Guía: dónde corren las pruebas y el runner Docker

- Las pruebas corren en el host por defecto (`execution.isolation: host`): sin red ni entorno heredado pedidos,
  pero nada lo verifica, y el registro de la ejecución lo dice. No hace falta Docker ni imagen.
- El aislamiento con Docker es un perfil del proyecto y lo decide el propietario: `nilo isolation docker --apply`
  escribe el modo y aprovisiona Docker y la imagen del runner desde la toolchain del proyecto (versión de Node de
  `.nvmrc`, `engines` o el host; gestor de `packageManager`; Python si lo hay). Puede tardar minutos: lánzalo en
  segundo plano. `nilo isolation host --apply` vuelve al host y conserva la configuración del runner.
- No cambies el modo ni reconfigures el runner para que una prueba pase. Con `isolation: host`,
  `quality:runner:configure` y `tools:ensure` se rechazan (`ISOLATION-HOST`).
- Con `isolation: docker`:
  - `nilo tools:status` dice qué hay en la máquina y qué registró la última provisión.
  - Lo que el sistema operativo reserva a una persona (la ventana de administrador, la contraseña de `sudo`, un
    reinicio) queda PENDING y entra como pregunta en el Human-Gate de las initiatives que auditan. Cuando el
    propietario responda "Instalar ahora", vuelve a lanzar `nilo tools:ensure runner --apply` mientras está presente.
  - `ISOLATION-RUNNER-UNAVAILABLE` o `DOCKER-LOCAL-PINNED-IMAGE-UNAVAILABLE` en `code:block:audit` o `quality:run` no
    son fallos de la unit: falta el runner o su imagen. `nilo tools:ensure runner --apply` la rehace (o vuelve a
    descargar una imagen por ámbito ya pineada) y se repite el comando.
  - `RUNNER-EXECUTABLE-MISSING` en una unit de otro directorio con otra toolchain (p. ej. Python en un monorepo
    Node) se resuelve dando a ese directorio su propia imagen:
    `nilo quality:runner:configure --image REFERENCIA --path RUTA --apply`, sin cambiar la del proyecto.
  - Una prueba que necesita el host (p. ej. Docker real) la declara el planner en el contrato de la unit:
    `code_unit.acceptance.runner: host`.
