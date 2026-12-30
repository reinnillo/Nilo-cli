# Delegación de agentes y perfiles de proveedor

El contexto de `next` identifica al propietario sólo por nombre y alias válidos. El correo, teléfono y redes del
perfil privado no entran al contexto de agentes ni se adjuntan al feedback. Si el perfil del proyecto está vacío,
el orchestrator sigue la guía `human-gate` para preguntar una vez y registrar la respuesta o la decisión de omitirla.

Nilo separa la política de roles de la ejecución real de un subagente. La
matriz de roles define el modelo y el esfuerzo de cada rol para cada proveedor;
una delegación sólo es válida si su perfil coincide con esa matriz. El
orchestrator no elige el modelo por intuición ni deja que un subagente herede
el modelo de la conversación padre: lo fija el rol.

## Perfiles de modelos (22.5.0)

Una sola tabla `perfil × proveedor × rol → { model, effort }` (`MODEL_PROFILE_TABLE`,
`src/agents/roles.mjs`), con un valor por rol y, si cambia, el de cada tramo de riesgo
(`low` incluye `docs`; `high`, `critical` y `l5`). El proyecto
elige `agent_runtime.profile` (`equilibrado` si no eligió) y puede ajustar un rol
(`agent_runtime.roles.<rol>.model`/`.effort`), que gana al perfil y
sobrevive a un cambio de perfil. `nilo profile:show` da la matriz efectiva y de dónde
sale cada valor (`profile`, `owner`, `risk`); `nilo profile:set` la cambia, valida
contra los modelos y esfuerzos de cada proveedor y regenera lo que la aplica.

`.Nilo/ROLES.md` se genera desde ese mismo perfil al instalar, al cambiarlo con `profile:set` y con `upgrade`:
incluye los ajustes y las bajadas efectivas por riesgo que informa `roles:doctor`.
SubagentStop conserva en el registro de consumo el `model` observado, `expected_model`, `model_source` y
`model_mismatch` (`null` si falta alguno de los modelos). Compara los alias de Claude con la familia del ID del
transcript, sin fijar su versión. Una divergencia no bloquea: `next` y `roles:doctor` la muestran en
`model_warnings`, desde la última medición de cada ejecución.

| Perfil | Claude: developer, explorer | Claude: orchestrator, debugger, UI/UX | Claude: auditor | Claude: hack | Codex: toda la sesión |
|---|---|---|---|---|---|
| `economico` | Sonnet medium | Sonnet high | Sonnet medium | Opus high | `luna` high |
| `equilibrado` | Sonnet medium | Opus high | Opus medium | Opus max | `sol` high |
| `maxima-calidad` | Opus high | Opus high | Opus medium | Opus max | `astra` xhigh |
| `adaptativo` | con riesgo bajo, como `economico`; con medio, como `equilibrado`; con alto, como `maxima-calidad` | igual; la sesión, como `equilibrado` | igual | igual | igual, en los runs que lanza Nilo |

- Un perfil propio (PF1, 1.7.3) parte de uno de esos y guarda sólo lo que cambia, por rol y por riesgo:
  `nilo profile:create --name mi-perfil --from economico`,
  `nilo profile:set --name mi-perfil --role developer --risk high --model opus` y
  `nilo profile:set --profile mi-perfil` para usarlo. Vive en `NILO_HOME/profiles/`, para todos los
  proyectos de la máquina, o en `agent_runtime.profiles` con `--local`. Lo resuelve
  `src/agents/profile-store.mjs`.
- El de la máquina no existe para otra persona del repositorio: el proyecto guarda su base
  (`agent_runtime.profile_base`), se trabaja con ella y `model_notices` lo dice.
- Manda, en este orden: el ajuste del proyecto para ese riesgo, el ajuste del proyecto, el perfil propio para ese
  riesgo, el perfil propio y la tabla. Vale para el modelo, el esfuerzo y quién ejecuta (`--executor`).

- La tabla nombra gamas, no modelos (MD1, 1.6.1). En Claude la gama es el alias, que
  resuelve su CLI. En Codex la resuelve `src/agents/model-catalog.mjs` con el catálogo
  que mantiene la CLI de Codex (`models_cache.json` en su carpeta): el modelo visible de
  mayor prioridad de esa gama. Sin catálogo, o si no se entiende, vale el que trae Nilo.
  `profile:show` dice la gama, el modelo y de dónde sale (`resolved_from`: `catalog`,
  `bundled` o `pinned`). La clase para los topes de admisión es la de la gama.
- Un ajuste por rol admite una gama (`opus`, `sonnet`, `haiku`, `fable`, `astra`, `sol`,
  `terra`, `luna`) o un modelo concreto de Codex (`gpt-6.2-sol`), que no se mueve.
- Si el catálogo dice que el modelo no admite el esfuerzo pedido, corre con el mayor que
  admite, y su origen es `model-limit`.
- El nombre de la gama también es del proveedor (MD2, 1.6.1). `model_notices`, en
  `profile:show`, `roles:doctor` y, si puede ejecutarla un rol, `next`, avisa de una gama
  que ya no se ofrece (`family-missing`), un modelo que se retira (`model-retiring`) o uno
  fijado que no existe (`model-unlisted`), con el comando que lo arregla. Mientras tanto,
  esa gama corre con el relevo que declara el proveedor (`successor`) o, sin él, con el
  modelo por defecto de su CLI (`default`): Nilo no elige uno parecido.
- `nilo profile:set --provider codex --family astra --model nova` asigna una gama a otra,
  que también sigue a sus modelos nuevos, o a un modelo concreto; vale igual para declarar
  una gama nueva (`new_families` en `profile:show`) y usarla en un rol. Queda en
  `agent_runtime.models`, y `--clear` la quita.
- El auditor va en esfuerzo medium en los tres. La UI/UX con riesgo `low` o `docs`
  baja a Sonnet medium en `economico` y `equilibrado`; en `maxima-calidad` no baja.
- `equilibrado` es la matriz de 20.0.0 con el auditor en medium: los proyectos
  existentes pasan a él con `upgrade`, que lo dice.
- Cada proveedor la recibe por su vía: los perfiles nativos generados de Claude y
  su sesión (`model`, `effortLevel`) desde el perfil efectivo; los runs que lanza
  Nilo por argumentos contrastados (`--model` y `effortLevel` en sus settings en
  Claude, `-m` y `-c model_reasoning_effort` en Codex). En Codex los subagentes
  heredan el modelo de la sesión: Nilo no escribe `model` en `.codex/config.toml`;
  `profile:show` recomienda el del perfil y dice el que observó si difiere.
- El tier (`basic`, `standard`, `max`) sigue en las salidas, derivado del modelo y
  su esfuerzo. El orchestrator no admite esfuerzo `max` (`effortLevel`).
- `delegation:add` rechaza una delegación que contradiga el perfil resultante
  (`DELEGATION-MODEL-MISMATCH`).

## Quién ejecuta cada rol (22.5.0; EJ1, 1.6.0)

El propietario decide por rol quién lo ejecuta: `agent_runtime.roles.<rol>.executor`
(`nilo profile:set --role ROL --executor principal|other|claude|codex`). `principal`
es el subagente de la sesión que delega; `other`, la CLI que no es la principal (la
del orchestrator que delega); un proveedor corre como subagente si es el de la sesión
y como run de rol si no. Sin ajuste, el reparto de 22.5.0: developer y explorer a la
otra CLI, que cuida el consumo de la cuenta principal, y el resto a la sesión.
`profile:show` (`executors`) y `ROLES.md` dicen el de cada rol y de dónde sale. Una
sola decisión (`roleExecutor`) que leen
`delegation:add`, `next` y el lote, y que sólo lee lo observado: la CLI instalada y
con sesión según su última observación (24 h; la refrescan `delegation:add` y
`doctor`, nunca un hook), su invocación de rol y la protección de Nilo contrastadas
(`roleRuns`) e instaladas, sin pausa y sin un «no» previo del propietario en esa
initiative. La delegación guarda `executor: { provider, account, surface, why }`.

Lo que se reparte son cuentas (MC6, 1.7.3). `executor` admite también una cuenta
(`claude:trabajo`) y una lista por orden de preferencia separada por comas, de la que
se usa la primera que pueda. Otra cuenta del proveedor de la sesión corre como run de
rol: el host ejecuta sus subagentes siempre con la suya. Cuando la elegida agota su
cupo manda `agent_runtime.on_exhausted.<proveedor>`
(`nilo profile:set --on-exhausted`): `wait` la espera, y es el valor por defecto de una
cuenta concreta o una lista; `other-provider` sigue con otro proveedor; `any-account`,
con otra cuenta del propietario, sólo en Claude y con un aviso. En Codex se rechaza:
las condiciones de OpenAI prohíben eludir sus límites de uso. Un ejecutor sin cuenta ni
lista y sin ese ajuste vuelve a la sesión, como hasta 1.7.2.

- Claude y Codex pueden ejecutar roles externos. Codex requiere un proyecto de
  confianza y los hooks de protección aprobados. Si la revocación está confirmada,
  Nilo no le asigna el rol; si ya hubo una aprobación y ahora no puede comprobarla,
  mantiene la delegación y advierte que la protección no está verificada. Una
  aprobación registrada tampoco demuestra que Codex ejecute el hook. El gate de
  escritura y la guarda de Git usan `PreToolUse`; la identidad y las credenciales
  del run salen de su entorno.
- El run de rol (superficie `external-cli`) lo lanza Nilo al delegar: trabaja en la
  raíz con el perfil y el `launch_prompt` del rol, sus hooks lo tratan como al
  subagente de su delegación (`NILO_ROLE_AGENT`) y su consumo queda una vez con rol,
  unit y delegación. Uno cortado con su sesión del proveedor se reanuda. En Codex,
  el run del developer y el del explorer apagan al lanzarse (`--disable`) las
  funciones que no usan: plugins y sus skills, apps, navegador, uso del ordenador
  e imágenes (RD7, 1.6.0; `roleRuns.disable`, contrastado con 0.159.0).
