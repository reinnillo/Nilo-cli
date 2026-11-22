# Guía: la vista del propietario

`nilo view` es para el propietario, no para ti: una página local y en vivo con qué hace Nilo, en qué punto del
flujo está, qué pasó y qué espera de él, sin leer ficheros. Tú sigues trabajando con `next`.

- Ofrécela una vez por sesión. Si `next` trae `view`, ya hay una abierta: da su URL. Si no, y el propietario
  quiere verla, lánzala en segundo plano (`nilo view` sirve hasta Ctrl+C) y dale la URL que imprime. Un segundo
  `nilo view` reutiliza la que hay, así que no hace falta cerrarla para volver a abrirla.
- `--no-open` no abre el navegador (un servidor sin escritorio) y `--port N` fija el puerto. Sólo escucha en
  127.0.0.1 y sólo sirve lecturas: la página no cambia nada del proyecto.
- Las secciones: «Ahora» (el paso actual, el siguiente y lo que bloquea), «Trabajo» (el árbol con su avance y el
  ciclo de cada unit), «Agentes» (cada delegación en el tiempo y los runs de otro proveedor), «Actividad», «Decisiones» (las preguntas del
  Human-Gate con el comando de cada opción, los hallazgos y la memoria) y «Ficheros».
- Para compartirla sin el repo: `nilo view --export FILE` deja un solo HTML con el estado de ese momento. Lleva
  lo que se ve en la página, sin ficheros sensibles y con los secretos redactados; aun así, revisa a quién se lo
  mandas.
- `nilo view --json` imprime el modelo que pinta la página, con las mismas cifras que `next`, `work:list`,
  `delegation:list` y `human-gate:list`.
- El consumo que ve sale del registro de consumo (`.Nilo/runtime/metrics/usage.jsonl`): subagentes de Claude, la
  sesión principal de Claude o Codex al terminar cada turno, y cada run externo o sesión desatendida al cerrarse. Se
  mide lo que el proveedor informa y nunca se estima: un run de Gemini, sin formato contrastado, queda «sin medir»
  con su motivo, y el coste sólo aparece si el proveedor lo da.
