# Delegación de agentes y perfiles de proveedor

Nilo separa la política de roles de la ejecución real de un subagente. La
matriz de roles define el modelo y el esfuerzo de cada rol para cada proveedor;
una delegación sólo es válida si su perfil coincide con esa matriz. El
orchestrator no elige el modelo por intuición ni deja que un subagente herede
el modelo de la conversación padre: lo deriva la unit.

## La matriz de modelos (14.0.0)

Cada rol declara su tier y cada proveedor declara qué modelo suyo sirve cada
tier. Hasta 13.x la matriz subía desde abajo: el developer trabajaba en Haiku y
una unit exigente lo subía. Desde 14.0.0 es al revés: el tier del rol es el
bueno y sólo una tarea básica lo baja.

| Rol | Por defecto (`standard`/`max`) | Tarea básica (`basic`) |
|---|---|---|
| orchestrator (sesión principal) | Opus 5.5 high | — |
| planner, auditor, debugger | Opus 5.5 high | Opus 5.5 medium |
| developer | Opus 5.5 high | Sonnet 5.5 medium |
| ui-ux, hack | Opus 5.5 max | — |

- Una tarea es **básica** cuando la unit tiene ruta `execution` en su perfil de
  ejecución (código acotado a un módulo, aceptación por comando, especificación
  inequívoca, sin decisión de arquitectura), no entrega un informe
  (`deliverable: report`) y su riesgo no es `high`, `critical` ni `l5`. Ahí la
  dificultad es de juicio, no de tamaño.
- **El auditor nunca queda por debajo de lo que juzga**: su tier tiene como piso
  el más alto de quienes hicieron el trabajo del bloque (o de la unit). Un
  bloque con trabajo del agente UI/UX se audita en max; uno donde todo es
  básico, en Opus medium, que ya está por encima del Sonnet del developer.
- El perfil devuelto declara `reasoning_tier_base` y `tier_reason`
  (`basic-task` cuando baja, `audited-work` cuando el piso del auditor lo sube),
  así que la decisión es auditable y no una corazonada del orchestrator.
- La sesión principal es el orchestrator: la integración fija su modelo y
  esfuerzo (`model: opus`, `effortLevel: high`) en `.claude/settings.local.json`,
  guarda los que tuviera el propietario y `--remove` los devuelve.
  `effortLevel` no admite `max`.
- Claude usa los alias (`opus`, `sonnet`), que hoy resuelven a Opus 5.5 y Sonnet
  5.5: son lo que aceptan el lanzador y el frontmatter. Codex sigue la misma
  forma con `gpt-5.6-sol` (`gpt-5.6-terra` para el developer básico).

`delegation:add` rechaza una delegación que contradiga el perfil resultante
(`DELEGATION-MODEL-MISMATCH`).

## Flujo de delegación

1. La sesión del orchestrator la abre el hook de SessionStart de cada proveedor
   con su `session_id` y su proveedor (`nilo session:hook`), y le dice su
   `--session-id`. Reanudar, `/clear` o compactar reutilizan la misma. Hasta
   13.x la abría el orchestrator con `session:start` y recitaba `HARNESS-READY`.
2. Crea la delegación con `nilo delegation:add`. La sesión que abre el hook no
   está ligada a ninguna initiative y delega cualquier unit.
3. La respuesta trae `launch_prompt`, `launch`, `model`, `effort` y, en una
   unit, `brief_command`. `launch` es la llamada exacta: la herramienta
   (`Agent` o `spawn_agent`) y sus argumentos. `launch_prompt` es la
   instrucción del subagente: empieza con `Eres el <rol> de la unit`, la marca
   con la que ignora el adaptador del orchestrator, y nombra su prompt, el claim
   que toma él mismo con su `agent_id` (también el planner, su contexto de
   planificación), la identidad con la que registra, su brief y el objetivo.
4. El subagente pide su contexto con `brief_command` (`nilo brief --role ROL
   --id UNIT`); el orchestrator no le copia el suyo.