- Sin la otra CLI disponible (pausa, sesión caída, desinstalada, aislamiento caído)
  el rol va al subagente de la principal con `executor.why`; la siguiente delegación
  vuelve a ella. No se pregunta por initiative: la decisión permanente cubre el
  permiso de cualquier proveedor (también de un run de capacidad); un «no» ya dado
  en una initiative se respeta ahí, y correr sin aislamiento sigue siendo por
  initiative.

## Admisión (22.5.0)

Una sola admisión (`src/agents/admission.mjs`), atómica bajo `control` en
`delegation:add` y `external:run`, en lectura en `next` y el lote:

- subagentes de clase pesada vivos por proveedor (`agent_runtime.limits.<p>.heavy`,
  4; un modelo sin clase cuenta como pesado y se dice). Una delegación pesada está
  viva con el claim vigente de su subagente o, preparada, mientras no pase el plazo
  de un claim; volver a delegar al mismo agente vivo no suma;
- runs externos vivos por cuenta (`limits.<p>.external_runs`, 2), de rol desde
  que su delegación se escribe y de capacidad; una pausa del proveedor cierra su
  admisión con su hora de vuelta;
- los procesos de CLI de Nilo, hasta la mitad de los núcleos de la máquina.

`upgrade` lleva `max_parallel_opus` a `limits.claude.heavy`. Unos límites que no se
pueden leer dejan los de por defecto y lo dicen. El rechazo es `DELEGATION-OPUS-CAP`
(subagente) o `DELEGATION-ADMISSION` (run de rol), y `next` deja esperar con el
motivo; el lote lo deja en `waiting`.

## Qué configuración rinde más y ahorro de cupo (1.7.3)

`nilo profile:advice` (`src/runtime/profile-advice.mjs`) convierte esas medidas en una propuesta, con el comando para
aceptarla; no cambia nada. Compara units terminadas del mismo rol, riesgo y proveedor en 90 días por la mediana de lo que
gastaron hasta terminar: todas las vueltas y también lo de los demás roles, con lo de un bloque repartido entre sus units.
Hacen falta 5 de cada configuración y un ahorro del 15 %. Quedan fuera las units hechas con dos configuraciones o con algo
sin medir, y el auditor: uno que deja pasar más parecería más barato. A un modelo más pesado sólo invita si el proveedor
informó el coste, porque sus tokens gastan más cupo.

`nilo profile:set --save-at 80` (`agent_runtime.save_at`, apagado por defecto) baja un nivel el perfil en las tareas de
riesgo bajo y medio cuando la cuenta que las va a correr pasa de ese porcentaje en alguna de sus ventanas de cupo, y vuelve
al renovarse. El riesgo alto y lo que el propietario fijó por rol no bajan; sin dato de cupo no actúa. El `role_profile` de
la delegación lo dice en `saving` y `saved_from`.

## Resultados por perfil y ejecutor (22.5.0)

Cada medición del registro de consumo lleva `profile`, `effort` y `executor` de su
delegación o su sesión, nunca deducidos del modelo; las de antes quedan
`sin-perfil`. Sobre el lector único de resultados (`#runtime/outcomes`), `nilo
metrics` y el Observatorio dan por unit la duración activa medida, las rondas, los
reintentos, las auditorías y lo que gastó, y comparan perfiles y ejecutores con su
muestra y su periodo: una unit con dos perfiles va en `mixto`, lo no medido en
`sin-medir`, y las units en curso no entran en las medias.

- El paso de `next` que delega lleva su intención (22.4.1):
  `delegation: { role, unit | block, risk, session_id, provider, executor }`, con
  el proveedor de la sesión que delega y, desde 22.5.0, quién lo ejecuta.
- Reglas de ejecución comunes a todo subagente (20.1.0): comandos largos en
  primer plano con su timeout, sin Monitor ni esperas en segundo plano, y sólo
  se detienen los procesos propios. Las lleva cada brief (`execution_rules`) y
  el `launch_prompt` de un rol sin brief (explorer, hack).

- Por qué: medido en un proyecto real, el planner era cerca del 35 % de todo el
  consumo y el auditor cerca del 23 %. Cada subagente arranca sin la
  conversación y relee el código, así que el costo crece con cada lanzamiento,
  y la matriz de 14.0.0 pagaba cada uno en Opus high o max. Escribir código
  contra un contrato con aceptación por comando, y explorar con sondas
  registradas, no necesitan Opus; juzgar, diagnosticar y diseñar, sí.
- Hasta 19.x todo rol trabajaba en Opus high (UI/UX y hack en max), una tarea
  básica (ruta `execution`) bajaba el tier y el auditor tenía un piso en el
  trabajo que juzgaba. Casi nunca aplicaba. Esa bajada, el piso y `tier_reason`
  se retiraron: el perfil nativo del rol fija solo el modelo y el esfuerzo.
- La sesión principal es el orchestrator: la integración fija su modelo y
  esfuerzo (`model: opus`, `effortLevel: high`) en `.claude/settings.local.json`,
  guarda los que tuviera el propietario y `--remove` los devuelve.
  `effortLevel` no admite `max`. Qué valor es de Nilo lo dice el registro de lo
  que escribió (`integration.json`, 22.4.1), no lo que escribiría hoy: un valor
  de Nilo de otra matriz o de otra raíz no se guarda como del propietario ni se
  repone al quitar la integración.
- Claude usa los alias (`opus`, `sonnet`), que hoy resuelven a Opus 5.5 y Sonnet
  5.5: son lo que aceptan el lanzador y el frontmatter.

`delegation:add` rechaza una delegación que contradiga el perfil resultante
(`DELEGATION-MODEL-MISMATCH`).

## Flujo de delegación

1. La sesión del orchestrator la abre el hook de SessionStart de cada proveedor
   con su `session_id` y su proveedor (`nilo session:hook`), y le dice su
   `--session-id`. Reanudar, `/clear` o compactar reutilizan la misma. Hasta
   13.x la abría el orchestrator con `session:start` y recitaba `HARNESS-READY`.
2. Crea la delegación con `nilo delegation:add`. La sesión que abre el hook no
   está ligada a ninguna initiative y delega cualquier unit de un rol delegable.
   El orchestrator es asignable pero no delegable: una unit asignada a él (de
   `planeacion`, `diseno`, `exploracion` o `entrega`) la trabaja en su sesión,
   la reclama como `orchestrator` y registra `COMPLETED`.
3. La respuesta trae `launch_prompt`, `launch`, `model`, `effort` y, en una
   unit, `brief_command`. `launch` es la llamada completa de la superficie
   declarada: `Agent` con el tipo nativo, descripción y prompt en Claude Code;
   `collaboration.spawn_agent` con `task_name` y `message` en Codex. Nunca es
   una llamada parcial: sin un argumento obligatorio no hay `launch`. La
   delegación nace `PREPARED` (ver la sección siguiente). `launch_prompt` es la
   instrucción del subagente: empieza con `Eres el <rol> de la unit`, la marca
   con la que ignora el adaptador del orchestrator, y nombra su prompt, el claim
   que toma él mismo con su `agent_id`, la identidad con la que registra, su
   brief y el objetivo.
4. El subagente pide su contexto con `brief_command` (`nilo brief --role ROL
   --id UNIT`); el orchestrator no le copia el suyo.

Hasta 13.x la respuesta llevaba un `launch_contract` con su `thinking_policy`,
un texto de instrucción y un código `LAUNCH-*` por caso que el orchestrator
tenía que interpretar. Con perfiles nativos siempre, sobraba.

## Capacidad de delegar y protocolo de lanzamiento (21.0.0)

Nombrar el proveedor no prueba que el host exponga la herramienta ni que las
instrucciones vigentes permitan usarla. Una sesión que abre su hook, en Claude
Code (1.8.4) o en Codex (1.8.6), nace pudiendo delegar: el programa trae la
herramienta, y queda como `assumed_available`, supuesto del programa y no
declarado, hasta que el primer agente que arranca lo confirma. Si los ajustes
niegan la herramienta `Agent`, o la configuración de Codex la quita
(`agents.enabled`, `features.multi_agent`), nace `unavailable`. Una sesión
abierta a mano empieza `unknown`: el orchestrator comprueba qué herramientas tiene y qué le permiten
las instrucciones superiores, y lo registra:

- `nilo session:capability --session-id ID --state reported_available
  --runtime claude-code|collaboration --evidence TEXTO`: la superficie tiene que
  ser del proveedor de la sesión y la evidencia es obligatoria. Queda con
  `source: caller_report`: es una declaración del agente, no una detección del
  host.
- `--state unavailable`: el host o una instrucción superior no lo permiten.
  Con la capacidad `unknown` o `unavailable`, `delegation:add` rechaza con
  `DELEGATION-BLOCKED` y el motivo, y el orchestrator lo informa en vez de
  simular una delegación.

Delegar una unit de código a su rol abre su ciclo si falta (`code_run`, 1.7.0):
`code:run:start` sigue valiendo, pero no hace falta. Una delegación empieza
`PREPARED` y sólo pasa a `DISPATCHED` cuando consta el identificador que
devolvió el host. En Claude Code lo anota el hook PostToolUse de `Agent`
(`delegation:hook`), que une el agente a su delegación por el `delegation_id`
de su `launch_prompt`, nunca por el rol ni por el orden. En Codex (1.8.6) lo
anota su `SubagentStart`: trae el `agent_id` que ven los demás hooks, y el nombre
de la tarea, que lleva el `delegation_id`, está en el registro del agente; la
herramienta anterior de Codex no lo guarda, y ahí lo dice el prompt que recibe.
Sin una de las dos no se liga nada. Donde no hay hook se registra con `nilo
delegation:started --session-id ID --delegation-id ID --runtime-agent-id ID`; lo
que dice el host manda sobre lo declarado. Una preparación que falla se cierra con
`delegation:complete --outcome BLOCKED`. Lo demás se cierra solo: la de una
unit al llegar a `DONE` o al terminar su ciclo sin arreglo, la del auditor con
su veredicto y la del debugger con su diagnóstico. Hasta 1.8.5 el primer mensaje
a un agente de Codex le pedía esperar a que constara su id; desde 1.8.6 lleva ya
su encargo, como en Claude Code. Se rechaza otra preparación pendiente y un agente
distinto con otra delegación viva del mismo rol y alcance; volver a delegar al
mismo subagente vivo sigue permitido.

