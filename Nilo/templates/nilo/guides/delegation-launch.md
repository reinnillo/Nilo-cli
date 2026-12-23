# Guía: lanzar un subagente

La sesión empieza con capacidad desconocida. Verifica qué herramientas expone el host y qué permiten las
instrucciones superiores. Si no puedes delegar, informa `DELEGATION-BLOCKED`; no simules una delegación.
Si puedes, registra tu declaración y su evidencia con `nilo session:capability --session-id ID --state
reported_available --runtime RUNTIME --evidence TEXTO`. Es un reporte tuyo, no una detección del host.

Lanzar una unit es un comando y una llamada. `delegation:add` abre su ciclo de código si falta (`code_run`) y devuelve
`PREPARED` y `launch`: aún no demuestra que haya nacido un agente. Llama la herramienta de esa superficie con sus
argumentos, sin cambiar el prompt: en Claude Code, Nilo anota solo el arranque por el `delegation_id` que lleva. En otro
host, o si `next` pide resolver la preparación, registra el id real con `nilo delegation:started --session-id ID
--delegation-id ID --runtime-agent-id ID`. Si falla, cierra la preparación con `delegation:complete --outcome BLOCKED`.
En `collaboration` el primer mensaje pide al agente esperar; tras registrar el id, envía la llamada `followup`
que devuelve el registro. La espera depende de que el subagente obedezca: no es un bloqueo del host. El modelo se
hereda; no fuerces un modelo o esfuerzo. En Claude Code
la superficie declarada es `claude-code` y la llamada usa el tipo nativo del rol, descripción y prompt.
- Quién ejecuta cada rol lo decide el propietario (`ROLES.md`; por defecto, developer y explorer la otra CLI) y lo
  dice `executor` en el paso y en la delegación, con su cuenta. Con `external-cli`,
  `delegation:add` lanza su run y la deja `DISPATCHED`; no llames a ninguna herramienta. Sigue su estado con su
  `status_command`. Si `executor.surface` es `subagent`, lánzalo tú como siempre: `executor.why` dice por qué.
- La admisión es una (`agent_runtime.limits`): como mucho 4 subagentes pesados por proveedor y 2 runs externos por
  cuenta; llena, o con la cuenta elegida agotada y en espera, `delegation:add` responde `DELEGATION-OPUS-CAP` o `DELEGATION-ADMISSION` con el motivo y `next` te deja
  esperar; sigue con lo que no espera a eso.
- Con lo de tu initiative ya en marcha, `next` trae `parallel`: units listas de otras initiatives de tu sesión que no
  comparten ficheros ni aceptación con lo que corre. Lánzalas a la vez, cada una con su `command`; si no trae la
  sección, no hay nada compatible o no cabe otro agente. No es tu paso: no alargues el turno por ellas.
- `launch_prompt` es la instrucción del subagente, sin añadirle tu contexto. Empieza con
  `Eres el <rol> de la unit`, que le dice que no es el orchestrator, y nombra su prompt, el claim que toma él con
  su `agent_id`, la identidad con la que registra, su `brief_command` (`nilo brief --role ROL --id UNIT`) y el
  objetivo, seguido de su precedencia: el objetivo dice qué lograr y el prompt y las reglas del rol, cómo; si
  chocan, el subagente sigue su rol y avisa en su entrega. No des en el objetivo instrucciones de ejecución (soltar
  o conservar el claim, qué comando correr). No reclames la unit por él. El brief le da lo que necesita y le dice cómo pedir lo que omitió.
  Si escribe sin reclamar, el gate le rechaza la edición con el `nilo claim` exacto.
- La sesión que abre el hook de SessionStart delega cualquier unit. En Claude Code no copies credenciales: el
  hook completa el `--session-id` de `delegation:add`, y en el subagente su `--agent-id`, `--claim-id` y
  `--delegation-id`.
- Lo entregado de riesgo alto lo juzga un auditor que Nilo lanza al llegar, sin esperar al bloque (lo demás lo juzga
  Nilo solo con cada entrega). Lo delegas tú sólo si `next` lo pide, con el motivo por el que Nilo no pudo: `nilo delegation:add --session-id ID --block INITIATIVE/B-000 --role auditor ...`. La
  delegación cubre las units que se pueden juzgar ya, su `launch_prompt` las reclama (`claim --block`) y trae el brief
  de cada una, y se completa con su veredicto.
- Las delegaciones se cierran solas: la de una unit cuando llega a `DONE` o su ciclo termina sin arreglo, la del
  auditor con su veredicto y la del debugger con su diagnóstico. No las cierres a mano. Las units del orchestrator no se
  delegan: las trabajas tú.