Hasta 13.x la respuesta llevaba un `launch_contract` con su `thinking_policy`,
un texto de instrucción y un código `LAUNCH-*` por caso que el orchestrator
tenía que interpretar. Con perfiles nativos siempre, sobraba.

## Credenciales resueltas

El claim que un subagente toma (`nilo claim`, `nilo claim:planning`) queda
ligado a su `agent_id` por el hook PostToolUse. Desde 14.0.0 un PreToolUse sobre
Bash (`nilo credentials:hook`) completa con ese claim, y con la delegación
DISPATCHED de su dueño, los `--agent-id`, `--claim-id`, `--delegation-id` y
`--planning-context` que falten en un comando de Nilo; en la sesión principal
completa el `--session-id` de `delegation:add`. Los comandos y sus flags salen
del uso de la ayuda. Nunca toca un comando que no es de Nilo, uno compuesto, ni
un valor que el modelo ya pasó; los marcadores de `next` (`ID`, `UUID`, …)
cuentan como ausentes. Como el proveedor reemplaza toda la entrada de la
herramienta, el hook devuelve el comando entero.

`roles:doctor` comprueba la matriz instalada. `agents:doctor` comprueba las
sesiones y delegaciones persistidas. Ninguno sustituye la configuración que el
proveedor aplica al momento de lanzar el subagente.

## Decisiones para el propietario

Un gate conserva una decisión humana; no es una instrucción para que el
propietario aprenda nombres internos, comandos o estados de Nilo, ni una espera
que detenga el flujo. Lo que sólo él decide es una pregunta del Human-Gate de la
initiative, y el Human-Gate es de la planificación: sólo el planner la escribe
(`nilo human-gate:add`), al planificar o al decidir una escalación, y el
orchestrator la pregunta en lote, por adelantado, con la herramienta de opción
múltiple. Developer, auditor y debugger no preguntan: escalan al planner por la
vía de su resultado. Se escribe en lenguaje del proyecto:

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
`AWAITING_AUDIT`. Cuando todas las units de código de su bloque entregaron, el
orchestrator delega el bloque a un solo auditor independiente
(`delegation:add --block`), que lo reclama entero (`claim --block`). El PASS del
bloque hace un commit por unit y por repo y las lleva a `DONE`; un FAIL devuelve sólo la
culpable a su developer y, al agotar sus 3 FAIL, entra el debugger. El estado de
la unit lo escribe el run mientras el ciclo esté abierto, así que los dos no
pueden contradecirse.

`next` completa ese paso con lo que el comando siguiente va a exigir: el claim
que falta, el lote que se puede lanzar y, para cada bloque, qué entregó y qué
sigue trabajando. No hay ventanas de ejecución ni aprobaciones que caduquen: los
comandos de una unit corren por su carril.

Antes de planificar una unit `high`, `critical` o `l5`, el planner ejecuta
`nilo quality:doctor`: `decisions` dice qué categoría pide el riesgo sin
validación registrada. Nilo no inventa comandos de prueba: el planner registra
el que el proyecto ya usa con `quality:validation:add`. Si falta al auditar, no
detiene nada: abre un seguimiento del bloque que `next` da al planner.

## Claude Code: perfiles nativos siempre

Claude Code admite tipos de subagente con frontmatter propio. La integración
(`init`, `upgrade`, `nilo agents:integration --apply`) instala
`.claude/agents/nilo-<rol>.md` para cada rol delegable, con el `model` y el
`effort` del rol y su prompt. El lanzamiento usa siempre ese tipo nativo
(`subagent_type: nilo-developer`) y sólo pasa `model` y `effort` cuando la unit
cambia el tier. Si falta un perfil, la integración queda desfasada y
`delegation:add` falla con `DELEGATION-NATIVE-PROFILE-MISSING` y el comando que
lo repone, en vez de caer a `general-purpose`.

Un fichero sin la marca de generado es del propietario: se conserva y se
informa (`native_profiles.preserved`). `--remove` sólo quita los que generó
Nilo. Claude Code carga los subagentes al iniciar la sesión. Hasta 13.x los
perfiles eran opt-in (`agents:profiles:sync`) y sin ellos el camino genérico no
podía fijar el esfuerzo.

