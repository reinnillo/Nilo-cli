# Delegación de agentes y perfiles de proveedor

Nilo separa la política de roles de la ejecución real de un subagente. La
matriz de roles define el modelo y el esfuerzo esperados para cada proveedor;
una delegación sólo es válida si su perfil coincide con esa matriz. El
orchestrator no debe elegir el modelo por intuición ni permitir que un
subagente herede el modelo de la conversación padre.

## El tier también depende de la unit

El rol declara su tier de razonamiento y el proveedor declara qué modelo suyo
sirve ese tier. Eso resolvía bien el código mecánico y mal una entrega cuya
dificultad no es la complejidad sino la honestidad: separar lo que se ejecutó
de lo que sólo se leyó. Por eso el tier efectivo se calcula también contra la
unit que se delega:

- `deliverable: report` sube el tier de ejecución a control. Una unit cuya
  entrega es juicio escrito no se resuelve en el tier de ejecución.
- Un riesgo `high`, `critical` o `l5` hace lo mismo.
- Sólo sube el tier de ejecución: los demás roles ya están en control o por
  encima, y bajarlos nunca fue la pregunta.
- El perfil devuelto declara `reasoning_tier_base` y `tier_escalation` cuando
  subió, así que la decisión es auditable y no una corazonada del orchestrator.
- El override de rutina de Codex existe para el flujo rutinario y no se aplica a
  una unit que subió de tier: devolvería el modelo del tier que se acaba de
  descartar.

`delegation:add` rechaza una delegación que contradiga el perfil resultante, de
modo que el override tiene que ser de primera clase —declarado en la unit— y no
algo que se improvise al delegar.

Para el rol `developer` de Codex, `execution` selecciona Luna y `control` o
una categoría explícita seleccionan Terra. Los dos contratos usan esfuerzo
`medium`: Terra cambia el modelo, no habilita `max` ni `ultra` para developer.

## Flujo de delegación

1. El orchestrator inicia una sesión con `nilo session:start` e indica el
   proveedor real (`claude` o `codex`). El id nombra la familia, no la
   superficie: `claude` vale en Claude Code, la app de escritorio o el IDE, y
   `codex` en cualquier superficie de Codex. Un id sin perfil (p. ej.
   `claude-code`) se acepta para runtimes genéricos, pero `session:start` lo
   declara en `blockers` con `PROVIDER-WITHOUT-PROFILE`, porque la sesión queda
   sin lanzador ni modelos. Los dos tienen lanzador, así que la
   sesión declara subagentes por defecto; `--without-subagents` lo niega cuando
   el runtime no expone `Agent`/`spawn_agent`. `generic` sólo los declara con
   `--supports-subagents`.
2. Crea la delegación con `nilo delegation:add`. La sesión trabaja una
   initiative: la de su unit (`--work-item-id`) o su `--planning-context`, y
   desde ella se delega cualquier unit de esa initiative. Una unit de otra
   initiative se rechaza con `DELEGATION-OUTSIDE-SESSION`, que dice qué sesión
   abrir. `next` toma como foco la initiative de la última sesión del
   orchestrator: primero sus units, y sólo sin nada elegible en ella, las demás
   (`active.focus.outside`).
3. La respuesta incluye `role_profile`, `launch_contract` y `launch_prompt`. El
   contrato declara el modelo, el esfuerzo, el launcher y los argumentos que
   deben usarse para crear el subagente; `launch_prompt` es su instrucción
   exacta: empieza con `Eres el <rol> de la unit`, la marca con la que el
   subagente ignora el adaptador del orchestrator, y nombra su prompt, el claim
   que toma él mismo con su `agent_id`, la identidad con la que registra, su
   brief y el objetivo. El orchestrator no reclama en nombre de un rol
   delegado: el `claim_id` es la credencial de quien trabaja y cada ronda
   exige que el dueño del claim sea quien la registra.
4. `thinking_policy` indica si el esfuerzo es ejecutable: `required` bloquea
   con `DELEGATION-MODEL-PROFILE-BLOCKED` cuando el runtime no puede cumplirlo;
   `advisory` se aplica sólo si el launcher lo expone y jamás bloquea por sí
   solo. Registrarla no demuestra que haya sido ejecutada con el modelo correcto.
