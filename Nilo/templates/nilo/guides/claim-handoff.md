# Guía: pasar la unit de un rol a otro

El claim de una unit es único: el rol siguiente no puede reclamar mientras el anterior lo conserve.

- `next` da el comando exacto con los valores que ya conoce. Si pide `nilo release`, suelta el claim del rol
  que terminó; si pide `nilo claim --id UNIT --owner AGENT_ID --role ROL`, el `--owner` es el `agent_id` del
  subagente que va a trabajar, no un alias de rol.
- `Conflicto con claim activo` significa que otro rol lo tiene: que lo suelte quien lo tiene. No lo fuerces
  ni edites `.Nilo/runtime/claims`.
- Si al claim le quedan pocos segundos, renuévalo con `nilo heartbeat`: conserva el `claim_id`, y las
  propuestas y aprobaciones de ejecución quedan atadas a él.
- Un claim vencido ya no existe: se vuelve a reclamar, no se renueva. Una aprobación no se transfiere desde un
  claim muerto; si el mismo humano la confirma, `nilo execution:rebind` la ata al claim nuevo.
- `code:run:develop` suelta el claim del developer al registrar la entrega; el auditor suelta el suyo al tener
  el recibo, no antes.
