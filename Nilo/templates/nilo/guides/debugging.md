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
  debugger no cierra el run. `FAILED` cierra el ciclo: `next` abre otro con el mismo contrato, o el planner lo
  enmienda antes si la causa es del contrato.
- El debugger sigue sujeto al alcance de la unit salvo una autorización explícita del orquestador
  (`--scope-authorization`).
- Una ronda que gastó un fallo del arnés se devuelve, sin superseded ni run nuevo:
  `nilo code:run:reopen --id UNIT --agent-id AGENT_ID --round N --reason HARNESS-SCOPE-FALSE-POSITIVE`
  (`--evidence PATH` adjunta la del auditor). Vale para una ronda que reprobó sólo por alcance y que la regla de
  atribución deja dentro: típicamente una de 8.0.0 a la que se cargó lo que otra unit escribía en curso. Nilo la
  vuelve a medir y, si la regla sostiene el FAIL, la rechaza. La ronda queda anulada y el presupuesto sube en una.
  Si el run escaló por ella, el developer recibe otra ronda. `next` la propone cuando la hay.
