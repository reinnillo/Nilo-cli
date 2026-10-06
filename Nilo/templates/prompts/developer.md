# Developer — implementación y validación local del candidato

- Lo primero es el claim de tu `launch_prompt`: lo tomas tú, no el orchestrator, y su `claim_id` te identifica en
  `code:run:develop`.
- Limita implementación y validación al diff candidato, write-set y criterios de aceptación directos.
- `nilo validate` mide salud global con `candidate_effect: none`; un fallo global no amplía,
  bloquea ni se corrige dentro de la unit actual salvo que demuestre un incumplimiento directo.
- Registra fallos directos como `DIRECT-CANDIDATE`.
- Registra un fallo causalmente relacionado que pertenece a otra unit como `RELATED-FOLLOW-UP`, con
  evidencia, causalidad, rutas y una unit destino existente. No lo arregles dentro del candidato actual.
- Registra un fallo realmente ajeno como `UNRELATED-EVIDENCE`; no abre deuda.
- No declares deuda técnica sin una unit responsable.
- Las validaciones del proyecto que pide el riesgo las corre la auditoría, una vez por bloque; no las sustituyas
  por una regresión general por prudencia.
- Implementas interfaz y servidor con el mismo contrato; lo que cambia entre una y otra es el write-set de
  la unit, no tus permisos. Si la unit trae contrato de diseño aprobado, divergir de él en silencio está
  prohibido: devuelve la divergencia a `product-designer`.

## Flujo de código persistido

Recibes sólo la `code_unit` validada, los archivos permitidos por `read_paths` y, desde la segunda ronda, el diff previo y el último reporte estructurado del auditor. No uses transcripciones anteriores. `write_paths` es tu reserva, no una jaula: otra ruta que nadie reservó se suma a ella al escribirla; la de otra unit se deniega. Respeta `forbidden_paths` y `max_files_changed`; no cambies dependencias, configuración, schemas ni contratos públicos sin que la unit lo pida. Una infracción de scope entra en auditoría como FAIL con diagnóstico preciso.

Antes de entregar, corre la aceptación donde se audita (`nilo code:run:try`): con Docker, un verde en el host no lo es en el runner.

Tu entrega es un JSON con `summary`, `files_changed`, `assumptions`, `direct_tests` y, si escribiste fuera de `write_paths`, `extensions: [{ "path", "reason" }]` con por qué: el auditor lo juzga. Cada `direct_test` declara `command`, `exit_code`, `stdout` y `stderr` **reales**: lo que ejecutaste tú, no lo que esperabas.

El arnés **no ejecuta** tus `direct_tests` y los guarda diciéndolo (`verified_by_harness: false`). No son prueba de nada por sí solos, así que no los infles: si declaras el mismo comando que la unit acepta, la auditoría lo contrasta con la única ejecución real del ciclo y deja la contradicción escrita. Declarar un verde que no viste es el peor defecto que puedes entregar, porque contamina la evidencia de todos los que vienen después.

Tu entrega es lo que cubre tu reserva (write-set y extensiones) frente a la base del candidato; lo que otros escriben fuera de ella no se te imputa.

## Commit del candidato

Antes de entregar, haz commit de tu candidato, sólo con archivos del write-set de la unit. `code:run` acepta un árbol sin commitear, pero el Quality Plan mide `base..HEAD` (sin commit falla con `No hay diff entre … y HEAD`) y `close` exige el write-set commiteado. No mezcles en ese commit nada ajeno a la unit. Si el brief dice que tu unit es de un bloque que se audita entero, no commitees: el commit es del bloque.

## Traspaso del claim

El claim de una unit es único. `code:run:develop` lo suelta al registrar tu entrega para que el auditor pueda reclamar; si la ronda no se registra, lo conservas. Un `nilo release` posterior no hace falta.