`startAgentSession` ya no acepta `supportsSubagents`, y `session:start` con
`--supports-subagents` o `--without-subagents` sigue retirado. Las sesiones
anteriores se leen: su `supports_subagents` no se convierte en capacidad
declarada.

## Credenciales resueltas

Sólo en Claude Code: Codex no recibe este hook (ver la matriz de compatibilidad).
El claim que un subagente toma (`nilo claim`) queda ligado a su `agent_id` por
el hook PostToolUse. Desde 14.0.0 un PreToolUse sobre Bash (`nilo
credentials:hook`) completa con ese claim, y con la delegación DISPATCHED de su
dueño, los `--agent-id`, `--claim-id` y `--delegation-id` que falten en un
comando de Nilo; en la sesión principal completa el `--session-id` de
`delegation:add` y de los comandos donde la sesión es la autoridad (planificar,
decidir, `explore`, `code:block:accept`). `claim:planning` y
`--planning-context` se retiraron en 20.0.0 con el planner. Los comandos y sus
flags salen del uso de la ayuda. Nunca toca un comando que no es de Nilo, uno compuesto, ni
un valor que el modelo ya pasó; los marcadores de `next` (`ID`, `UUID`, …)
cuentan como ausentes. Como el proveedor reemplaza toda la entrada de la
herramienta, el hook devuelve el comando entero.

Desde 21.0.0 el hook no autoriza nada: devuelve `updatedInput` sin
`permissionDecision` y la autorización sigue el flujo del host, incluidas las
negativas de auto mode. Hasta 20.x devolvía `allow`. Tampoco completa un valor
persistido que no sea una palabra segura de shell (`owner` con espacios,
comillas o metacaracteres): deja el comando como estaba y el actor pasa el valor
explícitamente.

`roles:doctor` comprueba la matriz instalada. `agents:doctor` comprueba las
sesiones y delegaciones persistidas. Ninguno sustituye la configuración que el
proveedor aplica al momento de lanzar el subagente.

## Decisiones para el propietario

Un gate conserva una decisión humana; no es una instrucción para que el
propietario aprenda nombres internos, comandos o estados de Nilo, ni una espera
que detenga el flujo. Lo que sólo él decide es una pregunta del Human-Gate de la
initiative, y el Human-Gate es de la planificación: sólo la sesión del
orchestrator la escribe (`nilo human-gate:add --session-id`), al planificar o al
decidir una escalación, y la pregunta en lote, por adelantado, con la
herramienta de opción múltiple. Developer, explorer, auditor y debugger no
preguntan: escalan a la sesión por la vía de su resultado, y quien lo intenta
recibe `HUMAN-GATE-SESSION-ONLY` con esa vía. Se escribe en lenguaje del
proyecto:

- **question:** una pregunta concreta, con un `header` de hasta 12 caracteres.
- **options:** de 2 a 4, cada una con su consecuencia en resultado, plazo, costo o riesgo.
- **recommended:** la alternativa sugerida; la herramienta la muestra primero.
- **affects / needed_before:** qué units retiene y hasta qué fase.

El agente no debe ocultar incertidumbre, datos afectados, costos ni
consecuencias irreversibles. Tampoco debe convertir un paso normal en una
pregunta: si la alternativa es segura y reversible, la ejecuta y la comunica.
Mientras una pregunta espera, el trabajo que no depende de ella sigue.

## Bloqueos que Nilo resuelve o explica

Nilo no deja que un agente deduzca el flujo de auditoría a partir de
`required_roles`. En una code unit, cuando el developer registra una entrega,
Nilo guarda también el evento de historial y mueve la unit a
`AWAITING_AUDIT`. La entrega se juzga en cuanto llega, aunque las demás de su
bloque sigan trabajando (VF2, 1.7.0). Si es de riesgo `high`, `critical` o `l5`
(`auditedByAgent`), el orchestrator la delega a un auditor independiente
(`delegation:add --block`), que la reclama (`claim --block`). Si no, la
cierra su aceptación, que lanza la propia entrega (VF1, 1.6.1: `block_run` en
`code:run:develop`; si vino de la otra CLI, su supervisor al terminar) y que
`nilo code:block:accept --block REF --session-id ID` lanza a mano: Nilo corre su aceptación por el mismo
camino que la auditoría, y cada check lo juzga la salida real del comando, sin
lanzar a nadie. Con la última del bloque corren además la aceptación de las ya
cerradas y las validaciones del proyecto. En los dos casos el PASS hace un commit
por unit y por repo y la lleva a `DONE`; un FAIL devuelve sólo la culpable a su developer
y, al agotar sus 3 FAIL, entra el debugger. El estado de
la unit lo escribe el run mientras el ciclo esté abierto, así que los dos no
pueden contradecirse.

`next` completa ese paso con lo que el comando siguiente va a exigir: el claim
que falta, el lote que se puede lanzar y, para cada bloque, qué entregó y qué
sigue trabajando. No hay ventanas de ejecución ni aprobaciones que caduquen: los
comandos de una unit corren por su carril.

Antes de planificar una unit `high`, `critical` o `l5`, la sesión ejecuta
`nilo quality:doctor`: `decisions` dice qué categoría pide el riesgo sin
validación registrada. Nilo no inventa comandos de prueba: la sesión registra
el que el proyecto ya usa con `quality:validation:add`. Si falta al juzgar el
bloque, no detiene nada: abre un seguimiento del bloque que `next` da a la sesión.

## Claude Code: perfiles nativos siempre

Claude Code admite tipos de subagente con frontmatter propio. La integración
(`init`, `upgrade`, `nilo agents:integration --apply`) instala
`.claude/agents/nilo-<rol>.md` para cada rol delegable, con el `model` y el
`effort` del rol y su prompt. El lanzamiento usa siempre ese tipo nativo
(`subagent_type: nilo-developer`). Desde 22.4.1 lo que registra la delegación se
contrasta con el perfil instalado (`launchSettings`):

- Perfil generado: el lanzamiento pasa `model` y `effort` sólo cuando lo que
  registra la delegación difiere de su frontmatter (la UI/UX de riesgo `low`
  lleva `model: sonnet` y `effort: medium`; un perfil desfasado recibe lo que
  le falta). Hasta 22.4.0 nunca se pasaba el esfuerzo y esa UI/UX corría Sonnet
  con el `high` del perfil.
- Perfil del propietario (sin la marca de generado): manda y no se sobrescribe;
  la delegación registra su modelo y su esfuerzo como lo que corre, y
  `roles:doctor` informa la divergencia con la matriz (`owner_profiles`).
- La delegación dice de dónde sale cada valor (`model_source`, `effort_source`:
  `native-profile`, `launch-override`, `owner-profile` o `inherited`). El
  argumento `effort` de la herramienta Agent se contrastó con Claude Code
  2.1.330 (`HOST_LAUNCH`); con un host que no lo admitiera, la delegación
  registra el esfuerzo del perfil y `effort_applied: false`.

Si falta un perfil, la integración queda desfasada y
`delegation:add` falla con `DELEGATION-NATIVE-PROFILE-MISSING` y el comando que
lo repone, en vez de caer a `general-purpose`.

Un fichero sin la marca de generado es del propietario: se conserva y se
informa (`native_profiles.preserved`). `--remove` sólo quita los que generó
Nilo. Claude Code carga los subagentes al iniciar la sesión. Hasta 13.x los
perfiles eran opt-in (`agents:profiles:sync`) y sin ellos el camino genérico no
podía fijar el esfuerzo.

## Codex: colaboración y modelo heredado

Codex usa la superficie `collaboration`: `launch` le
da `collaboration.spawn_agent` con `task_name` y `message`, y el modelo se
hereda; `--model` no aplica. La integración de Codex (`.codex/hooks.json` y
`.codex/config.toml`) abre su sesión al arrancar, le da el paso que toca al
abrir, tras compactar y, en cada mensaje, sólo lo que cambió (1.8.6), registra
los agentes que abre y lo que gastan, y lleva la autonomía.
El `PreToolUse` instalado aplica el gate de escritura y la guarda de Git a las
herramientas que reconoce; la identidad y las credenciales de un run de rol se
resuelven desde su entorno.

Codex sólo carga los hooks de un proyecto de confianza y después de aprobarlos
en `/hooks`; la aprobación va ligada al hash del hook, así que un `upgrade` que
lo cambia pide revisarlo otra vez. Nilo se lo pregunta a Codex (`hooks/list` de
`codex app-server`, sin modelo ni cuenta) en `nilo doctor`, al instalar, al
actualizar y antes de darle un rol: sólo dice «protegido» si Codex confirma que
lo aprobado es lo de hoy, y con un Codex que no contesta, «sin comprobar». Una
conversación que ningún hook abrió lo dice en su primera orden de Nilo, una vez
(`NILO-CODEX-UNPROTECTED`). En Windows el hook usa `commandWindows` con
el operador `&` de PowerShell; hasta 20.x el comando genérico fallaba allí.

### Lo delicado en Codex

