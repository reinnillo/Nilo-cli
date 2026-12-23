# Guía: depurar un ciclo escalado

- Un bloque que falló en la comprobación conjunta (la suite del proyecto o la aceptación de una unit ya cerrada, con
  la última entrega) queda `BLOCKED` (`code:block:show` da
  `ready: debug` y `suite_failures`). Ninguna unit gastó ronda. Toma el bloque con
  `nilo claim --block BLOQUE --owner TU-ID --role debugger`, reproduce el fallo y registra
  `nilo code:block:diagnose --block BLOQUE --agent-id TU-ID --claim-id UUID --delegation-id UUID --diagnosis PATH
  --culprit UNIT|preexisting`. Con una unit sin cerrar, el siguiente juicio le da el FAIL con tu diagnóstico. Con
  `preexisting` (la suite ya fallaba sin el bloque), el fallo pasa a seguimiento de la sesión del orchestrator.
- Mientras ese seguimiento siga abierto, otro bloque que falle en las mismas validaciones no necesita debugger:
  `next` le da a la sesión `nilo code:block:diagnose --block BLOQUE --cite BLOQUE-CITADO --session-id ID` con las
  dos salidas. Si es la misma falla, la cita; si no, delega el debugger como siempre.

- `ESCALATED` y `DEBUGGING` dejan la unit en `BLOCKED` porque sólo el debugger continúa desde ahí. No es una
  decisión del propietario: abre la tarea con `nilo code:run:debug:open --id UNIT`, reclama con
  `--role debugger` y delega el diagnóstico. `nilo brief --role debugger --id UNIT` trae las rondas fallidas,
  la clase, las hipótesis y los rangos de línea implicados.
- A demanda: el developer, el auditor o el orchestrator abren la depuración sobre una unit en desarrollo o
  esperando auditoría, en cualquier fase, riesgo o bloque, con `nilo code:run:debug:open --id UNIT
  --claim-id UUID --reason TEXT`. Quien tiene el claim pasa su `--claim-id` y se suelta al abrir (el del
  bloque si es del auditor). No gasta ronda. Cada run tiene 2 sesiones; con ellas gastadas, abrir otra
  termina el run en `FAILED` y lo decide la sesión del orchestrator.
- `nilo code:run:debug --id UNIT --agent-id AGENT_ID --claim-id UUID --delegation-id UUID --diagnosis PATH
  --outcome DEVELOPING|AUDITING|FAILED`. El diagnóstico nombra causa, reproducción mínima y cambio propuesto. Su
  PATH, como el de `code:block:diagnose`, es el que traen `next` y tu `launch_prompt`, dentro de `.Nilo/runtime/`:
  no lo dejes en `/tmp` ni en la raíz.
  La sesión vuelve a quien la pidió y suelta el claim del debugger.
- `--outcome DEVELOPING` (sólo si se abrió en desarrollo) devuelve la unit al developer en la misma ronda,
  con el diagnóstico en su brief. `--outcome AUDITING` (desde auditoría o escalación) la devuelve a
  auditoría: lo que corrijas lo juzga el auditor independiente. El debugger no cierra el run.
- `FAILED` cierra el ciclo y la sesión del orchestrator decide con los hallazgos y los diagnósticos del dossier
  (`code:run:show`): enmienda el contrato (`work:update`) o lo mantiene (`decision:record`), y al
  volver a delegar la unit se abre el ciclo nuevo. Un FAIL sin presupuesto tras la segunda sesión también lo deja en
  sus manos.
- El debugger sigue sujeto al alcance de la unit salvo una autorización explícita del orquestador
  (`--scope-authorization`).
- Lo que cambió la unit es lo que cubre su reserva (su write-set y sus extensiones), frente a la base de su
  candidato: lo que otra unit escribe en el mismo árbol no entra en su entrega.
