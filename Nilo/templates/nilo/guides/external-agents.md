# Guía: agentes de otro proveedor

Tus subagentes son de tu proveedor (`delegation:add`). Si en la máquina hay instalada la CLI de otro (Claude,
Codex, Gemini), puedes encargarle una tarea concreta en la que es mejor: por ejemplo, imágenes y trabajo visual a
Codex, o leer muchos documentos a la vez a Gemini. Usa la cuenta del propietario en ese proveedor, así que sólo con
su permiso, y ese permiso vale para una initiative.

- `nilo external:list --session-id ID --initiative ID` dice cuáles hay instaladas (se observa, no se supone), su
  versión, en qué es buena cada una, cuál es la tuya (no es externa) y si el propietario ya dio permiso en esa
  initiative.
- Encarga con `nilo external:run --session-id ID --initiative ID --provider PROVEEDOR --task-file FICHERO`
  (redacta la tarea en `.Nilo/work/drafts/`; `--task TEXTO` si es corta). Sin `--write` sólo lee y responde; con
  `--write` deja lo que produce en el `out/` de su run. `--timeout-min` lo detiene (30 por defecto).
- La primera vez en la initiative falla con `EXTERNAL-CONSENT-PENDING` y Nilo añade la pregunta a su Human-Gate. No
  retiene ninguna unit: el resto del flujo sigue. Pregúntala en cuanto el propietario esté, como cualquier otra
  (`nilo human-gate:list`, guía `human-gate`), y vuelve a lanzar el run. Si ya sabes al planificar que usarás otro
  proveedor, lánzalo entonces para que la pregunta vaya en el mismo lote. «No autorizar» vale para toda la
  initiative: haz la tarea con tus subagentes. Otra initiative vuelve a pedirlo.
- La tarea es concreta y se basta sola: el agente externo no conoce Nilo ni tu conversación. Di qué entregar y en
  qué forma. Recibe la marca que le dice que no es el orchestrator; los hooks de orquestación no actúan en él.
- Lo que devuelve (su último mensaje y los ficheros de `out/`) es un insumo, no una entrega: llevarlo al proyecto es
  trabajo de una unit, con su claim, su reserva y su auditoría. No lo copies desde la sesión.
- Codex confina con su sandbox, y Nilo comprueba que ese sandbox arranca en la máquina (`external:list` lo dice en
  `confinement` y `confinement_check`). Si no arranca, `external:run` no lo lanza (`EXTERNAL-CONFINEMENT-UNAVAILABLE`)
  ni pregunta al propietario: arreglarlo es de quien administra la máquina; mientras, usa otro proveedor o tus
  subagentes. Claude y Gemini sólo reciben la instrucción: con `--write`, revisa que no cambiaron nada fuera de `out/`.
- Lee siempre `last_message`: es su informe. `COMPLETED` dice que la CLI terminó, no que la tarea saliera, y el
  mensaje puede decir que no pudo. Un `--write` que termina sin dejar nada en `out/` es `EMPTY`. Si sale `EMPTY`,
  `FAILED` o `TIMED_OUT`, lee `why`, `stderr_tail` y `last_message`; no lo repitas en bucle. Una CLI que no está
  instalada no se pide al propietario (`EXTERNAL-AGENT-UNAVAILABLE`).
