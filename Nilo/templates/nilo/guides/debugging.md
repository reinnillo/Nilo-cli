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