Un hook de Codex no sabe preguntar, y si contesta `ask` la orden corre. Desde
1.8.6 el hook reconoce la orden delicada, la guarda en `~/.nilo/delicate-orders`
y pone en su lugar `nilo delicate:run ID 'la orden'`, la única con regla
`prompt`: Codex se la enseña al propietario en su ventana y, con el sí, Nilo
corre la original una vez. Codex corre encerrada incluso la que se aprobó; si el
encierro no deja, el modelo recibe que la repita con `require_escalated`, y
`PermissionRequest` evita que se pregunte dos veces por lo mismo. Sólo se usa si
el turno pregunta y contesta el propietario (`approval_policy`,
`approvals_reviewer`) y la conversación nació con las reglas ya puestas. Una
regla no prueba que Codex pregunte: en Windows no entiende una orden con una
palabra que empieza por cifra y sigue con letras, como un id de sesión, y
entonces no le aplica ninguna. Por eso el hook pone esos valores entre comillas,
y `delicate:run` sólo hace lo que `PermissionRequest` apuntó que se iba a
preguntar (`DELICATE-UNASKED`). Si no
(aprobación `never`, el chat, lo desatendido, un Codex anterior a 0.159.0), la
orden se niega y el permiso se pide en el Human-Gate, como hasta 1.8.5.

### El encierro de Codex

En su modo normal Codex sólo deja escribir en la carpeta del proyecto, y ni
siquiera en `.git` o `.codex`. Nilo guarda fuera lo que es del equipo
(`~/.nilo`), así que `.codex/rules/nilo.rules` deja pasar sus órdenes, igual que
`Bash(nilo:*)` en Claude Code. Sólo vale para una orden de Nilo suelta: unida a
otra, con una tubería, una redirección o una variable, corre encerrada entera, y
si el sistema le niega algo lo dice (`CODEX-SANDBOX`). Como en Claude Code,
también corre fuera lo que esa orden ejecuta: las pruebas de una unit o de un
bloque, el Docker del proyecto, las pruebas del sistema publicado y el
despliegue, cada una con sus propias comprobaciones y permisos.

Guardar en git no lleva regla: una de tipo `prompt` pregunta y aun con el sí corre
la orden encerrada, y con la aprobación en `never` la rechaza. Cuando el encierro
frena a git, el hook le dice al modelo que repita la orden pidiendo salir
(`require_escalated`), y es Codex quien se lo pregunta al propietario.

## Agentes de otro proveedor (21.2.0)

Un subagente es siempre del proveedor de la sesión: lo crea el host con su
herramienta. Un agente externo es la CLI de otro proveedor instalada en la
máquina, que Nilo arranca sin interacción para una tarea concreta, con la cuenta
del propietario en ese proveedor. `src/agents/external-agents.mjs` es el dueño
de su catálogo (`EXTERNAL_AGENTS`): cómo se invoca cada una, con qué argumentos
fijos por acceso, si confina la escritura y con qué versión se contrastó.

- `nilo external:list [--session-id ID] [--initiative ID]` observa cuáles están
  instaladas (arranca su `--version`) y dice sus fortalezas, cuál es el propio
  proveedor de la sesión y el estado del permiso en la initiative.
- `nilo external:run --session-id ID --initiative ID --provider P (--task TEXTO
  | --task-file FICHERO) [--write] [--timeout-min N]`: sólo la sesión del
  orchestrator, sólo otro proveedor y sólo en la initiative de la sesión, si
  está ligada a una. La CLI tiene que estar instalada antes de pedir nada.
- **Permiso por initiative.** Es una autorización del Human-Gate de esa
  initiative con clave `external-agent:<proveedor>` y `retains: false`: no
  retiene ninguna unit, sólo espera la llamada. La añade Nilo la primera vez
  (`EXTERNAL-CONSENT-PENDING`); «No autorizar» vale para toda la initiative
  (`EXTERNAL-CONSENT-DENIED`); otra initiative no la tiene y la vuelve a pedir.
  El gate del proyecto no vale: sobreviviría a las initiatives.
- **La tarea va por stdin**, precedida de la marca `Eres un agente externo de
  Nilo`. En Windows las CLIs de npm son shims `.cmd` que sólo arrancan con
  shell: en la línea de comandos sólo van argumentos fijos y rutas relativas que
  Nilo genera y comprueba, nunca texto del usuario.
- **Registro.** `.Nilo/runtime/external/<run>/run.json` guarda sesión,
  initiative, proveedor, versión de la CLI, acceso, confinamiento, la pregunta
  que lo autorizó, estado (`RUNNING`, `COMPLETED`, `EMPTY`, `FAILED`,
  `TIMED_OUT`), código de salida y lo producido, junto a `stdout.log` y
  `stderr.log`. El límite de tiempo mata el árbol de procesos.
