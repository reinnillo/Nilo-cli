# Guía: pasar la unit de un rol a otro

El claim de una unit es único: el rol siguiente no puede reclamar mientras el anterior lo conserve.

- `next` da el comando exacto con los valores que ya conoce. Si pide `nilo release`, suelta el claim del rol
  que terminó.
- El claim de un rol delegado lo toma el subagente con su `agent_id`: su `launch_prompt` trae el comando. El
  orchestrator no reclama en su nombre, porque el `claim_id` es la credencial de quien trabaja, cada ronda exige
  que el dueño del claim sea quien registra y un segundo claim del mismo rol choca. Sin delegación, `next` pide
  `delegation:add`; con ella, nombra al subagente (`actor`) y, si no está en marcha, se relanza con su
  `launch_prompt`. El orchestrator reclama sólo como orchestrator.
- `Conflicto con claim activo` significa que otro rol lo tiene: que lo suelte quien lo tiene. No lo fuerces
  ni edites `.Nilo/runtime/claims`.
- Si al claim le quedan pocos segundos, renuévalo con `nilo heartbeat`: conserva el `claim_id`, y las
  propuestas y aprobaciones de ejecución quedan atadas a él.
- Un claim vencido ya no existe: se vuelve a reclamar, no se renueva. Una aprobación no se transfiere desde un
  claim muerto; si el mismo humano la confirma, `nilo execution:rebind` la ata al claim nuevo.
- `code:run:develop` suelta el claim del developer al registrar la entrega; el auditor suelta el suyo al tener
  el recibo, no antes.
- Un bloque que se audita entero lo toma su auditor con `nilo claim --block INITIATIVE/B-000`: un mismo
  `claim_id` en cada unit, que se renueva y se suelta entero con `heartbeat --block` y `release --block`.
  `code:block:audit` lo suelta si una unit reprueba, para que la culpable vuelva a su developer.