## Codex: modelo y esfuerzo explícitos

Codex no tiene perfiles nativos: `launch` le da `spawn_agent` con `model` y
`reasoning_effort` exactos, siempre. La integración de Codex (`.codex/hooks.json`
y `.codex/config.toml`) abre su sesión y lleva la autonomía, pero no completa
credenciales.

## Agente UI/UX y rutas de interfaz

El agente UI/UX (`ui-ux`, 14.0.0) sustituye al product-designer, que sólo
especificaba y dejaba que otro rol escribiera lo que se ve. Es dueño de todo lo
que ve el usuario: lo diseña (una unit general en `diseno`) y lo implementa (una
unit `kind: code` en `desarrollo`, con el mismo ciclo de código que el
developer), con un prompt de creatividad desbordante, en Opus max.

Las rutas de interfaz las declara el planner con `nilo ui:paths --path PATTERN`
(`config.ui.paths`). Con ellas, `work:add` y `work:update` rechazan una unit de
otro rol que las escribe (`UI-PATHS-RESERVED`), y el gate de escritura deniega
esas rutas a quien no trabaja una unit del agente UI/UX.

## Agente hack y prueba activa

El agente hack (`hack`, 14.0.0) sustituye al security-adversary con el mismo
contrato L5, en Opus max. Su prueba activa la autoriza el propietario en el
Human-Gate de la initiative: su claim lo exige, y si no hay pregunta Nilo la
añade y la unit espera; un «No autorizar» impide la prueba. Sale el recibo
sellado de 24 h (`security:authorize|verify`), que repetía esa autorización.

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

El prompt del `planner` (`.Nilo/prompts/planner.md`) sólo lleva el contrato
operativo vigente. Lo que explica cómo se llegó a él vive aquí.

- Desde 5.0.0 toda unit nace ubicada en el árbol. `UNASSIGNED` dejó de ser un
  destino de creación y `work:add` rechaza la ubicación omitida con
  `UNIT-PLACEMENT-REQUIRED`. Las units anteriores a 5.0.0 se consultan con
  `nilo work:review` (hasta 13.0.0, `work:placement`) y se reubican con `work:update` y `placement`
  (hasta 10.0.0, `work:place --apply`).
- Desde 10.0.0 el planner tiene un CRUD de units: `work:add` crea (y guarda
  `created_by`), `work:show` lee, `work:update` cambia cualquier campo suyo con
  una sola constancia en `changes[]` y `work:remove` retira lo que no entregó
  (`REMOVED`). El almacén sólo cambia por esos comandos: un diario registra cada
  escritura y lo que cambió por fuera es `WORK-STORE-OUT-OF-BAND`.
- Desde 7.0.0 el planner no elige ids: nombra la initiative con un slug y Nilo
  numera fases, bloques y units por initiative desde `000`.
- Desde 9.0.0 el árbol es Initiative → Fase → Bloque → Unit: la sesión salió y
  los números de bloques y units no cambiaron. Las fases son las etapas del
  trabajo (`exploracion`, `planeacion`, `diseno`, `desarrollo`, `verificacion`,
  `entrega`), cada una con sus roles y tipos de unit, y se abren en orden: una
  unit `READY` de una fase posterior espera a que la abierta esté en `DONE`. No
  hay topes ni mínimo por nivel: un bloque de una unit se lanza y se audita
  (15.0.0). El prompt enseña la tabla y el código la hace
  cumplir (`src/work/phase-kinds.mjs`).
- Un solo planner investiga y planifica: antes de fijar el write-set de una unit
  lee el código que toca. El architect se retiró en 9.0.0.
- Una unit de código se audita ejecutando su `acceptance.test_command`; por
  eso `kind: "code"` no admite `deliverable: report`. Una unit de informe
  resuelta en el tier de ejecución produce un PASS sin ejecución.
