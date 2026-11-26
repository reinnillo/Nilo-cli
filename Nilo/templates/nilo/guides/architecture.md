# Guía: la arquitectura que elige el propietario

Cada app del proyecto (cada directorio con su manifiesto) puede tener una arquitectura elegida por el propietario, y el
ecosistema entero también. Lo que él elige queda en un contrato (`.Nilo/architecture/`) que manda sobre cualquier
unit, prompt o decisión de un agente.

## Cómo se pregunta

1. `next` trae `architecture_question` mientras haya apps sin contrato y el propietario esté en la sesión.
2. La sesión corre `nilo architecture:propose --session-id ID`. Nilo detecta, sin modelo, cómo está organizada hoy
   cada app y escribe su pregunta en el Human-Gate del proyecto. La recomendada va primero y «Fijar la actual» está
   siempre. Cada opción dice qué cambia, qué herramienta la exigirá y qué queda registrado como existente.
3. La sesión se lo pregunta en el lote del Human-Gate (`nilo human-gate:list`). La pregunta no retiene nada: sin
   contrato la app trabaja como hoy.
4. Con la respuesta, la sesión corre `nilo architecture:apply --session-id ID`. Sin respuesta del propietario, o
   en una sesión desatendida, se niega (`ARCHITECTURE-OWNER-REQUIRED`).

`nilo architecture:show [--app DIR]` dice qué contrato tiene cada app.

## Lo que no hace nadie más que el propietario

Ningún agente escribe ni cambia el contrato. `decision:record` y `work:update` no lo tocan, y el gate de escritura
deniega `.Nilo/architecture/`. Una tarea que contradice el contrato se escala; no se resuelve rompiéndolo.
