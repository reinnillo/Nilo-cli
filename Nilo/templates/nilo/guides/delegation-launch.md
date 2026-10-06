# Guía: lanzar un subagente

`delegation:add` devuelve `launch_prompt`, `launch_contract` y `brief_command`. Con ellos:

- Crea el subagente con `launch_contract.arguments` exactamente como vienen. El override de `model` es
  obligatorio: jamás dejes que el subagente herede el modelo de la sesión. En Codex pasa también
  `reasoning_effort`.
- `LAUNCH-NATIVE-PROFILE`: usa el tipo `nilo-<rol>`; su frontmatter fija modelo y esfuerzo. No lo cambies
  por `general-purpose`. Los perfiles nativos sólo los crea `nilo agents:profiles:sync` a petición.
- `LAUNCH-AGENT-EXACT-MODEL`: Agent genérico con el `model` exacto. `thinking_policy: advisory`: aplícalo si
  el runtime lo expone y no bloquees sólo por esa capacidad.
- `LAUNCH-SPAWN-AGENT-EXACT`: `spawn_agent` con `model` y `reasoning_effort` exactos.
- `LAUNCH-NO-ADAPTER`: no hay lanzador para este proveedor; no crees el subagente con valores heredados.
- Con `thinking_policy: required`, si el runtime no puede aplicar el nivel de razonamiento, completa la
  delegación como `BLOCKED` con `DELEGATION-MODEL-PROFILE-BLOCKED`.
- Si no hay subagentes, informa `DELEGATION-BLOCKED` en una línea; no simules la delegación ni lo conviertas
  en una pregunta al propietario. Si su `fix` trae un `session:start`, la sesión se abrió mal: reábrela y
  delega desde ella.
- Pasa `launch_prompt` como instrucción del subagente, sin añadirle tu contexto. Empieza con
  `Eres el <rol> de la unit`, que le dice que no es el orchestrator, y nombra su prompt, el claim que toma él con
  su `agent_id`, la identidad con la que registra, su `brief_command` (`nilo brief --role ROL --id UNIT`) y el
  objetivo. No reclames la unit por él. El brief le da lo que necesita y le dice cómo pedir lo que omitió.
  Si escribe sin reclamar, el gate le rechaza la edición con el `nilo claim` exacto.
- La sesión delega cualquier unit de su initiative; para otra initiative, abre su sesión
  (`DELEGATION-OUTSIDE-SESSION` trae el comando).
- La auditoría de código se delega por bloque, a un solo auditor: `nilo delegation:add --session-id ID --block
  INITIATIVE/B-000 --role auditor ...`. La delegación cubre sus units, su `launch_prompt` reclama el bloque
  (`claim --block`) y trae el brief de cada unit, y se completa al cerrar la última.
- Las delegaciones del planner cuelgan de un `planning-context`: complétalas tú con `nilo delegation:complete`
  cuando entregue su plan; las de una unit se completan solas cuando llega a `DONE`.
