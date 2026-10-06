# Guía: depurar un ciclo escalado

- Un bloque cuya suite del proyecto falló con todas sus units en PASS queda `BLOCKED` (`code:block:show` da
  `ready: debug` y `suite_failures`). Ninguna unit gastó ronda. Toma el bloque con
  `nilo claim --block BLOQUE --owner TU-ID --role debugger`, reproduce el fallo y registra
  `nilo code:block:diagnose --block BLOQUE --agent-id TU-ID --claim-id UUID --delegation-id UUID --diagnosis PATH
  --culprit UNIT|preexisting`. Con una unit, la siguiente auditoría le da el FAIL con tu diagnóstico. Con
  `preexisting` (la suite ya fallaba sin el bloque), el fallo pasa a seguimiento del planner.

- `ESCALATED` y `DEBUGGING` dejan la unit en `BLOCKED` porque sólo el debugger continúa desde ahí. No es una
  decisión del propietario: reclama con `--role debugger`, abre la tarea con `nilo code:run:debug:open --id UNIT`
  y delega el diagnóstico. `nilo brief --role debugger --id UNIT` trae las rondas fallidas, la clase, las
  hipótesis y los rangos de línea implicados.
- `nilo code:run:debug --id UNIT --agent-id AGENT_ID --claim-id UUID --delegation-id UUID --diagnosis PATH
  --outcome AUDITING|FAILED`. El diagnóstico nombra causa, reproducción mínima y cambio propuesto.
- `--outcome AUDITING` devuelve la unit a auditoría: lo que corrijas lo juzga el auditor independiente. El
  debugger no cierra el run. `FAILED` cierra el ciclo y la unit va al planner con los hallazgos y los
  diagnósticos del dossier (`code:run:show`): enmienda el contrato (`work:amend`) o lo mantiene
  (`decision:record`), y `code:run:start` abre el ciclo nuevo. Un FAIL tras tu corrección también la lleva al
  planner.
- El debugger sigue sujeto al alcance de la unit salvo una autorización explícita del orquestador
  (`--scope-authorization`).
- Lo que cambió la unit es lo que cubre su reserva (su write-set y sus extensiones), frente a la base de su
  candidato: lo que otra unit escribe en el mismo árbol no entra en su entrega.
