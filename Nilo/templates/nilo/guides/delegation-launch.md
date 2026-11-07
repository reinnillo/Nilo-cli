# Guía: lanzar un subagente

`delegation:add` devuelve `launch_prompt`, `launch`, el `model` y el `effort` que tocan y, en una unit, su
`brief_command`. Con ellos:

- Crea el subagente con `launch.tool` y `launch.arguments` exactamente como vienen: jamás dejes que herede el
  modelo de la sesión.
- En Claude Code es `Agent` con el tipo nativo `nilo-<rol>`, cuyo frontmatter fija modelo y esfuerzo; no lo
  cambies por `general-purpose`. Si `launch.arguments` trae `model`, lo delegado bajó el tier del rol por su
  riesgo (UI/UX con riesgo `low` va en Sonnet): pásalo. Los perfiles los instalan `init` y `upgrade`; si falta uno,
  `nilo agents:integration --apply` lo repone.
- En Codex es `spawn_agent` con `model` y `reasoning_effort`, siempre.
- Si el runtime no puede aplicar el modelo o el esfuerzo, completa la delegación como `BLOCKED`.
- Como mucho `agent_runtime.max_parallel_opus` (4) subagentes Opus viven a la vez: con el tope lleno
  `delegation:add` responde `DELEGATION-OPUS-CAP` con los vivos y `next` te deja esperar; sigue con lo que no
  necesita un Opus y delega cuando uno suelte su claim.
- Si no hay subagentes, informa `DELEGATION-BLOCKED` en una línea; no simules la delegación ni lo conviertas
  en una pregunta al propietario.
- Pasa `launch_prompt` como instrucción del subagente, sin añadirle tu contexto. Empieza con
  `Eres el <rol> de la unit`, que le dice que no es el orchestrator, y nombra su prompt, el claim que toma él con
  su `agent_id`, la identidad con la que registra, su `brief_command` (`nilo brief --role ROL --id UNIT`) y el
  objetivo. No reclames la unit por él. El brief le da lo que necesita y le dice cómo pedir lo que omitió.
  Si escribe sin reclamar, el gate le rechaza la edición con el `nilo claim` exacto.
- La sesión que abre el hook de SessionStart delega cualquier unit. En Claude Code no copies credenciales: el
  hook completa el `--session-id` de `delegation:add`, y en el subagente su `--agent-id`, `--claim-id` y
  `--delegation-id`.
- La auditoría de un bloque con una unit de riesgo alto se delega entera, a un solo auditor (sin riesgo alto lo
  cierras tú con `nilo code:block:accept`): `nilo delegation:add --session-id ID --block
  INITIATIVE/B-000 --role auditor ...`. La delegación cubre sus units, su `launch_prompt` reclama el bloque
  (`claim --block`) y trae el brief de cada unit, y se completa al cerrar la última.
- Las delegaciones de una unit se completan solas cuando llega a `DONE`. Las units del orchestrator no se
  delegan: las trabajas tú.