- `code:unit:validate` devuelve `warnings` cuando un criterio de aceptación o
  una invariante nombra una ruta que el write-set no cubre o que
  `forbidden_paths` prohíbe.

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
pide ampliación justificada en vez de adivinar. Con el índice construido, la
ronda fija al abrirse el orden de lo que rodea a lo que se escribe (sus imports,
sus pruebas y sus importadores), y así `prompt_sha256` sigue siendo el del brief
entregado. La lista no señala ficheros con nombre sensible.

`code:run:brief` es el alias del brief de developer de `nilo brief`, que añade
los esquemas de símbolos de lo que se lee. Los demás roles tienen el suyo:
auditor (candidato, checks, aceptación, pruebas relacionadas y `direct_tests`
marcados como no verificados), debugger (rondas fallidas, clase, hipótesis y
rangos de línea) y planner (posición en el árbol, units relacionadas, rutas
candidatas con sus dependientes, stack, contratos externos y módulos
afectados). Cada brief tiene presupuesto en bytes y declara lo que omitió y cómo
pedirlo.

## Perfil de ejecución y selección de tier

Toda unit `kind=code` nace con un `execution_profile` que explica por qué es
rutina (`execution`) o control (`control`). Lo observable
(`scope.max_files_changed`, `scope.modules`, `acceptance.commands` y `route`) lo
deriva el arnés del `code_unit`; el planner declara sólo lo semántico
(`deterministic`, `ambiguity`, `architecture_dependency`) con justificación.
Un perfil editado a mano deja de coincidir con lo derivado y la unit no se lee
(`EXECUTION-PROFILE-STALE`).

Reglas cerradas, sin puntaje: `execution` sólo si la unit toca como máximo 3
archivos en un módulo de producto (las rutas de prueba —un segmento `test`, `tests` o
`__tests__`, o un fichero `*.test.*` / `*.spec.*`— no cuentan como módulo y se listan
en `scope.test_modules`; una unit sólo de pruebas cuenta su módulo), su aceptación es un comando declarado determinista, la
ambigüedad es baja y no depende de arquitectura. Cualquier otra señal, o su
ausencia, la lleva a `control` y queda nombrada en `reasons`.

`delegation:add` resuelve el tier con esa ruta, además del rol, el riesgo y el
`deliverable`, y la devuelve en `routing` con su origen (`declared` o
`legacy-conservative`). La ruta `execution` es la tarea básica de la matriz. Una unit de código anterior a 5.5.0 no
tiene perfil: se enruta a control hasta que un planner lo declare con
`nilo work:update` y `execution_profile`; no se migra en silencio.

Al delegar planificación (`--planning-context`), la delegación incluye
`planning_projection`: árbol, units, dependencias y ruta de la initiative como
proyección de sólo lectura. `index.json` y `snapshot.json` van marcados como
vistas derivadas, y el gate de escritura deniega editarlas: se regeneran desde el
árbol y las units.

El claim de planificación es el cerrojo de su initiative: `work:add`,
`work:update`, `work:remove` y `work:plan:write` sólo escriben la initiative que
cubren el claim y la delegación del planner. La de una unit sale de su ubicación,
y en los comandos de una unit `--planning-context` es opcional. Si se declara
otro, se rechaza con `PLANNING-AUTHORITY-CONTEXT-MISMATCH`. Reubicar entre
initiatives con `work:update` y `placement` necesita la de destino: la de origen
sólo pierde la unit. La autoridad es de la initiative y no del agente que creó la
unit: el planner que replanifica es otro subagente, y `created_by` queda como
constancia.

El gate de escritura juzga contra las reservas vivas y sabe quién escribe por el
`agent_id` del hook. El subagente que trabaja una unit escribe en su reserva y,
fuera de toda reserva viva, la extiende: la ruta se suma a su reserva y su
entrega dice por qué la tocó. La reserva de otra unit se deniega con la unit y
su agente. El orchestrator, sin unit propia, escribe sólo fuera de las reservas
vivas. Nunca pregunta, porque preguntar paraba el flujo a esperar a alguien que
puede no estar.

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

## Recuperación por clase de fallo