- **El estado dice lo que Nilo comprobó (21.2.1, #97).** `COMPLETED` es que la
  CLI terminó con código 0, no que la tarea saliera: el resultado lo dice en
  `review` y manda leer `last_message`, que es su informe. Un `--write` que
  termina con 0 sin dejar nada en `out/` es `EMPTY`, con `why` y el final de
  stderr, y el comando sale con 1.
- **El aislamiento se observa (21.2.1, #97).** Para la CLI que confina con un
  sandbox propio, el catálogo declara el comando que demuestra que arranca
  (`confinementCheck`). `detectExternalAgent` lo ejecuta, y `confinement` de
  cada acceso es lo observado: `enforced`, `unavailable` (sale con otro código;
  la salida va en `confinement_check`) o `unverified` (no se pudo comprobar).
  `external:run` no lanza un run cuyo límite declarado no se observó
  (`EXTERNAL-CONFINEMENT-UNAVAILABLE`), antes de pedir permiso y sin crear run.
- **El proceso externo no orquesta.** Lleva `NILO_EXTERNAL_RUN` en su entorno:
  los hooks de orquestación (sesión, contexto, autonomía, métricas de
  subagentes) no actúan en él; los de protección (write gate, git guard, claim,
  credenciales) sí. El adaptador le dice que siga sólo su instrucción.
- **Lo producido es un insumo.** Con `--write` trabaja en el `out/` de su run,
  la única parte del run que un agente puede escribir (`HARNESS_AREAS`).
  Llevarlo al proyecto es trabajo de una unit, con su claim, su reserva y su
  auditoría.

| Proveedor | Lectura | Escritura (`--write`) | Contrastado con |
|---|---|---|---|
| Codex | `codex exec --json --sandbox read-only` (confinado) | `--sandbox workspace-write` en `out/` (confinado) | Codex CLI 0.159.0 |
| Claude | `claude -p --output-format json --permission-mode dontAsk --session-id <uuid>` (confinado) | `--permission-mode acceptEdits` en `out/` (instruido) | Claude Code 2.1.319; la salida JSON y la sesión, 2.1.322 |
| Gemini | `gemini --approval-mode default` (instruido) | `--approval-mode auto_edit` en `out/` (instruido) | sin contrastar |

Evidencia: en Windows, un run de lectura real de Codex 0.159.0 desde una sesión
Claude y otro de Claude Code 2.1.319 desde una sesión Codex pidieron el permiso,
leyeron un fichero del proyecto y no abrieron ninguna sesión de orchestrator.
Gemini no estaba instalado: su invocación sigue sin evidencia.

Confinamiento observado (21.2.1). Claude y Gemini no tienen comprobación: su
límite es el modo de permisos de la CLI o la instrucción, como se declara.

| Host | CLI | `codex sandbox -- node --version` | `confinement` |
|---|---|---|---|
| Windows 11 | Codex CLI 0.159.0 | sale 0 | `enforced` |
| Ubuntu 24.04 con `kernel.apparmor_restrict_unprivileged_userns=1` | Codex CLI 0.164.0-alpha.11.1 | `bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted`, sale 1 | `unavailable`: sin la autorización del propietario el run no se lanza (21.3.0) |
| macOS | — | sin evidencia | — |

### Cuándo, cómo terminó y qué pasa si se corta (21.3.0)

Hasta 21.2.x usar otro proveedor dependía sólo del criterio del orchestrator, y
cualquier final se reducía al código de salida. Los dueños, por pregunta:

- **¿Quién sabe hacer qué?** `src/agents/external-capabilities.mjs`: un
  vocabulario cerrado (`image-generation`, `long-context`, `long-reasoning`,
  `code-review`), cada capacidad con el acceso de su run. El catálogo declara
  las de cada proveedor, también cuando es el de la sesión.
- **¿Qué necesita una unit?** Su `needs_external { capability, required,
  purpose }` (schema 1.6.0, clase `planning`). `work:add` y `work:update`
  dicen quién lo cubre (`planExternalNeed`): el proveedor de la sesión, o el
  primero instalado que lo tiene, con su permiso en el Human-Gate.
- **¿Qué hace `next`?** `externalNeedStep` (`src/agents/external-need.mjs`),
  una sola regla y sin arrancar ninguna CLI: el run antes de delegar el rol,
  reanudar, otro proveedor, esperar sólo esa unit o seguir sin el insumo con la
  decisión registrada, siempre con `external.max_attempts`.
- **¿Cómo terminó?** `src/agents/external-failures.mjs`: la salida
  estructurada de la CLI, después el código de salida y, al final, los
  patrones del catálogo (`endings`, con `verified`). Un mensaje desconocido es
  `FAILED`.
- **¿Sigue vivo?** `src/agents/external-runs.mjs`: el almacén de runs, el
  latido y `markStaleRuns`, que llaman `next`, `external:list`,
  `external:run` y `external:status`.
- **¿Se puede lanzar ese proveedor?** `src/agents/external-providers.mjs`: su
  pausa, si la última detección lo encontró y su aislamiento observado
  (`.Nilo/runtime/external/providers/`, sólo de la CLI).

| Final | Qué dice | Consecuencia |
|---|---|---|
| `COMPLETED` | la CLI terminó bien (con `--write`, dejó algo) | levanta la pausa del proveedor; `next` delega el rol con el insumo |
| `EMPTY` | `--write` terminó bien sin dejar nada | se relanza de cero |
| `EXHAUSTED` | agotó el cupo de la cuenta (`resets_at` si lo dijo) | pausa hasta `resets_at` o `external.pause_minutes` (60); se reanuda al vencer |
| `AUTH` | la sesión de la cuenta en la CLI no está iniciada o caducó | pausa sin plazo hasta que una detección la ve iniciada; lo hace el propietario |
| `UNAVAILABLE` | la CLI no arrancó o el servicio no respondió | se reanuda o se relanza, dentro del tope |
| `TIMED_OUT` | Nilo lo detuvo al cumplirse `--timeout-min` | se reanuda, dentro del tope |
| `INTERRUPTED` | murió su supervisor: señal (la registra él) o sin latido (la marca el lector, que cierra a su agente si el supervisor ya no existe) | se reanuda, dentro del tope |
| `FAILED` | cualquier otro error | se relanza de cero con los borradores en la tarea |

Lo que deja un run que no terminó bien es `partial`. «Se reanuda» exige la
sesión del proveedor guardada (`provider_session`): `external:run --resume RUN`
la continúa y escribe en el mismo `out/`.

| Proveedor | Salida estructurada | Sesión | Reanudar | Sesión iniciada | Sin aislamiento |
|---|---|---|---|---|---|
| Codex | `--json`: `thread.started`, `item.completed`, `turn.completed`, `error`/`turn.failed` | `thread_id` que da la CLI | `codex exec resume <id> -` (el sandbox con `-c sandbox_mode=…`) | `codex login status` sale 0 | `--sandbox danger-full-access`, con autorización |
| Claude | `--output-format json`: `is_error`, `subtype`, `api_error_status`, `result`, `session_id` | `--session-id` que fija Nilo | `claude -p --resume <id>` | `claude auth status` (`loggedIn`) | — (no confina con sandbox) |
| Gemini | — | — | — | — | — |

Evidencia (2026-11-11, Windows): un run trivial real de Codex 0.159.0 y otro de
Claude Code 2.1.322 dieron esa salida, y su reanudación continuó la misma
sesión. El stderr del run sano de Codex traía un `AuthRequired` de un servidor
MCP ajeno: por eso los patrones se aplican al mensaje de error estructurado y
sólo sin él al stderr. No hay muestra real de un agotado ni de una sesión
caducada: sus patrones quedan `verified: null` y en Claude manda
`api_error_status` (429, 401/403, 5xx).

**Correr sin aislamiento (K5, #97).** Si el sandbox de Codex no arranca, la
única vía es la autorización `external-agent-unconfined:<proveedor>` del
Human-Gate de la initiative, que Nilo añade junto con el permiso del proveedor
(también al planificar) y que dice el riesgo en palabras corrientes. Concedida,
el run usa el modo sin aislamiento del catálogo (`unconfined`), declara
`confinement: "none"` y la instrucción le pone el límite; denegada, el
proveedor no se usa sin aislamiento en esa initiative y espera al arreglo de la
máquina. Nunca se deduce de la configuración del usuario.

**Por qué no arranca y su arreglo (#98, 21.4.0).** El catálogo declara qué usa
el sandbox por debajo en cada plataforma (`confinementCheck.helper`: en Codex,
`bwrap` en Linux). `diagnoseConfinement` (`src/agents/external-confinement.mjs`)
saca la causa de hechos de la máquina, nunca del texto del error:

| Causa | Hechos | Arreglo |
|---|---|---|
| `userns-disabled` | `kernel.unprivileged_userns_clone` = 0 o `user.max_user_namespaces` = 0 | el ajuste de `sysctl`, que vale para toda la máquina |
| `apparmor-userns-restricted` | `kernel.apparmor_restrict_unprivileged_userns` = 1 | un perfil de AppArmor con `userns` sólo para la ruta real de `bwrap` |
| `null` | otro caso, o la prueba directa del ayudante sale 0 | ninguno: no se inventa |

La prueba directa (`bwrap --ro-bind / / --unshare-user --unshare-net true`)
separa el bloqueo del ayudante del de la CLI. No se pudo contrastar en el host
de desarrollo (`verified: null`). El perfil es el que verificó el reportero en
Ubuntu 24.04 con AppArmor 4.0.1 y bubblewrap 0.9.0. Nilo lo escribe en
`.Nilo/runtime/external/host/apparmor-bwrap` y entrega los pasos sin
ejecutarlos. Si ya hay un `/etc/apparmor.d/bwrap`, propone revisarlo, no
sobrescribirlo. El rechazo del run, la pregunta del Human-Gate (en palabras
corrientes) y `next` recomiendan ese arreglo antes que correr sin aislamiento.
La causa queda en el estado del proveedor (`confinement_cause`), así que `next`
la dice sin arrancar nada.

### Un run vive con su supervisor y se sigue por su registro (21.5.0, #99)

Hasta 21.4.0 el proceso que lanzaba un run era a la vez quien lo supervisaba y
el único canal de su resultado (su stdout). Para no bloquear, la sesión lo
lanzaba con la herramienta de segundo plano del host: si esa herramienta lo
cerraba, el run moría con él, y su final sólo lo veía quien leyera ese stdout.
`next` veía el run de una unit que lo declaraba (`needs_external`), no el de
otra. En #99 un `pgrep -f` que coincidió con su propia línea de comandos dio por
vivo dos horas un run terminado.

- **Supervisor.** `external:run` hace en primer plano todo lo que puede
  rechazar (permiso, pausa, aislamiento, run vivo duplicado), escribe el run
  `RUNNING` y arranca `nilo external:supervise --run RUN` fuera del árbol de
  quien llama: un proceso intermedio lo lanza desacoplado y sale, así que ni
  matar el árbol de quien lanzó (`taskkill /T`) ni su grupo de procesos lo
  alcanzan. El supervisor se nombra en `runner`, late, corre la CLI con su
  límite y cierra el run (`closeExternalRun`); su stderr va a
  `supervisor.log`. El informe sale sólo del registro (`externalRunReport`).
- **Esperar.** Sin `--background`, `external:run` espera leyendo el registro y
  devuelve el mismo informe que antes. Con `--background` devuelve `run_id` y
  `status_command` al instante. `external:status --run RUN [--wait]` dice el
  estado (latido, tiempo corrido, límite, lo producido) o el informe del run
  terminado; `--id` y `--initiative` listan los resúmenes.
- **Entregado.** Un run nace con `delivered_at: null` y lo fija la respuesta que
  lleva su informe. Un run anterior a 21.5.0 no tiene el campo: su informe viajó
  por el stdout de quien lo lanzó.
- **`next`.** `unitRunsStep` (`src/agents/external-need.mjs`) lee el registro
  de toda unit, con o sin `needs_external`, antes que `externalNeedStep`: con
  un run vivo la unit espera (`external:status --run RUN --wait`); con uno
  terminado sin entregar, el paso es leerlo antes de delegar su rol.
  `external_runs` lista los vivos y los sin entregar, también los de sólo una
  initiative.
- **Aviso.** La primera vez que `next` corre con la sesión del orchestrator
  tras el final de un run sin entregar, lo nombra en `external_finished` y anota
  `announced_at`: el hook de contexto de Claude Code lo inyecta al abrir sesión o
  en el turno siguiente. En Codex, sin ese hook, lo trae el `next` del
  orchestrator. La vista y los subagentes no consumen el aviso.
- **Escritura entre procesos.** En Windows, reemplazar un fichero que otro
  proceso lee falla con EPERM mientras dura la lectura: `writeTextAtomic`
  reintenta ese reemplazo con un tope de unos 2 s y, pasado, da el error.
- **Riesgos que quedan.** En Windows, un proceso huérfano conserva el pid de su
  padre muerto: un `taskkill /T` sobre un pid reutilizado podría alcanzarlo. Si
  el host termina con un job de Windows que mata a sus miembros, el supervisor
  muere con él; en los dos casos el latido lo marca `INTERRUPTED` y el run se
  reanuda.

## Compatibilidad por host

Qué garantía tiene un hook de Nilo en cada proveedor. Sale del modelo de hooks
(`src/agents/hooks.mjs`) y `agents:doctor` la imprime para la instalación;
una prueba exige que esta tabla coincida. «hook» dice que Nilo lo instala, no
que el host lo ejecute: eso depende de la confianza, la aprobación y la
versión. «no soportado» dice que la garantía no existe en ese proveedor.

| Garantía | Claude Code | Codex |
|---|---|---|
| `session` | hook | hook |
| `context` | hook | hook |
| `autonomy` | hook | hook |
| `subagent` | hook | hook |
| `limit` | hook | hook |
| `usage` | hook | hook |
| `claim` | hook | hook |
| `credentials` | hook | hook |
| `write` | hook | hook |
| `git` | hook | hook |
| `memory` | hook | no soportado |
| `manual` | hook | hook |

Los eventos de Codex se contrastaron con Codex CLI 0.159.0 y 0.180.0
(Windows): `SessionStart`, `UserPromptSubmit`, `PreToolUse`,
`PermissionRequest`, `PostToolUse`, `PreCompact`, `PostCompact`,
`SubagentStart`, `SubagentStop`, `Stop`, `SessionEnd` e `Interrupt`. Nilo usa
`SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PermissionRequest`, `PostToolUse`, `SubagentStart`,
`SubagentStop`, `Stop` y `SessionEnd`; los demás existen en el host y Nilo no los instala, así que no se le atribuyen. El
`PreToolUse` de Codex (`apply_patch|Bash`) es la protección del run de un rol
(22.8.0): gate de escritura y guarda de Git con la misma política que Claude.
Desde 1.8.6 también completa las credenciales de una orden de Nilo, si ese Codex
deja que un hook cambie la orden (`CODEX_ABILITIES`, `#agents/codex-host`).
Desde 1.3.0 el `PostToolUse` de Bash liga el claim
que toma un subagente nativo de Codex a su `agent_id`, como en Claude: el gate
lo exige. Las credenciales del run no son un hook en Codex: salen de su entorno
(`NILO_EXTERNAL_RUN`, `NILO_ROLE_AGENT`).

Codex espera a los hooks en cada orden, y en Windows abre un PowerShell para
cada uno. Desde 1.8.6 hay uno antes y uno después: el de antes lleva el mismo
filtro que en Claude Code y no arranca Nilo si la orden no le concierne (un
parche se mira siempre), y el de después liga la reserva, entrega el manual y
dice cómo seguir si el encierro frenó a git, en un solo proceso. Medido el
2026-12-30 con Codex 0.180.0 y un modelo falso, siete veces `echo hola`: 0,7 s por
orden sin Nilo, 3,0 s con 1.8.5 y 2,0 s con 1.8.6. De lo que queda, 1,1 s son los
dos arranques de PowerShell.

Cada host limita además lo que puede durar un hook. Codex recorta `SessionEnd` e
`Interrupt` a 3 segundos y avisa al abrir si la configuración pide más
(contrastado en el código de Codex CLI 0.180.0). Desde 1.7.1 ese máximo está en
`HOST_EVENTS`, y ni el generador ni el estado de la integración pasan de él:
`SessionEnd` de Codex se instala con 3 s y los demás conservan su plazo. El
cierre espera por el candado de los leases 0,5 s como mucho, para acabar dentro.
Codex calcula con el plazo recortado la huella que se aprueba en `/hooks`, así
que actualizar no pide aprobar de nuevo.

### Evidencia

| Host y versión | Qué se comprobó | Cómo | Estado |
|---|---|---|---|
| Codex CLI 0.159.0, Windows | carga de `AGENTS.md` en la raíz y desde un subdirectorio, coexistencia con instrucciones previas y `AGENTS.override.md`, tras `init` y `upgrade --apply` | ejecución real en proyectos temporales | verificado |
| Codex CLI 0.159.0, Windows | `SessionStart` con `commandWindows`, aprobado en `/hooks`: entrega el `--session-id` y registra la sesión `provider=codex` | ejecución real en un proyecto temporal | verificado |
| Codex CLI 0.159.0, Windows | `UserPromptSubmit` y `Stop` cargados por el host | — | pendiente: exige aprobar los hooks |
| Codex CLI 0.159.0, Windows | run de un rol en un proyecto de confianza: `apply_patch` dentro de la reserva pasa, fuera la extiende, sobre `.Nilo/config.json` se deniega; `git add` y `git commit` se deniegan y `git status` no; `nilo` resuelve agente, claim y delegación del entorno; un servidor en loopback responde sin `--sandbox` fijo | ejecución real con `codex exec` en un proyecto temporal de confianza (hooks sin aprobación persistida, `--dangerously-bypass-hook-trust` sólo en la prueba) | verificado |
| Codex, Windows y POSIX | cada hook de `.codex/hooks.json` por PowerShell (`commandWindows`) o `sh` (`command`) con arranque, reanudación, limpieza, compactación, turno y cierre; salida contra lo que Codex acepta; CLI desaparecido | `test/codex-hooks-host.test.mjs` (simulación del host; se omite con el motivo si falta el shell) | simulado |
| Codex CLI 0.180.0, Windows y Linux; 0.159.0, Windows | hooks sin aprobar y aprobados, orden delicada con sí, con no y con `never`, y encerrado en el proyecto: Nilo, git y la orden aprobada | `test/codex-real.test.mjs`: el Codex de verdad con un modelo falso, sin cuenta; se omite si no hay Codex | verificado |
| Codex CLI 0.180.0, Windows y Linux | un agente abierto por Codex, con las dos versiones de su herramienta: queda ligado a su delegación, escribe en su reserva y no en otra, y su consumo consta | `test/codex-real.test.mjs` | verificado |
| App de escritorio de Codex, macOS y Linux reales | — | — | pendiente |
| Claude Code | hooks, write gate, credenciales y subagentes | `test/claude-hooks.test.mjs`, `test/credential-hook.test.mjs` y `test/codex-lifecycle.test.mjs` con los handlers generados | simulado |
| Claude Code, Windows sin Git Bash | hooks en exec form lanzados sin shell; guardas de shell sobre la herramienta `PowerShell`; statusline bajo PowerShell y Git Bash | `test/claude-hooks.test.mjs` (los hooks y la statusline se ejecutan como los lanza el host) | simulado; el recorrido limpio de 1.3.0 mostró que la forma anterior no corría |

Un proyecto consumidor que no puede usar Nilo lo investiga sin cambiar el
código de Nilo. Si el ejecutor falla antes de iniciar el comando (por ejemplo,
falta `codex-code-mode-host`), es un incidente del entorno, no un resultado ni
un fallo de Nilo: se diagnostica en sólo lectura (`AGENTS.md`, `.codex/hooks.json`,
`.Nilo`, `nilo doctor`) y, sin ninguna herramienta de lectura, el agente declara
el límite y pide la evidencia mínima (`codex --version` y la salida de `nilo
doctor`). El adaptador raíz lo dice.

### Migración a 21.0.0

- `upgrade` reescribe el bloque gestionado de `AGENTS.md` sólo si coincide con
  el hash del manifiesto; lo ajeno fuera del bloque se conserva y un bloque
  alterado o sin procedencia se rechaza en vez de sobrescribirse.
- Los hooks de Codex cambian de comando: Codex pide aprobarlos otra vez en
  `/hooks`.
- Los registros de subagentes vivos con nombre saneado que guardan su
  `session_id` se migran a la clave con hash; un conflicto detiene el
  `upgrade` (`SESSION-MIGRATION-CONFLICT`) y los que no prueban su identidad
  quedan intactos e inactivos, señalados como pendientes de revisión.
- Las sesiones abiertas antes de 21.0.0 tienen la capacidad `unknown`: hay que
  declararla con `session:capability` antes de delegar.
- Las delegaciones anteriores se leen; las nuevas nacen `PREPARED`.

## Agente UI/UX y rutas de interfaz

El agente UI/UX (`ui-ux`, 14.0.0) sustituye al product-designer, que sólo
especificaba y dejaba que otro rol escribiera lo que se ve. Es dueño de todo lo
que ve el usuario: lo diseña (una unit general en `diseno`) y lo implementa (una
unit `kind: code` en `desarrollo`, con el mismo ciclo de código que el
developer), con un prompt de creatividad desbordante, en Opus high (hasta 19.x,
en max).

Las rutas de interfaz las declara la sesión al planificar, con `nilo ui:paths --path PATTERN`
(`config.ui.paths`). Con ellas, `work:add` y `work:update` rechazan una unit de
otro rol que las escribe (`UI-PATHS-RESERVED`), y el gate de escritura deniega
esas rutas a quien no trabaja una unit del agente UI/UX.

## Agente hack y prueba activa

El agente hack (`hack`, 14.0.0) sustituye al security-adversary con el mismo
contrato L5, en Opus max. Su prueba activa la autoriza el propietario en el
Human-Gate de la initiative: su claim lo exige, y si no hay pregunta Nilo la
añade y la unit espera; un «No autorizar» impide la prueba. Sale el recibo
sellado de 24 h (`security:authorize|verify`), que repetía esa autorización.

## Explorer

El `explorer` (20.0.0) explora el proyecto: es de sólo lectura, delegable y
trabaja en Sonnet medium. `nilo explore --session-id ID` abre una unit suya por
grupo de dimensiones (`infraestructura`: topología, despliegue y operación;
`datos-seguridad`: datos y seguridad; `codigo`: arquitectura, pruebas,
metodología, prácticas e interfaz), en un mismo bloque para lanzarlas en
paralelo. Registra cada conclusión como hallazgo con su evidencia y no escribe
fuera de `.Nilo/`. La clasificación (`explore:classify`) y `explore:apply` los
hace la sesión con su `--session-id`. Hasta 19.x había una unit del planner por
dimensión.

## Límites de seguridad y operación

- La fuente de verdad es `.Nilo/roles/catalog.json` y la matriz del runtime,
  no una carpeta del proveedor.
- No uses `general-purpose` para un rol Nilo.
- No declares una delegación completada sólo porque existe el archivo de
  delegación; conserva evidencia del resultado real del agente.
- Un override global de un proveedor puede prevalecer sobre perfiles locales.
  Revísalo en la configuración del proveedor si el modelo observado no
  coincide con `model` y `effort` de la delegación.

## Planificación: árbol semántico y units de código

Planifica la sesión del orchestrator (20.0.0). El procedimiento vigente está en
la guía `planning` (`nilo guide planning`), que `next` adjunta a cada paso de
planificación: el árbol, las units de código, el perfil de ejecución y cómo
decidir. El prompt del orchestrator sólo la nombra. Hasta 19.x eso lo decía el
prompt del planner (`.Nilo/prompts/planner.md`), que `upgrade` quita con su
perfil nativo. Lo que explica cómo se llegó al contrato vive aquí.

- Desde 5.0.0 toda unit nace ubicada en el árbol. `UNASSIGNED` dejó de ser un
  destino de creación y `work:add` rechaza la ubicación omitida con
  `UNIT-PLACEMENT-REQUIRED`. Las units anteriores a 5.0.0 se consultan con
  `nilo work:review` (hasta 13.0.0, `work:placement`) y se reubican con `work:update` y `placement`
  (hasta 10.0.0, `work:place --apply`).
- Desde 10.0.0 hay un CRUD de units (del planner hasta 19.x, de la sesión
  desde 20.0.0): `work:add` crea (y guarda
  `created_by`), `work:show` lee, `work:update` cambia cualquier campo suyo con
  una sola constancia en `changes[]` y `work:remove` retira lo que no entregó
  (`REMOVED`). El almacén sólo cambia por esos comandos: un diario registra cada
  escritura y lo que cambió por fuera es `WORK-STORE-OUT-OF-BAND`.
- Desde 7.0.0 quien planifica no elige ids: nombra la initiative con un slug y Nilo
  numera fases, bloques y units por initiative desde `000`.
- Desde 9.0.0 el árbol es Initiative → Fase → Bloque → Unit: la sesión salió y
  los números de bloques y units no cambiaron. Las fases son las etapas del
  trabajo (`exploracion`, `planeacion`, `diseno`, `desarrollo`, `verificacion`,
  `entrega`), cada una con sus roles y tipos de unit, y se abren en orden: una
  unit `READY` de una fase posterior espera a que la abierta esté en `DONE`. No
  hay topes ni mínimo por nivel: un bloque de una unit se lanza y se audita
  (15.0.0). El prompt enseña la tabla y el código la hace
  cumplir (`src/work/phase-kinds.mjs`).
- La sesión investiga y planifica: antes de fijar el write-set de una unit lee
  el código que toca. El architect se retiró en 9.0.0 y el planner en 20.0.0:
  arrancaba sin la conversación y reconstruía lo que la sesión ya sabía.
- La sesión decide también lo que llega escalado: escalaciones, runs sin
  arreglo, units `BLOCKED`, seguimientos de un bloque, reestructurar un árbol y
  units que escriben fuera de la instalación. `next` le da esos pasos a ella.
- Una unit de código se juzga ejecutando su `acceptance.test_command`; por
  eso `kind: "code"` no admite `deliverable: report`: un informe no se juzga
  ejecutando nada.
- `code:unit:validate` devuelve `warnings` cuando un criterio de aceptación o
  una invariante nombra una ruta que el write-set no cubre o que
  `forbidden_paths` prohíbe, y `scope_notes` con cada `forbidden` que recorta
  un `write` (20.1.0); `work:add` y `work:update` las devuelven también. Un
  `forbidden` que contiene todo el `write` se rechaza.

### Contenido del brief del developer

`nilo code:run:brief` se deriva sólo de la unit persistida y de la evidencia de
la ronda anterior, en este orden: tarea y resultado, archivos exactos a
modificar, lectura relevante y acotada, no-objetivos, contrato, guía,
aceptación y comando, salida requerida y —sólo en un retry— diff y hallazgos
de la ronda previa. La salida requerida coincide campo por campo con la que
valida `code:run:develop`: `summary`, `files_changed`, `assumptions` y
`direct_tests` (`command`, `exit_code`, `stdout`, `stderr` reales). El brief no
concede lectura ni escritura y no altera el write-set. Cuando la lista de
lectura excede el límite se prioriza lo que el contrato nombra y el developer
pide ampliación justificada en vez de adivinar. La ronda fija al abrirse el
orden de lo que rodea a lo que se escribe según la memoria del proyecto (las
otras fuentes que citan las entradas que hablan de lo que se escribe), y así
`prompt_sha256` sigue siendo el del brief entregado. La lista no señala ficheros
con nombre sensible.

`code:run:brief` es el alias del brief de developer de `nilo brief`, que añade
las entradas de la memoria que citan lo que la unit lee o escribe. Los demás
roles tienen el suyo: auditor (candidato, checks, aceptación, memoria y
`direct_tests` marcados como no verificados), debugger (rondas fallidas, clase,
hipótesis y rangos de línea) y el agente UI/UX, el mismo que el developer. El
del planner se retiró con él en 20.0.0. Cada brief tiene
presupuesto en bytes y declara lo que omitió y cómo pedirlo.

## Perfil de ejecución

Toda unit `kind=code` nace con un `execution_profile` que explica por qué es
rutina (`execution`) o control (`control`): cuánto control necesita la unit.
Desde 20.0.0 no elige modelo, que es sólo del rol. Lo observable
(`scope.max_files_changed`, `scope.modules`, `acceptance.commands` y `route`) lo
deriva el arnés del `code_unit`; quien planifica declara sólo lo semántico
(`deterministic`, `ambiguity`, `architecture_dependency`) con justificación.
Un perfil editado a mano deja de coincidir con lo derivado y la unit no se lee
(`EXECUTION-PROFILE-STALE`).

Reglas cerradas, sin puntaje: `execution` sólo si la unit toca como máximo 3
archivos en un módulo de producto (las rutas de prueba —un segmento `test`, `tests` o
`__tests__`, o un fichero `*.test.*` / `*.spec.*`— no cuentan como módulo y se listan
en `scope.test_modules`; una unit sólo de pruebas cuenta su módulo), su aceptación es un comando declarado determinista, la
ambigüedad es baja y no depende de arquitectura. Cualquier otra señal, o su
ausencia, la lleva a `control` y queda nombrada en `reasons`.

`delegation:add` devuelve la ruta en `routing` con su origen (`declared` o
`legacy-conservative`). Una unit de código anterior a 5.5.0 no tiene perfil: se
enruta a control hasta que la sesión lo declare con `nilo work:update` y
`execution_profile`; no se migra en silencio.

`index.json` es una vista derivada de lo archivado, y el gate de escritura
deniega editarla: se regenera desde el historial. Lo vivo no se copia en ningún
sitio: `work:search` lo lee de las units.

La autoridad de planificación es la sesión del orchestrator (20.0.0):
`work:add`, `work:update`, `work:remove` y `work:plan:write` escriben cualquier
initiative con su `--session-id`, sin claim de contexto ni delegación. Hasta
19.x el claim de planificación del planner era el cerrojo de su initiative
(`--planning-context`, `PLANNING-AUTHORITY-CONTEXT-MISMATCH`); hoy
`--agent-id`, `--claim-id`, `--delegation-id` y `--planning-context` en esos
comandos se rechazan con `PLANNING-AUTHORITY-PLANNER-RETIRED`. Tampoco queda el
límite de 15.0.0 a 19.x, que dejaba a la sesión sólo una unit suelta en su
propio bloque. `created_by` guarda la sesión como constancia.

El gate de escritura juzga contra las reservas vivas y sabe quién escribe por el
`agent_id` del hook. El subagente que trabaja una unit escribe en su reserva y,
fuera de toda reserva viva, la extiende: la ruta se suma a su reserva y su
entrega dice por qué la tocó. La reserva de otra unit se deniega con la unit y
su agente. El orchestrator, sin unit propia, escribe sólo fuera de las reservas
vivas. Nunca pregunta, porque preguntar paraba el flujo a esperar a alguien que
puede no estar, y nunca autoaprueba (21.0.0): lo que no deniega lo decide el
host, y la extensión de una reserva se le cuenta al agente como contexto. Hasta
20.x respondía `allow` y saltaba la evaluación de permisos del host.

En `.Nilo/` no hay reservas: decide la tabla de propiedad (21.1.0). Lo que
redacta un agente (`runtime/planning/`, `runtime/evidence/`,
`exploration/drafts/`, la memoria, `docs/`, las respuestas del Human-Gate y,
desde 21.2.0, el `out/` del run de un agente externo) lo
decide el host; lo que sólo cambia la CLI (instantáneas, claims, runs, hooks,
configuración, el perfil del propietario…) se deniega con el comando que lo
cambia. El gate sólo ve Edit, Write y NotebookEdit: lo que llega por Bash se
detecta al leerlo (diarios, objetos verificados y hooks comparados con lo que
genera Nilo), y la barrera dura contra el mismo usuario del sistema es del host.

## Taxonomía de fallos de auditoría

Cada FAIL o BLOCKED de una auditoría (`code:block:audit` para el código) guarda
en `audit.classification` una clase única, su origen y las referencias a la
evidencia que la sostiene. El resultado original no se reemplaza: la clase lo
explica.

| Clase | Origen | Cuándo |
|---|---|---|
| `INFRASTRUCTURE` | derivada | un mount que falta, dependencias instaladas que no son las del lockfile, un runner que no puede ejecutar, o una salida que identifica infraestructura de forma inequívoca (produce BLOCKED) |
| `LOCAL_IMPLEMENTATION` | derivada o auditor | fallo funcional o incumplimiento del alcance (rutas prohibidas, límite de ficheros) corregible dentro de la reserva |
| `CROSS_MODULE_REGRESSION`, `SPEC_MISMATCH`, `AMBIGUOUS_REQUIREMENT`, `ARCHITECTURAL_CONFLICT` | auditor | el arnés no puede leerlo del código; se declara con `failure_class` en el check FAIL |

Precedencia: infraestructura medida, clase semántica declarada y, por último,
fallo local. Que un fallo se repita no cambia su clase: lo que acota los
intentos es el presupuesto de 3 FAIL por unit. Hasta 8.1.0 una repetición
(`REPEATED_FAILURE`) escalaba antes de agotarlo; 9.0.0 la retiró.

El auditor no puede declarar `INFRASTRUCTURE`, ni una clase sobre un check
aprobado, ni dos clases distintas en un mismo veredicto; todo eso falla antes de
ejecutar nada. Una clase nunca convierte un FAIL en otro resultado. Los
documentos de run 1.1.0 se leen sin clasificación.

### Lo que reprobó

Al cerrarse un bloque con alguna unit en FAIL se guarda lo que se juzgó (RF1,
1.6.1): `.Nilo/runtime/failures/F-….json` lleva la revisión de la que partía, los
ficheros que cambió el bloque por su sha256 y los fallos de cada unit con su causa;
el contenido va una vez en `objects/`. Los ficheros de credenciales y los de más de
1 MB no se guardan y constan en `omitted`. Se borra a los 90 días. Guardarlo no
decide nada: si falla, el veredicto sale igual y el registro del bloque lo dice en
`failed_candidate`.

### Un fallo que se repite

Cuando cinco units han reprobado sólo por defectos que vio un auditor (causas
`criterion` o `finding`) y nadie los ha revisado, el bloque que se cierra abre el
seguimiento `repeated-failures` y `next` lo da como `REPEATED-FAILURES` con la guía
`repeated-failures` (RF2, 1.6.1). No retiene ninguna unit. La sesión decide cuáles
son el mismo defecto y:

- `nilo failures:check` prueba una comprobación contra cada uno, en un árbol
  aislado: tiene que fallar sobre lo que reprobó y pasar sobre el commit con que la
  unit se aprobó, en al menos dos units. Sólo entonces la registra como validación,
  con `proven_by`, y corre en todo bloque que toque su `scope`, sea cual sea el
  riesgo. Si no, no escribe nada y dice qué pasó con cada fallo.
- `nilo failures:dismiss` descarta los demás con su motivo.

`nilo failures:list` los enseña; con `--all`, también los revisados.

### Lo que un agente no puede cambiar

Ningún subagente ni run de otra IA cambia sus propias protecciones (PX2, 1.8.0): los
ajustes, permisos y hooks de `.claude/`, `.codex/`, `.mcp.json` y `.git/`, y los
comandos de Nilo que los reescriben. El gate lo niega con `AGENT-PROTECTION`; la
sesión del propietario sí puede. Lo que se escribe por la terminal no pasa por el
gate: Nilo compara su huella al terminar cada agente, cada turno del chat y al abrir
una sesión, y avisa de lo que cambió hasta que el propietario lo da por bueno con
`nilo agents:hooks:sync --apply`. Fuera del encierro del chat eso es detección, no
una barrera. Los permisos concretos que el anfitrión añade cuando el propietario
responde «no volver a preguntar» no son un aviso; uno que lo abre todo, sí.

### Lo que no tiene vuelta atrás

Antes de una lista corta de órdenes, Nilo para al agente (PX1, 1.8.0): publicar o
enviar algo en tu nombre, cambiar una base de datos que no parece local, tocar
servicios, permisos o la red del equipo, borrar fuera del proyecto o reescribir lo
publicado, y leer claves de producción. El catálogo es `src/governance/delicate-actions.mjs`.

- **Claude Code**, contigo delante: te pregunta en el momento, con la orden exacta.
- **Codex** y el **chat**: la orden se niega y la pregunta queda en el Human-Gate del
  proyecto. Tu sí vale una vez, para esa orden exacta y en esa carpeta.
- **El run de un rol** y **lo desatendido**: se niega; queda escrito para ti.
- **Leer claves de producción** (`.env.production`, `*.pem`, llaves privadas): se niega
  siempre. El `.env` de desarrollo se puede leer en una sesión normal.

`git push` sin forzar, `npm test`, borrar `dist` o migrar una base local no preguntan, y
`--dry-run` tampoco. Son reglas de texto: evitan un descuido, no a quien quiera
saltárselas con un script. El límite de verdad son los permisos de tu cuenta:
`nilo doctor` (`agent-reach`) dice a qué llega un agente y cómo quitárselo.

### Lo que un agente deja abierto

Lo que un agente lanza por su terminal hereda la marca de su sesión o de su run
externo (RC3, 1.8.0). Cuando esa sesión termina, porque lo dijo o porque su programa
ya no existe, Nilo cierra las pruebas, compilaciones y navegadores sin ventana que
dejó. La marca dice de quién es, no que se pueda cerrar: lo que escucha un puerto o
no se reconoce sólo se enseña, al abrir la siguiente sesión y en `nilo processes:list`,
con la orden que lo cierra (`nilo processes:clean --pid N --apply`), y lo decide el
propietario. Con la duda de si la sesión terminó, no se cierra nada.

Los propios agentes (AG1, 1.8.0): el que lanzó Nilo y perdió a quien lo llevaba se
cierra solo, al abrir una sesión, en cada despertar o al leer su run, y sólo si el
supervisor ya no existe y el agente es el mismo proceso que se apuntó. Los demás
(una sesión tuya olvidada, el servicio de fondo de Codex) salen en `agents` de
`nilo processes:list` con su memoria y desde cuándo, y los cierras tú con `--pid`.

Un contenedor lo arranca Docker y no hereda la marca: sólo es de prueba el que lleva
la etiqueta `nilo.test=<sesión>`, como piden las reglas de cada encargo. Los demás se
cuentan y no se tocan, y ningún volumen se borra.

Saber de qué sesión es un proceso sólo se puede en Linux. En Windows y en macOS Nilo
cierra lo que él mismo corrió y los contenedores con etiqueta, y dice que lo demás no
lo pudo saber.

## Recuperación por clase de fallo

La clase de la auditoría decide la transición (`audit.recovery`, y
`escalation.recovery` cuando el run escala). Un FAIL no vuelve al developer sin
mirar la causa.

| Clase | Transición | Quién actúa | Gate antes de abrir la depuración |
|---|---|---|---|
| `LOCAL_IMPLEMENTATION` | reintento del developer mientras haya presupuesto; luego debugger | developer, luego debugger | — |
| `SPEC_MISMATCH` | reintento sólo si la corrección cabe en el write-set y hay presupuesto; si no, decisión de alcance | developer, o la sesión del orchestrator | `role-decision` si sale del write-set |
| `INFRASTRUCTURE` | bloquea sin consumir ronda | orchestrator con el comando que la resuelve (instalar las dependencias, montar lo que falta); sin un comando concreto, el debugger | `configuration`: `next` lo anuncia primero |
| `AMBIGUOUS_REQUIREMENT` | escala aunque quede presupuesto | sesión del orchestrator | `role-decision` |
| `ARCHITECTURAL_CONFLICT` | escala | sesión del orchestrator | `role-decision` |
| `CROSS_MODULE_REGRESSION` | escala | sesión del orchestrator (alcance) | `role-decision` |

Escalar no consume ronda. Con gate `role-decision`, `code:run:debug:open`
rechaza con `CODE-RUN-DECISION-REQUIRED` hasta que la sesión registre su
decisión con `decision:record --id UNIT --session-id ID --decision TEXT` después
de la escalación; `next` anticipa cada paso (registrar la decisión, reclamar
como debugger). Hasta 19.x la decisión era del planner, delegado. Los nombres
de las rutas (`planner-decision`, `architecture-decision`, `scope-decision`)
son datos persistidos y no cambian: una escalación con actor `planner` (9.x a
19.x) o con la ruta del architect (antes de 9.0.0) se lee igual, y la decide la
sesión. Hasta 7.1.2 ese gate era `owner-decision` y
esperaba al propietario; un run de entonces se lee con el rol de su ruta. Una decisión de
alcance (`scope-decision`) o de requisito (`planner-decision`) cambia lo que
la unit entrega, y el run audita el contrato con que se abrió: tras registrarla,
`next` propone que la sesión la aplique con `work:update`, que sustituye el
contrato y deja constancia en `changes[]`. Si sólo amplía el alcance (más
`write_paths` o `read_paths`, menos `forbidden_paths`, `max_files_changed`
mayor; 20.1.0), el run sigue con su ronda y su presupuesto y, si su última
entrega se reprobó por el alcance y con el nuevo cabe, vuelve a `AUDITING`
(evento `contract-widen`) y el bloque la juzga otra vez. Cualquier otro cambio
cierra el run abierto (`FAILED`, evento `contract-amend`) y, al volver a
delegar la unit, se abre el ciclo con el contrato enmendado. Una limitación aceptada durante el run
(`finding:accept-limitation`) cuenta como esa decisión. Si la decisión mantiene el
contrato, sigue la vía del debugger.

El debugger también se pide a demanda, sin escalación: developer, auditor u
orchestrator abren una sesión (`code:run:debug:open`) sobre una unit en
desarrollo, en auditoría o escalada. La sesión no gasta ronda y vuelve a quien
la pidió: al developer en la misma ronda, con el diagnóstico en su brief, o al
auditor. Cada run tiene 2 sesiones; con ellas gastadas, el run termina `FAILED`
con un dossier de las auditorías y los diagnósticos, y `next` lo lleva a la
sesión del orchestrator: `work:update` si cambia el contrato, o `decision:record`
si lo mantiene; volver a delegarla abre el ciclo siguiente. La política no cambia write-set, riesgo ni
aceptación: sólo elige el siguiente estado y quién actúa; los runs anteriores a
5.5.0 no llevan política y siguen el camino de siempre.

## Trazabilidad y métricas del enrutamiento

`nilo code:run:show` devuelve el documento del run y, además, `routing_trace`:
el perfil de ejecución de la unit, el tier del rol (`reasoning_tier`, que
desde 20.0.0 no baja con la unit), las delegaciones con su `routing`,
cada ronda con la clase del fallo, su origen, las referencias a la evidencia y la
política aplicada, las transiciones y un `outcome` (reintentos, reintento
exitoso, escalación y su ruta, bloqueo por infraestructura). Con eso un run se
reconstruye sin leer conversaciones. `nilo next` lleva en `active.code_run` la
ruta de la unit, la clase de su último fallo y hacia dónde la lleva la política.

`nilo metrics` añade `routing`, con agregados locales: distribución
`execution`/`control`/`legacy_control` de las units de código, fallos por clase,
reintentos intentados y exitosos, escalaciones por ruta y bloqueos de
infraestructura, todo repetido por release en `by_release` (la versión de Nilo
con la que se abrió el run; los runs anteriores a 5.5.0 quedan en `unknown`).

La clase dice quién debe actuar; la causa (FC1, 1.6.1), qué falló. Cada fallo lleva
`cause`, puesta por quien lo escribe: `scope`, `criterion` (lo juzgó el auditor),
`finding`, `test`, `typecheck`, `lint`, `build`, `command` (un comando que Nilo no
reconoce), `command-unavailable` (no llegó a correr), `command-timeout` (Nilo lo cortó
a su tiempo máximo), `architecture`, `refactor-base`,
`visual-evidence`, `commit-rejected` y `commit-empty`
(sólo en lo registrado antes de 1.8.0: una unit cuyos ficheros ya guardó el commit de otra se cierra citándolo, en
`unit_commit.carried_by`). El tipo de un comando sale de su
programa o del script de `package.json` que nombra (`#execution/command-kind`), nunca de
su salida. La clasificación las junta en `causes` y `routing` las cuenta en
`failures_by_cause`, también por release; un run anterior a 1.6.1 cuenta como
`sin-causa`. No cambian el veredicto ni la recuperación.

La salida es local al proyecto (`publishes_outside_project: false`) y sólo lleva
identificadores, clases, rutas, contadores y los nombres de los checks de la
propia unit. No incluye stdout, stderr, diffs, prompts, rutas de archivos ni
texto libre de agentes. Cada dato conserva su procedencia: el perfil observable
y la ruta los deriva el arnés, lo semántico lo declara quien planifica y cada clase
lleva su origen (`derived` o `auditor`).

El perfil lleva `schema_version`. Un perfil `1.0.0` (5.5.0), que contaba todas las
rutas de escritura como módulos, se sigue leyendo con esa regla y conserva su
ruta; `work:update` con `execution_profile` lo vuelve a declarar como `1.1.0` sin migrar nada en silencio.
