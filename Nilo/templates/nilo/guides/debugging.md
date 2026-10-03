# Guía: depurar un ciclo escalado

- `ESCALATED` y `DEBUGGING` dejan la unit en `BLOCKED` porque sólo el debugger continúa desde ahí. No es una
  decisión del propietario: reclama con `--role debugger`, abre la tarea con `nilo code:run:debug:open --id UNIT`
  y delega el diagnóstico. `nilo brief --role debugger --id UNIT` trae las rondas fallidas, la clase, las
  hipótesis y los rangos de línea implicados.
- `nilo code:run:debug --id UNIT --agent-id AGENT_ID --claim-id UUID --delegation-id UUID --diagnosis PATH
  --outcome AUDITING|FAILED|COMPLETED`. El diagnóstico nombra causa, reproducción mínima y cambio propuesto.
- `--outcome AUDITING` devuelve la unit a auditoría. `COMPLETED` sólo vale en el carril `INFRASTRUCTURE`: en
  otro caso dejaría la unit sin audit receipt posible y se rechaza. `FAILED` cierra el ciclo: `next` abre otro
  con el mismo contrato, o el planner lo enmienda antes si la causa es del contrato.
- El debugger sigue sujeto al alcance de la unit salvo una autorización explícita del orquestador
  (`--scope-authorization`).
- Un run `COMPLETED` por el debugger fuera de `INFRASTRUCTURE` (anterior a 5.11.0) se reabre con tu claim de
  orquestador: `nilo code:run:reopen --id UNIT --agent-id AGENT_ID --claim-id UUID --reason TEXT`.
- Una ronda que gastó un fallo del arnés se devuelve, sin superseded ni run nuevo:
  `nilo code:run:reopen --id UNIT --agent-id AGENT_ID --round N --reason HARNESS-SCOPE-FALSE-POSITIVE`
  (`--evidence PATH` adjunta la del auditor). Vale para una ronda que reprobó sólo por alcance y que la regla de
  atribución deja dentro: típicamente una de 8.0.0 a la que se cargó lo que otra unit escribía en curso. Nilo la
  vuelve a medir y, si la regla sostiene el FAIL, la rechaza. La ronda queda anulada y el presupuesto sube en una.
  Si el run escaló por ella, el developer recibe otra ronda. `next` la propone cuando la hay.