La clase de la auditoría decide la transición (`audit.recovery`, y
`escalation.recovery` cuando el run escala). Un FAIL no vuelve al developer sin
mirar la causa.

| Clase | Transición | Quién actúa | Gate antes de abrir la depuración |
|---|---|---|---|
| `LOCAL_IMPLEMENTATION` | reintento del developer mientras haya presupuesto; luego debugger | developer, luego debugger | — |
| `SPEC_MISMATCH` | reintento sólo si la corrección cabe en el write-set y hay presupuesto; si no, decisión de alcance | developer, o el planner | `role-decision` si sale del write-set |
| `INFRASTRUCTURE` | bloquea sin consumir ronda | orchestrator con el comando que la resuelve (instalar las dependencias, montar lo que falta); sin un comando concreto, el debugger | `configuration`: `next` lo anuncia primero |
| `AMBIGUOUS_REQUIREMENT` | escala aunque quede presupuesto | planner | `role-decision` |
| `ARCHITECTURAL_CONFLICT` | escala | planner | `role-decision` |
| `CROSS_MODULE_REGRESSION` | escala | planner (alcance) | `role-decision` |

Escalar no consume ronda. Con gate `role-decision`, `code:run:debug:open`
rechaza con `CODE-RUN-DECISION-REQUIRED` hasta que el planner, delegado,
registre su decisión con `decision:record` después de la escalación; `next`
anticipa cada paso (delegar al planner, registrar la decisión, reclamar como
debugger). Una escalación persistida con la ruta del architect, de antes de
9.0.0, se lee como la del planner. Hasta 7.1.2 ese gate era `owner-decision` y
esperaba al propietario; un run de entonces se lee con el rol de su ruta. Una decisión de
alcance (`scope-decision`) o de requisito (`planner-decision`) cambia lo que
la unit entrega, y el run audita el contrato con que se abrió: tras registrarla,
`next` propone que el planner la aplique con `work:update`, que sustituye el
contrato, deja constancia en `changes[]` y cierra el run abierto
(`FAILED`, evento `contract-amend`). Después, `code:run:start` abre el ciclo con
el contrato enmendado. Una limitación aceptada durante el run
(`finding:accept-limitation`) cuenta como esa decisión. Si la decisión mantiene el
contrato, sigue la vía del debugger.

El debugger también se pide a demanda, sin escalación: developer, auditor u
orchestrator abren una sesión (`code:run:debug:open`) sobre una unit en
desarrollo, en auditoría o escalada. La sesión no gasta ronda y vuelve a quien
la pidió: al developer en la misma ronda, con el diagnóstico en su brief, o al
auditor. Cada run tiene 2 sesiones; con ellas gastadas, el run termina `FAILED`
con un dossier de las auditorías y los diagnósticos, y `next` lo lleva al
planner: `work:update` si cambia el contrato, o `decision:record` y
`code:run:start` si lo mantiene. La política no cambia write-set, riesgo ni
aceptación: sólo elige el siguiente estado y quién actúa; los runs anteriores a
5.5.0 no llevan política y siguen el camino de siempre.

## Trazabilidad y métricas del enrutamiento

`nilo code:run:show` devuelve el documento del run y, además, `routing_trace`:
el perfil de ejecución de la unit, la decisión de tier (`reasoning_tier`
y su `reason`, `basic-task` si bajó), las delegaciones con su `routing`,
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

La salida es local al proyecto (`publishes_outside_project: false`) y sólo lleva
identificadores, clases, rutas, contadores y los nombres de los checks de la
propia unit. No incluye stdout, stderr, diffs, prompts, rutas de archivos ni
texto libre de agentes. Cada dato conserva su procedencia: el perfil observable
y la ruta los deriva el arnés, lo semántico lo declara el planner y cada clase
lleva su origen (`derived` o `auditor`).

El perfil lleva `schema_version`. Un perfil `1.0.0` (5.5.0), que contaba todas las
rutas de escritura como módulos, se sigue leyendo con esa regla y conserva su
ruta; `work:update` con `execution_profile` lo vuelve a declarar como `1.1.0` sin migrar nada en silencio.