5. La respuesta trae también `brief_command` (`nilo brief --role ROL --id UNIT`):
   el subagente pide con él su propio contexto y el orchestrator no le copia el
   suyo. En modo agente (`NILO_AGENT=1`), `launch_contract` lleva un código
   estable (`LAUNCH-NATIVE-PROFILE`, `LAUNCH-AGENT-EXACT-MODEL`,
   `LAUNCH-SPAWN-AGENT-EXACT` o `LAUNCH-NO-ADAPTER`) en vez del texto de
   instrucción, que explica la guía `delegation-launch`.

Claude Agent genérico recibe el modelo como argumento pero no expone un
parámetro de esfuerzo; por eso sus contratos usan `thinking_policy: advisory`.
Los perfiles Claude nativos y `spawn_agent` de Codex sí usan `required`.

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
bloque hace un commit por unit y las lleva a `DONE`; un FAIL devuelve sólo la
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

## Claude Code: perfiles nativos opcionales

Claude Code admite tipos de subagente con frontmatter propio. Nilo puede
generar perfiles llamados `nilo-planner`, `nilo-developer`, `nilo-auditor` y
los demás roles delegables. Cada uno fija `model` y `effort` desde la matriz
Nilo. Por ejemplo, `nilo-planner` para Claude fija `opus` y `medium`.

Para habilitarlos, desde la raíz del proyecto ejecuta:

```text
nilo agents:profiles:sync
```

El comando crea `.claude/agents/` sólo en ese momento. No se crea ni se
restaura durante `nilo init`, `nilo upgrade`, `session:start` o una delegación.
Si borras `.claude`, Nilo no la recrea hasta que ejecutes ese comando otra vez.
Una herramienta externa, un script de bootstrap o Claude Code mismo sí podría
crear sus propios archivos; eso no proviene de Nilo.

La sincronización no pisa perfiles `nilo-*` que difieren de la versión
generada: falla con `NILO-SUBAGENT-PROFILE-CONFLICT`. Revisa el cambio antes de
eliminar o reemplazar un perfil. Claude Code carga archivos de subagentes al
inicio de la sesión; reinicia la sesión después de sincronizarlos.

Cuando existe el perfil del rol, `launch_contract` usa ese tipo nativo, por
ejemplo `subagent_type: nilo-planner`, y el modelo se resuelve sin que el
orchestrator lo pase manualmente. Si el perfil no existe, el contrato vuelve al
launcher genérico, pero exige un override explícito de `model`.

## Codex: contrato explícito, sin carpeta generada

Nilo no crea `.codex/` ni otro directorio de Codex. El runtime de Codex usado
por Nilo recibe `model` y `reasoning_effort` en `launch_contract` para su
llamada a `spawn_agent`. El orchestrator debe pasar esos argumentos exactos.

Esto no equivale a un perfil nativo: una CLI local no puede obligar por sí sola
al host de Codex a invocar `spawn_agent` ni comprobar el modelo que el host
terminó usando. Para enforcement automático equivalente al de Claude se
necesita una integración del host de Codex que registre tipos de subagente y
aplique la matriz antes de crear cada agente.

## Límites de seguridad y operación

- La fuente de verdad es `.Nilo/roles/catalog.json` y la matriz del runtime,
  no una carpeta del proveedor.
- No uses `general-purpose` para un rol Nilo si existe su perfil nativo Claude.
- No declares una delegación completada sólo porque existe el archivo de
  delegación; conserva evidencia del resultado real del agente.
- Un override global de un proveedor puede prevalecer sobre perfiles locales.
  Revísalo en la configuración del proveedor si el modelo observado no
  coincide con `launch_contract`.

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
  hay topes por nivel, pero un bloque se lanza con al menos dos units
  (`WORK-TREE-BLOCK-SINGLE`). El prompt enseña la tabla y el código la hace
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
`deliverable`, y la devuelve en `launch_contract.routing` con su origen
(`declared` o `legacy-conservative`). Una unit de código anterior a 5.5.0 no
tiene perfil: se enruta a control hasta que un planner lo declare con
`nilo work:update` y `execution_profile`; no se migra en silencio. Los overrides explícitos (Terra
por categoría de escalación, el modelo de rutina de Codex) siguen siendo
decisiones separadas en `role_profile`.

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
el perfil de ejecución de la unit, la decisión de tier (`reasoning_tier`,
escalación por perfil, riesgo o entregable), las delegaciones con su `routing`,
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
