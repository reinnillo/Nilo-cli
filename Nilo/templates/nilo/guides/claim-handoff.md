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
- El claim vive mientras su titular siga vivo en el registro de subagentes o en un run con latido, incluso
  pasado el TTL de 4 h. Un subagente `stale` no lo mantiene. Al terminar el titular (SubagentStop, run de rol,
  sesión desatendida o run de bloque), se suelta lo que no entregó y la unit vuelve a su estado anterior.
  Si dejó escrito su fichero de entrega y no lo registró, antes de irse Nilo se lo recuerda una vez con la orden
  exacta: complétalo si hace falta y entrégalo.
  Sin titular vivo, el vencimiento se anuncia en `next` y se recupera el claim. La delegación conserva
  `DISPATCHED` para las rondas siguientes: `agent_ended_at` indica que quedó parada y puede relanzarse.
- La reserva de una unit (su write-set y lo que escribió fuera de él) sigue viva mientras tenga un claim de
  escritura o una entrega sin cerrar. `RESERVATION-CONFLICT` significa que otra unit la tiene: la tuya espera.
- `code:run:develop` suelta el claim del developer al registrar la entrega; el auditor suelta el suyo al tener
  su veredicto: con el PASS, Nilo lo suelta solo.
- El auditor toma lo entregado de riesgo alto de un bloque con `nilo claim --block INITIATIVE/B-000`: un mismo
  `claim_id` en cada unit que juzga, que se suelta entero con `release --block`.
  `code:block:audit` lo suelta si una unit reprueba, para que la culpable vuelva a su developer. Mientras el run de
  una aceptación o auditoría del bloque late, su claim es del run: nada más lo suelta, y lo suelta su cierre o, si
  su supervisor muere, quien lo detecta (`code:block:status`, `next`).
