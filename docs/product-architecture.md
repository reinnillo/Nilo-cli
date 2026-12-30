# Arquitectura del producto Nilo

Nilo es un CLI portable de gobernanza de trabajo. Se instala como `nilo-cli`, monta estado local bajo `.Nilo/` y aplica contratos a units, reservas de rutas, pruebas, auditoría y commits. No es un agente autónomo, un sistema de publicación ni una fuente de autoridad fuera del proyecto indicado.

### Cómo se nombran el programa y lo que deja en cada proyecto

- **Nilo** es siempre el programa: uno por equipo. Se instala y se actualiza una vez.
- Un proyecto **está preparado para Nilo** o **trabaja con Nilo**; no «tiene Nilo» ni «un Nilo». Se prepara y se pone al día.
- Lo que hay dentro es **la carpeta `.Nilo` de ese proyecto**.
- Donde alguien instala, actualiza o pregunta por un proyecto se dice cuál de los dos es. En lo demás, «Nilo» se entiende y basta.

`test/product-words.test.mjs` lo comprueba en los textos del código, el instalador, las guías y las portadas (TX1, 1.8.0).

## Límites fundamentales

El repositorio productor crea un tarball y lo publica en npm como `nilo-cli` (desde 1.0.22). El consumidor lo instala desde el registro, lo actualiza con `nilo update` y lo usa localmente. No existe una ruta integrada desde una instalación hacia el origen del producto, ni se distribuyen remotos, identidad, credenciales o automatizaciones del productor. Quien controla su disco puede modificar una copia local; esa modificación no se vuelve un release ni altera el origen.

El único estado de Nilo instalado en un proyecto es `.Nilo/`. Los documentos humanos no se sobrescriben: el montaje sólo crea lo que falta y conserva documentos existentes. Las instrucciones generadas para agentes apuntan a ese estado, no crean documentación paralela.

## Dominios de código

El código se separa por dominios bajo `src/`. Las importaciones internas usan el mapa de `package.json`; la prueba arquitectónica prohíbe módulos planos, ciclos y dependencias hacia CLI desde otros dominios.

| Dominio | Responsabilidad |
|---|---|
| `core` | Rutas, archivos, JSON, hashes y utilidades sin dependencia de dominio. |
| `cli` | Parseo de argumentos y presentación; coordina, no es dependencia interna. |
| `install` | Planes de montaje, entorno, upgrade, backup, rollback y desinstalación segura. |
| `knowledge` | La exploración (inventario, sondas, hallazgos, clasificación, informe y salidas), la memoria del proyecto y los contratos externos. |
| `work` | Units y sus estados, árbol y fases, claims, reservas, lote lanzable, historia, handoff y plan de trabajo. |
| `agents` | Perfiles de rol, sesiones, delegaciones, briefs, hooks, autonomía de la sesión y guías. |
| `autonomy` | La máquina: su registro y sus cuentas, el timer del sistema, la lista autorizada por proyecto, `wake`, la sesión desatendida, el parte y los incidentes urgentes; el interruptor y el vencimiento de la inspección diaria. |
| `hub` | Un solo Nilo en muchas máquinas (22.0.0): el hub Git privado (clon, rutas por escritor, filtro de material sensible y sincronización), las fichas de máquina y proyecto, los contratos entre proyectos, el índice de contexto, las initiatives compartidas (encargo, buzón, estado y entrega de cada parte) y el parte de todas las máquinas. |
| `execution` | Carril de ejecución (el host), flujo developer–auditor–debugger y juicio por bloque (auditor o aceptación). |
| `quality` | Validaciones del proyecto, las que pide el riesgo en una auditoría y el candidato de una unit. |
| `governance` | Hallazgos, evidencia, seguridad y perfil del propietario. |
| `runtime` | Métricas por rol, de enrutamiento y de subagentes. El feedback no se guarda aquí: va por issue. |
| `validation` | Doctor, integridad del proyecto, filesystem y payload distribuible. |
| `view` | La vista del propietario (`nilo view`): el modelo de lectura, la actividad, el inventario de ficheros, el servidor local en vivo y la exportación. Nadie depende de él salvo `cli`. |

## Invariantes con un solo dueño

Un frente representa un pedido y reúne las initiatives que nacieron de él. El registro `.Nilo/work/streams.json` conserva su identidad y origen; cada árbol declara su frente. Las initiatives anteriores sin declaración conservan un frente individual hasta que el propietario confirme su agrupación. La CLI escribe el registro y los árboles bajo el lock del trabajo; el índice y `next` presentan el frente sin inventarlo por nombres ni fechas. Su avance tiene dos lecturas: `listStreams` es el listado completo, con las initiatives archivadas, y lee el historial; lo que se decide en cada turno (los frentes en pausa, el resumen de una sesión, el frente de una sesión de trabajo) usa `liveStreams`, que suma a lo vivo de `queue/` las units archivadas de cada frente, todas cerradas, que el registro lleva en `settled_units`: sólo las cambian el archivado y `stream:assign`, así que ninguna decisión crece con la historia (N1).

Un frente se pausa (FRE2, 1.4.0): `stream:pause` y `stream:resume`, del propietario en una sesión atendida, escriben `paused` (desde cuándo, por qué y quién) en su entrada del registro, sin tocar sus units. Qué no se trabaja lo dice un solo predicado, `pausedInitiatives` (`#work/stream-paused`, que sólo lee; las órdenes son `#work/stream-pause`): `next` lo aplica al elegir, y con él lo heredan la sesión desatendida (su lista pasa por `next`), `wake`, el Stop y la toma del lease, que deciden con `next`; `CURRENT.json` y su validación lo aplican con `withoutPaused`, y la parte compartida en el hub publica `paused`. Lo reclamado no se corta: `next` lo nombra en `paused_streams` para que termine su paso y suelte. `next`, `report`, `stream:list` y la vista enseñan cada frente en pausa con su avance; retomar lo devuelve a `next` como quedó.

Cada sesión atendida tiene un propósito (SES1, 1.4.0), en su registro (`purpose`): `work` trabaja la cola, `consult` consulta y `null` aún no lo dice; `nilo session:purpose` lo fija y se puede cambiar. Una sesión nueva empieza sin propósito; las desatendidas son de trabajo; una que Nilo no abrió sigue como antes, y una de antes de 1.4.0 es de trabajo si ya trabajaba una initiative. El único lector es `#agents/session-purpose`: `next` da a una sesión que no es de trabajo un resumen (frentes en curso con quién los trabaja, frentes en pausa y el Human-Gate, leídos sin el historial con `liveStreams`) en vez del paso, con los avisos del propietario que no son trabajo (versión nueva y lo que hicieron las desatendidas), y el hook de contexto lo entrega como `<nilo-summary>`, no como estado autoritativo; el `Stop` sólo empuja y toma leases en una de trabajo; el gate de escritura (Claude y Codex) aplica a una consulta la regla del explorador, y `claim` se niega en ella (por la sesión del entorno en Claude y por la entrada del gate de shell en Codex). Con `--stream`, la sesión de trabajo toma el lease de las initiatives libres de su frente y `next` se ciñe a ellas (`scope`). La barra de estado dice el propósito cuando no hay unit.

Una consulta termina en nada, en una nota o en trabajo (SES2, 1.4.0), y lo decide el propietario. Si es trabajo, lo investigado no se vuelve a buscar: el frente nuevo lo declara en `placement.stream` con `summary` y `note` (una nota abierta) o `sources` (citadas con su hash por `citeSources`, como las de una nota), y `#work/stream-registry` lo guarda en su `origin`, que enseñan `stream:list` y la vista («Nace de»). Si va primero, `stream:pause --all --except ID` pausa en un paso todos los frentes activos salvo ese, con la misma regla y el mismo registro que la pausa de uno (FRE2), y cada uno se retoma con `stream:resume`; una initiative anterior sin frente no se puede pausar y se dice en `not_paused`. La sesión pasa a trabajarlo con `session:purpose work --stream ID`.

Estas preguntas del dominio se respondían en varios módulos, cada uno con su fuente y su regla. Cada issue corregía la respuesta de uno de ellos y el siguiente aparecía en otro. Desde 5.18.0 cada pregunta tiene un módulo dueño y una prueba de familia, que recorre los casos de los issues del área y otros que ningún issue reportó. Un arreglo futuro en estas áreas empieza por ese módulo y añade la fila a esa prueba: una copia local de la regla en otro módulo es el defecto que estas pruebas existen para detectar.

9.0.0 retiró la certificación, el Quality Plan firmado y la atribución del candidato por instantes; sus dueños (`certification`, `certification-scope`, `foreign-work`) y sus matrices se fueron con ellos. Las preguntas que quedan, y las que trajo el trabajo en paralelo:

| Pregunta | Módulo dueño | Prueba de familia | Issues |
|---|---|---|---|
| ¿En qué estado está una unit y quién la mueve desde él? | `src/work/unit-states.mjs` (`UNIT_STATUSES`, `claimRule`, `requiresAudit`) | `test/state-reachability.test.mjs` | #62 |
| ¿De quién es una ruta y quién puede escribirla? | `src/work/reservations.mjs` (`writeDecision`, `liveReservations`, `retainingReservation`, `reservedChanges`) y `src/work/blocks.mjs` (`blockSiblings`: dos units de código del mismo bloque) | `test/reservations.test.mjs` y `test/block-dependencies.test.mjs` | #64, #65, #71, #84, #90 |
| ¿Quién escribe cada área de `.Nilo/`? | `src/work/harness-areas.mjs` (`HARNESS_AREAS`: lo que redacta un agente y lo que sólo cambia la CLI, con su comando; lo no declarado se deniega), que consulta `writeDecision` | `test/reservations.test.mjs` y `test/role-matrix.test.mjs` | #95 |
| ¿Qué se puede lanzar a la vez? | `src/work/launch.mjs` (`launchBatch`) | `test/launch.test.mjs` | — |
| ¿A qué agente de otro proveedor se encarga una tarea, cómo se invoca y con qué permiso? | `src/agents/external-catalog.mjs` (`EXTERNAL_AGENTS`, la declaración de cada CLI) y `src/agents/external-agents.mjs` (`externalInvocation`, `runExternalAgent`, `observeProvider`) y `src/work/human-gate.mjs` (`requireExternalConsent`, `ensureExternalConsent`, `ensureUnconfinedConsent`: autorizaciones de la initiative que no retienen units) | `test/external-agents.test.mjs`, `test/external-consent.test.mjs`, `test/external-unconfined.test.mjs` y `test/external-hooks.test.mjs` (los hooks de orquestación no actúan en el proceso externo) | #97 |
| ¿Qué sabe hacer cada proveedor, qué necesita una unit y cuándo se usa otro? | `src/agents/external-capabilities.mjs` (el vocabulario cerrado), `needs_external` de la unit (`src/work/unit-fields.mjs`), `planExternalNeed` al planificar y `externalNeedStep` (`src/agents/external-need.mjs`) en `next` | `test/external-need.test.mjs` y `test/external-cuts.test.mjs` (una prueba por rama) | — |
| ¿Por qué terminó un run externo, sigue vivo y se puede lanzar su proveedor? | `src/agents/external-failures.mjs` (`classifyEnding`), `src/agents/external-runs.mjs` (el almacén, el latido y `markStaleRuns`) y `src/agents/external-providers.mjs` (la pausa, la presencia y el aislamiento observado) | `test/external-endings.test.mjs`, `test/external-runner.test.mjs` y `test/external-providers.test.mjs` | — |
| ¿Quién vive un run externo, en qué está y llegó su informe a la sesión? | `src/agents/external-agents.mjs` (`detachSupervisor` y `superviseExternalRun`: el supervisor desacoplado; `closeExternalRun` y `externalRunReport`: el cierre y el informe desde el registro; `externalRunStatus`), `src/agents/external-runs.mjs` (`externalRunSummary`, `delivered_at`, `unannouncedFinishedRuns` y `markRunsAnnounced`) y `unitRunsStep` (`src/agents/external-need.mjs`) en `next` | `test/external-runner.test.mjs` (sobrevive a la muerte de quien lo lanzó), `test/external-status.test.mjs`, `test/external-registry.test.mjs` (toda forma de lanzar y todo final) y `test/atomic-write.test.mjs` | #99 |
| ¿Qué puede trabajar lo desatendido y con qué cuenta? | `src/autonomy/activation.mjs` (la lista autorizada por proyecto) y `src/autonomy/machine.mjs` (cuentas, apagado de administrador y `assertAttended`) | `test/autonomy-activation.test.mjs` y `test/autonomy-machine.test.mjs` | — |
| ¿Qué cuentas tiene el propietario, cuál es la principal y con cuál trabaja un proyecto? | `src/autonomy/accounts.mjs` (conectar, cambiar, enseñar y quitar) sobre `src/autonomy/machine.mjs` (`accountEnvironment`, `assignedAccount`, `principalAccount`); con cuál se lanza, `providerAccount` en `src/agents/external-providers.mjs` | `test/accounts.test.mjs` y `test/account-environment.test.mjs` | — |
| ¿Despierta Nilo, qué proyecto y por qué no? | `src/autonomy/wake.mjs` (`runWake`: cada motivo en orden, el turno por prioridad y la cuenta ocupada) con `src/work/priority.mjs` (el comparador único que también ordena `next`) | `test/autonomy-wake.test.mjs` (una prueba por motivo) y `test/initiative-priority.test.mjs` | — |
| ¿Qué hace, hasta cuándo y con qué límites una sesión desatendida? | `src/autonomy/unattended.mjs` (`launchUnattended`, `superviseUnattended`, `closeUnattended`, `UNATTENDED_DENY`), `src/autonomy/unattended-store.mjs` (`assertNotUnattended`) y el lease de `src/agents/relay-state.mjs` | `test/autonomy-unattended.test.mjs` | — |
| ¿Cómo se llaman esta máquina y este proyecto, aunque cambien de ruta? | `src/autonomy/identity.mjs` (`machineIdentity` en `NILO_HOME/identity.json`, `projectIdentity` en `.Nilo/identity.json`: se crean una vez y sólo se leen) | `test/identity.test.mjs` | — |
| ¿Quién puede escribir cada ruta del hub y qué llega a commitearse? | `src/hub/hub.mjs` (`writeRefusal`: un solo escritor por ruta; `sensitiveContent`: el detector de la memoria sobre el texto y cada hoja JSON; `hubSync`: commit de lo propio, fetch, rebase y push con el protocolo) | `test/hub.test.mjs` (dos máquinas con un remoto desnudo: la familia de escritura y la sincronización simultánea) | — |
| ¿Qué dice cada máquina y cada proyecto de sí mismos, y qué sabe una sesión de las demás? | `src/hub/cards.mjs` (`machineCard`, `projectCard`, `publishCards`), `src/hub/report.mjs` (`machineSections`, `hubReport`) y `src/hub/hub-index.mjs` (`hubIndex` dentro de `HUB_INDEX_BUDGET`, `showHub`), que inyecta `sessionHook` | `test/hub-cards.test.mjs`, `test/hub-index.test.mjs` y `test/hub-shares.test.mjs` (S4) | — |
| ¿Cómo se publica y se ancla el contrato de un proyecto para otro? | `src/hub/contracts.mjs` (`publishHubContract`, `readHubContract`) y `src/hub/contract-digest.mjs` (`contractDigest`, `contractProblem`: la huella, una sola) | `test/hub-contracts.test.mjs` | — |
| ¿Cómo cruza el trabajo de una máquina a otra sin que una opere la otra? | `src/hub/shares.mjs` (`shareInitiative`, `takeMailbox` en `wake`, `deliverPart`), `src/hub/parts.mjs` (`partState`, `publishPartStatuses`) y `src/hub/part-state.mjs` (`partVerdict`: la dependencia `part:` que juzga `dependencyResolver`) | `test/hub-shares.test.mjs` (de punta a punta: A encarga, el `wake` de B lo trabaja con su cuenta, B entrega y la unit de A queda lista) | — |
| ¿Por qué no arranca el sandbox de una CLI externa y cómo se arregla? | `src/agents/external-confinement.mjs` (`diagnoseConfinement`: la causa por hechos de la máquina; `confinementRemedy`: el arreglo preparado y sus riesgos; `awaitingFix`), con el ayudante declarado en `confinementCheck.helper` del catálogo | `test/external-confinement.test.mjs` y `test/external-unconfined.test.mjs` | #98 |
| ¿Qué fase de una initiative está abierta? | `src/work/work-plan.mjs` (`phaseGate`) | `test/phase-order.test.mjs` y `test/tree-standard.test.mjs` | — |
| ¿Dónde corren las pruebas? | `src/execution/execution-policy.mjs` (`authorizeOperation`: el host) | `test/host-lane.test.mjs` | #42 |
| ¿Están instaladas las dependencias que declara el lockfile? | `src/execution/dependency-drift.mjs` | `test/dependency-drift.test.mjs` | — |
| ¿Funciona de verdad lo publicado? | `src/execution/live-verification.mjs` (`config.live_verification`; lo que lee `next`, en `live-step.mjs`): corre la prueba del proyecto contra lo real, limpia de la sesión lo que deje en `.Nilo/runtime/live/` y anota `live` en cada bloque publicado. Lo que espera su recorrido lo guarda `deploy.mjs` | `test/live-verification.test.mjs` | — |
| ¿Qué hay en `.Nilo/runtime/`? | `src/work/runtime-areas.mjs`: cada cosa del primer nivel con su tipo, y la carpeta de quien trabaja cada unit. Lo lee el gate (`harness-areas.mjs`) y `doctor`, que dice lo suelto | `test/runtime-areas.test.mjs` | — |
| ¿Hasta cuándo se guarda lo de `.Nilo/runtime/`? | El plazo de cada área está en su tabla (`src/work/runtime-areas.mjs`, `keep`) y lo aplica `src/work/runtime-cleanup.mjs` (`nilo runtime:clean`, y solo tras la primera vez). Nunca lo de una unit abierta ni una ruta que nombra un hallazgo, una nota o el plan | `test/runtime-cleanup.test.mjs` | — |
| ¿Dónde está entera la salida de un comando que falló? | `src/work/command-outputs.mjs`: un fichero censurado por fallo en `.Nilo/runtime/outputs/<unit>/`, que el registro nombra en `output_file` (el registro lleva los últimos 64 KB). Lo escribe `runUnitCommand`; un comando que pasa no deja nada y archivar la unit los borra, salvo el que nombra un seguimiento de bloque | `test/acceptance-baseline.test.mjs` y `test/owned-command.test.mjs` | — |
| ¿Qué ficheros lee y relee cada agente? | `src/runtime/transcript-reads.mjs`, del transcript de su anfitrión: totales en el registro de consumo y detalle en `.Nilo/runtime/metrics/reads/`. La medida de partida, en `docs/reads-baseline.md` | `test/transcript-reads.test.mjs` | — |
| ¿Qué cambió desde el encargo anterior? | `src/agents/brief-freshness.mjs`: huella de cada ruta citada y versión de cada decisión, guardadas al entregar el brief (`deliverBrief`); consultarlo por dentro (`roleBrief`) no cuenta | `test/briefs.test.mjs` | — |
| ¿En qué se fue el tiempo de una tarea? | `src/runtime/diagnosis.mjs` lee las etapas que registró cada dueño, une las solapadas y dice qué parte del reloj explican; no registra nada ni nombra causas | `test/diagnosis.test.mjs` |
| ¿Cómo se le nombra a alguien una versión? | `src/core/release-order.mjs` (`olderNumbering`, `releaseName`): lo que se lee usa la numeración de ahora, y una de antes sale como «de la numeración anterior (16.0.0)». El formato de una copia no se enseña como versión; su carpeta es la de la versión de Nilo que la hizo | `test/version-naming.test.mjs` |
| ¿Se puede cerrar una entrega? | `src/work/live-closing.mjs`: exige el PASS de `verify:live` posterior a la última publicación de su initiative, o el sí del propietario (`nilo verify:skip`); lo aplica `finishBlockers` y lo adelanta `next` en `before_close` | `test/live-closing.test.mjs` | — |
| ¿Con qué cuenta entra Nilo en el sistema real? | `src/execution/test-persona.mjs` (`config.test_persona`): corre la orden que saca la sesión, la da en `NILO_PERSONA_SESSION`, un fichero que se borra al acabar, y tapa su valor en todo lo que sale. El permiso, de `authorized-command.mjs` | `test/test-persona.test.mjs` | — |
| ¿Qué necesita un proyecto para funcionar en otro equipo? | `src/execution/move/`: `inventory.mjs` (de lo que Docker dice que corre; lo que no entiende va a `refused`), `pack.mjs` (`nilo project:pack` y `project:rehearse`) e `instalar.sh` con `pasos.sh`, que van en el paquete. El ensayo corre ese mismo instalador en un Docker vacío: no hay otra comprobación. Todo sale cifrado de Docker, y el permiso es de una vez (`spendAuthorization`) | `test/project-move.test.mjs` | — |
| ¿Lo que se guarda arranca en su contenedor? | `src/execution/container-check.mjs` (`nilo quality:container`; `runContainerChecks`, tras la suite del bloque), sobre un árbol sin nada de lo instalado (`mountBlockTree` y `mountSavedTree`, `environment: false`). De un compose quita nombres, puertos y datos compartidos; lo que no puede aislar queda sin comprobar y no reprueba | `test/container-check.test.mjs` | — |
| ¿Qué corre una auditoría además de la aceptación? | `src/quality/audit-validations.mjs` (`auditCategories`, `auditValidationPlan`) | `test/block-audit.test.mjs` | — |
| ¿Quién juzga y commitea un bloque? | `src/work/blocks.mjs` (sus units), `src/work/unit-states.mjs` (`auditedByAgent`: auditor sólo con riesgo `high`, `critical` o `l5`) y `src/execution/block-audit.mjs` (`blockAuditState` con su `closer`, `auditBlock`, `acceptBlock` y `closeBlock`, el camino común) | `test/block-audit.test.mjs` y `test/block-accept.test.mjs` | #84 |
| ¿Cuándo entra el debugger y cuántas veces? | `src/execution/code-run.mjs` (`openDebuggingTask`, `MAX_DEBUG_SESSIONS`) | `test/debugger-on-demand.test.mjs` | — |
| ¿Desde dónde corre una validación? | `src/execution/operation-cwd.mjs` (`resolveOperationCwd`) | `test/validation-cwd.test.mjs` | #29, #58 |
| ¿Qué flags acepta un comando? | `src/cli/cli.mjs` (`usageEntries` y `parseArgs`) | `test/cli-surface.test.mjs` | #32 |
| ¿Qué prueba la evidencia que fija un finding? | `src/governance/findings.mjs` (`pinFile` al fijar, `pinnedContent` al verificar) y `src/governance/evidence-attestation.mjs` (las atestaciones de hasta 12.x) | `test/findings-durability.test.mjs` | #63, #66 |
| ¿Quién mueve la fase de una unit con run abierto? | `src/execution/code-run-status.mjs` (`unitStatusForRunState` al reconciliar, `runContradiction` antes de que un escritor fuera del run la mueva) | `test/run-owned-transitions.test.mjs` | #68, #69 |
| ¿Qué es cada campo de una unit y quién lo cambia? | `src/work/unit-fields.mjs` (`UNIT_FIELDS`: una clase por propiedad del schema, `identity`, `contract`, `planning`, `placement`, `runtime` o `legacy`) | `test/unit-fields.test.mjs` | #70, #85 |
| ¿Qué se pasan dos units entre sí? | `src/work/interface-shape.mjs` (la forma y la huella; la valida `initiativeTreeErrors`), `src/work/interfaces.mjs` (`work:interface`: declarar, cambiar y quitar en un solo fichero, `initiative.json`) `src/work/interface-state.mjs` (qué entrega quedó vencida, deducido al leer) y `src/execution/interface-checks.mjs` (su `check`, con el código real de los dos lados: reprueba o queda en el proyecto) | `test/work-interfaces.test.mjs` | — |
| ¿Cómo cambia y se retira una unit existente? | `src/work/work-update.mjs` (`work:update`: la regla de cada clase, constancia única en `changes[]`, cierre del run abierto si cambia el contrato) y `src/work/work-remove.mjs` (`work:remove`: estado `REMOVED`, referencias abiertas), y `decidesContract` en `failure-taxonomy.mjs` para cuándo `next` lo propone | `test/work-update.test.mjs`, `test/work-update-dependencies.test.mjs` y `test/work-remove.test.mjs` | #70, #85 |
| ¿De qué depende una unit y si aún la retiene? | `src/work/dependency-refs.mjs` (`dependencyRefs`: su `depends_on` y quien le ofrece una interfaz con `check`) y `src/work/dependency-graph.mjs` (`dependencyResolver`: units; dentro de un bloque de código, la entrega) | `test/work-update-dependencies.test.mjs` y `test/block-dependencies.test.mjs` | #85 |
| ¿Puede una unit esperar a otra initiative? | `src/work/initiative-dependencies.mjs` (`crossInitiativeDependencies`; `assertNoCrossInitiativeWait`, el único control de `work:add` y `work:update`) y `src/work/initiative-scope.mjs` (lo que `work:review`, `work:definition-report` y la vista muestran) | `test/cross-initiative-dependencies.test.mjs` y `test/initiative-scope.test.mjs` | #91 |
| ¿Sobre qué instalación trabaja un comando o un hook? | `src/core/paths.mjs` (`containingProject`: la primera con `.Nilo/config.json` hacia arriba, aunque se cruce un repo anidado), `src/cli/cli.mjs` (`commandProject`: la resolución única antes de despachar) y las plantillas de hooks (la raíz de su instalación) | `test/project-resolution.test.mjs` y `test/hook-project.test.mjs` | — |
| ¿Quién escribe una unit y con qué autoridad? | `src/work/planning-authority.mjs` (`requirePlanningAuthority`: sólo la sesión del orchestrator, con su `--session-id`; las credenciales del planner, retirado en 20.0.0, se rechazan con `PLANNING-AUTHORITY-PLANNER-RETIRED`) | `test/planning-authority.test.mjs` y `test/single-flow.test.mjs` | — |
| ¿Quién cierra lo que deja un comando de prueba, y cuánto puede durar? | `src/core/owned-command.mjs` (`runOwned`: el resultado al terminar el comando, el cierre de lo que dejó, la ficha en `NILO_HOME/processes/` y `sweepAbandoned`, que cierra lo de un Nilo muerto; `ownTree` para el árbol temporal), sobre `src/core/process-table.mjs` (quién es un proceso en cada sistema) y `src/core/processes.mjs` (`onTermination`, el único gestor de señales). El tiempo máximo es `config.execution.command_timeout_minutes` (60). Un `deploy` deja vivos los servicios que arranca (`keep`) | `test/owned-command.test.mjs` | — |
| ¿Cabe otra tarea pesada en la máquina? | `src/core/machine-load.mjs` (`machineMemory`, `takeTurn`: turnos en `NILO_HOME/processes/`, de todos los proyectos, y `machine-load.jsonl`, cómo estaba la máquina al empezar y al acabar cada una). La admisión la mira para los agentes (tope `memory`), y `execution.mjs` pide turno para cada suite o compilación. El mínimo es `agent_runtime.limits.min_free_memory_mb` | `test/machine-load.test.mjs`, `test/admission.test.mjs` | — |
| ¿De quién es un proceso que quedó abierto y se puede cerrar? | `src/core/process-owners.mjs` (cada sesión y run, con el programa que los lleva y su final, en `NILO_HOME/owners/`) y `src/execution/leftovers.mjs` (lo que llevan su marca; sólo se cierra solo lo que es de prueba, de una sesión terminada y sin puertos). `processes:list` y `processes:clean`, el aviso al abrir y el cierre en SessionEnd pasan por aquí | `test/leftovers.test.mjs` | — |
| ¿Quién cierra un agente que perdió a su supervisor, y qué agentes hay abiertos? | `src/core/lost-agents.mjs` (la ficha `kind: "agent"` que escribe `superviseProcess`; sólo cierra si el supervisor ya no existe y el agente es el mismo proceso) y `src/execution/agent-processes.mjs` (la lista del equipo, también los que no lanzó Nilo). Lo piden la apertura de sesión, `wake`, `markStaleRuns` y `processes:clean`; `closeLostUnattended` cierra además la sesión desatendida que se quedó sin supervisor | `test/lost-agents.test.mjs` | — |
| ¿Qué órdenes esperan el permiso del propietario y qué alcanza un agente en este equipo? | `src/governance/delicate-actions.mjs` (catálogo único, del que salen también `UNATTENDED_DENY` y las reglas del chat), `src/execution/delicate-gate.mjs` (preguntar, negar o gastar un permiso de un solo uso) y `src/governance/agent-reach.mjs` (`agent-reach` en `doctor`) | `test/delicate-actions.test.mjs` | — |
| ¿Quién puede cambiar los permisos y hooks que vigilan a los agentes? | `src/governance/host-protection.mjs`: qué rutas son (el gate se las niega a todo agente y el encierro del chat las monta de sólo lectura), qué comandos de Nilo las tocan y su huella, en `NILO_HOME/protection/`. `doctor`, `next` (`protection_notice`) y la apertura de sesión avisan de lo que cambió por fuera hasta `nilo agents:hooks:sync --apply` | `test/host-protection.test.mjs` | — |
| ¿Qué queda por desplegar y quién lo autorizó? | `src/execution/deploy.mjs` (`.Nilo/runtime/deploy.json`, `config.deploy`, el gate del proyecto) | `test/deploy-after-pass.test.mjs` | — |
| ¿Autorizó el propietario este comando que actúa fuera de la máquina? | `src/execution/authorized-command.mjs` (`commandAuthorization`: pregunta en el gate del proyecto por la huella del comando y copia a `authorized_by` en la clave de config de cada llamador) | `test/authorized-command.test.mjs` | — |
| ¿Cruza mal una unit con el resto de su plan? | `src/work/plan-lint.mjs` (`planSignals`, `sharesAcceptance`: lo usan `work:add`, `work:update`, `work:plan:write`, `plan:lint` y el lote) | `test/plan-lint.test.mjs`, `test/plan-lint-flow.test.mjs` | — |
| ¿Qué le falta a un proyecto y no sabe pedir su dueño? | `src/quality/suggestion-catalog.mjs` (las piezas, con qué señales convienen, cuándo están resueltas y su pregunta: aquí se añade una) y `src/work/suggestions.mjs` (`suggestionDue`, para `next`, y `nilo suggest:*`). Las señales salen del árbol, sin modelo, o de `signals` de una initiative | `test/suggestions.test.mjs` | — |
| ¿Qué Docker usa una orden de este proyecto y qué alcanza? | `src/execution/docker-access.mjs` (`dockerEnvironment`, sólo lee; `machineDockerEnvironment`, para hablar con el del equipo) y `src/execution/project-docker.mjs` (`nilo docker:*`, `useProjectDocker`). Ve el proyecto con `src/governance/project-guards.mjs`, igual que el encierro del chat | `test/project-docker.test.mjs` | — |
| ¿Espera una initiative la auditoría de su plan? | `src/work/plan-audit.mjs` (`planAuditGate`: lo usa `next` para retener y dar el paso; `recordPlanAudit`, `nilo plan:audit`) | `test/plan-audit.test.mjs`, `test/state-reachability.test.mjs` | — |
| ¿Quién escribe el almacén de trabajo y qué cambió por fuera? | `src/work/unit-storage.mjs` (`writeUnit`, `writeTree`: único escritor), `src/work/store-journal.mjs` (`WORK_STORE` y `WORK-STORE-OUT-OF-BAND`) y `src/core/store-journal.mjs` (el diario y la comparación de todo almacén) | `test/work-store-journal.test.mjs` | #85 |
| ¿Qué cambió por fuera en `.Nilo/scm`? | `src/core/snapshot.mjs` (`SCM_STORE` sobre el diario de `src/core/store-journal.mjs`; `readSnapshot` y `storedContent` verifican id y objeto al leer) y el `verify` de cada proveedor en `src/core/scm.mjs` | `test/scm-store-journal.test.mjs` | #95 |
| ¿Son los hooks instalados los que genera Nilo? | `src/agents/hooks.mjs` (`renderHandlers`, el único generador; `agentIntegrationStatus` compara lo instalado con él) | `test/agent-integration.test.mjs` | #95 |
| ¿Qué rutas guardadas son de la raíz sin git? | `src/core/snapshot.mjs` (`snapshotBoundary` y `snapshotFiles`, el único camino a `snapshot.files`; `credentialPath` y `exampleWithKey` de `src/core/untrusted-text.mjs` para lo que es entorno) | `test/scm-per-path.test.mjs`, `test/scm-none-surface.test.mjs` y `test/scm-credentials.test.mjs` | #93 |
| ¿Esta ruta es de esta instalación? | `src/core/project-boundary.mjs` (`outsideProject`, `writeOutsideProblem`: fuera de la raíz o dentro de una instalación anidada) y `unitWriteOutsideProblem` en `src/work/work-items.mjs` | `test/project-boundary.test.mjs` y `test/multi-repo.test.mjs` | #86 |
| ¿Qué se puede preguntar a lo que corre? | `src/knowledge/probes.mjs` (`PROBE_TYPES`: catálogo cerrado con su consulta fija por plataforma; `runProbe` y `recordProbe`, con la huella de la salida y sin secretos en claro) | `test/explore-probes.test.mjs` y `test/explore-inventory.test.mjs` | — |
| ¿Qué prueba exige cada clase de hallazgo? | `src/knowledge/findings-ledger.mjs` (`CLASS_EVIDENCE` y `normalizeFinding`) | `test/explore-findings.test.mjs` | — |
| ¿Se inspecciona este proyecto y cuándo vence? | `src/autonomy/machine.mjs` (`projectInspection`, `assertInspectionAllowed`: el interruptor por proyecto en `NILO_HOME`) y `src/autonomy/inspection-schedule.mjs` (`inspectionDue`: 24 horas desde el último lanzamiento) | `test/autonomy-machine.test.mjs` y `test/autonomy-wake.test.mjs` | — |
| ¿Qué comprueba la inspección sin modelo y es el mismo hallazgo que ayer? | `src/knowledge/inspection.mjs` (`projectChecks`, `runInspection`) y `src/knowledge/findings-ledger.mjs` (`upsertInspectionFinding`, `resolveInspectionFinding`: la huella y el ciclo abierto, resuelto, descartado) | `test/inspection.test.mjs` | — |
| ¿Qué revisa la capa con modelo y hasta dónde se revisó? | `src/knowledge/inspection-explore.mjs` (`inspectionScope`, `startInspectionExplore`) y `src/knowledge/inspection-runs.mjs` (`inspectionBaseline`) | `test/inspection-explore.test.mjs` | — |
| ¿Un hallazgo de la inspección es trabajo o una pregunta? | `src/knowledge/findings-ledger.mjs` (`inspectionRisk`) y `src/knowledge/inspection-triage.mjs` (`triageInspection`) | `test/inspection-triage.test.mjs` | — |
| ¿Cuándo nace una unit de limpieza y quién la autorizó? | `src/knowledge/explore.mjs` (`classifyExploration` pregunta en un lote, `applyExploration` crea sólo lo concedido) y `src/work/human-gate.mjs` (`linkAuthorization`, `requireAuthorization`) | `test/explore-gate.test.mjs` | — |
| ¿Qué dice el informe de la exploración? | `src/knowledge/exploration-report.mjs` (`renderReport`, `reportStatus`), generado de los hallazgos | `test/explore-report.test.mjs` | — |
| ¿Quién está trabajando ahora? | `src/runtime/live-subagents.mjs`: los subagentes que su host anunció y, de un encargo, `delegationLife` (vive si dan señal su run, su subagente o su sesión; con la duda, «sin señal»). Lo leen `nilo top`, la página, el chat y `nilo update` | `test/live-subagents.test.mjs` | — |
| ¿Qué ve el propietario y de dónde sale? | `src/view/project-view.mjs` (`projectView`: compone los lectores dueños, no lee ficheros de estado ni escribe) y `src/view/activity.mjs` (`projectActivity`) | `test/project-view.test.mjs`, `test/view-activity.test.mjs` | — |
| ¿Qué decide `next` y qué escribe al decidirlo? | `src/work/next.mjs` (`nextDecision`: sólo lee; `applyNextEffects`: persiste el corte de un run, la decisión de seguir sin un insumo y los avisos entregados, y sólo lo llama `nilo next`) | `test/next-effects.test.mjs` (el árbol de `.Nilo` no cambia tras la vista, `wake` y el relevo; cada aviso llega una vez) | — |
| ¿De quién es cada clave que Nilo escribe en la configuración de Claude Code y de Codex? | `src/agents/hooks.mjs` (`settingsOwnership`: es de Nilo si su valor es el que registró en `integration.json`; `seededIntegrationRecord`, la migración única) | `test/agent-integration.test.mjs` (cada clave × estado previo × apply, apply con otro valor y remove) | — |
| ¿Qué modelo y esfuerzo corre un subagente? | `src/agents/launch-settings.mjs` (`launchSettings` contra el perfil nativo instalado, `effectiveLaunch`, `HOST_LAUNCH`) y las gamas de cada proveedor, su modelo vigente y su clase en `src/agents/model-catalog.mjs` (`resolveModel`, `modelClass`) | `test/role-matrix.test.mjs` (rol × riesgo × perfil instalado × host) | — |
| ¿Cabe otro subagente pesado? | `src/agents/opus-cap.mjs` (`admission`, la única decisión; `delegation:add` la toma bajo el candado `control`, `next` y el lote en lectura) | `test/opus-cap.test.mjs` (delegaciones a la vez desde dos sesiones) | — |
| ¿Qué resultados tuvo el flujo? | `src/runtime/outcomes.mjs` (`readOutcomes`: rondas por run, primera auditoría por bloque del registro de bloque, auditorías con su auditor, duración activa medida), que consumen `nilo metrics` y la matriz del Observatorio | `test/view-usage.test.mjs` | — |
| ¿Mejoró el trabajo de agentes? | `src/runtime/flow-metrics.mjs` (`flowMetrics`, `nilo metrics:flow`): cruza el registro de consumo, las sesiones desatendidas, las auditorías, las `plan_signals` de cada unit, las etapas `next`/`turno` y los claims y delegaciones; no tiene registro propio | `test/flow-metrics.test.mjs` | — |
| ¿Hay una vista abierta de este proyecto? | `src/runtime/view-registry.mjs` (`openView`: de esta raíz y con su proceso vivo), la usan `nilo view` y `next` | `test/view-server.test.mjs` | — |
| ¿Se podrá entregar lo que se trabaje en este proyecto? | `readiness` de `src/core/scm.mjs`: repositorio, primera revisión e identidad, con la orden que arregla lo que falte. La hacen `requireCycleUnit` (sin eso no se abre el ciclo), `next`, `init` y `doctor` | `test/first-commit.test.mjs` | — |
| ¿Qué control de versiones tiene cada ruta y en qué repo se mide? | `scm.provider` de `.Nilo/config.json` para la raíz y el `.git` de cada repo bajo ella, leídos sólo por `src/core/scm.mjs` (`scmFor`, el proveedor de la instalación; `installationRepositories`, los repos); `src/core/git.mjs` (`assertRepositoryRoot`, y `gitPaths` y `porcelainEntries` para las rutas) con git; `init` y `mount` lo deciden con `resolveInstallTarget` | `test/scm.test.mjs`, `test/scm-contract.test.mjs`, `test/scm-per-path.test.mjs`, `test/scm-install.test.mjs`, `test/repository-root.test.mjs`, `test/installation-topology.test.mjs`, `test/git-paths.test.mjs` | #74, #87 |
| ¿Qué sale de este equipo hacia quien mantiene Nilo? | Nada mientras `RECEIVER` de `src/core/improve-ledger.mjs` sea null, y después sólo con un sí del propietario: `src/runtime/improve.mjs` (`improveStatus` enseña el envío, `answerImprove`, `sendImprove`). Qué cabe en él lo decide `src/runtime/improve-format.mjs` (`shipmentProblems`), que usa también quien lo recibe | `test/improve.test.mjs`, `test/improve-format.test.mjs` | — |
| ¿Qué lee una operación una sola vez? | `src/core/read-scope.mjs` (`withReadScope`, `scopedRead`, `scopedText`): lo abren la decisión de `next` y el hook de autonomía; lo consultan los lectores del árbol, las units, los runs, los runs externos, la topología y `resolveProject` | `test/read-scope.test.mjs`, `test/next-budget.test.mjs` | 1.0.24 |

- **Estado de la unit:** los estados son `READY`, `IN_PROGRESS`, `AWAITING_AUDIT`, `AWAITING_SECURITY_RETEST`, `BLOCKED`, `DONE` y, desde 10.0.0, `REMOVED`: una unit retirada está cerrada pero no satisface a quien depende de ella, y cada lector pregunta por lo que significa (`isClosed`, `satisfiesDependency`, `isDelivered`), no por el literal. Pasa por un juicio antes de `DONE` toda unit de código y toda unit de riesgo `high` o mayor (`requiresAudit`); las demás llegan a `DONE` con su entrega. Quién juzga lo decide una sola regla, `auditedByAgent` (20.0.0): un auditor independiente si el riesgo es `high`, `critical` o `l5`; si no, la aceptación del bloque, que corre Nilo con la sesión del orchestrator. Desde cada estado abierto hay un rol que puede continuar, y siguiendo sólo a `next` toda combinación llega a `DONE` o a una pregunta del propietario.
- **Reserva:** el write-set de una unit es una reserva, no una jaula. La reserva es el write-set más sus extensiones, y está viva mientras la unit no está en `DONE` y tiene un claim de escritura vivo o ya entregó. Lo que cambió una unit es lo que su reserva cubre y difiere de la base de su candidato, commiteado o no: con reservas disjuntas el dueño de cada ruta se sabe sin medirlo. La base es el commit con que se abrió el run y, para lo que git no guarda, el hash de lo que la reserva tenía sin trackear al abrirlo (`untracked_base`, 20.1.0): lo que sigue igual no cuenta, lo editado o borrado sí. Si dos reservas se cruzan, si un alcance cabe en otro y si un `forbidden` anula un `write` se decide con la semántica del glob, segmento a segmento (`patternsIntersect`, `patternContains` en `#execution/code-unit`, 20.1.0): `src/x/*/y.css` cabe en sí mismo y sólo reserva lo que nombra. Dentro de un bloque, la reserva sin titular de una unit de código entregada no retiene a otra unit de código del mismo bloque (`retainingReservation`, 21.1.0, #90): la que construye encima lo hace a propósito y el bloque juzga las dos juntas, así que una dependencia entre hermanas que escriben el mismo fichero, o la culpable que vuelve tras un FAIL, ya no se bloquean. Con titular sigue reteniendo, porque dos escritores no comparten fichero, y la de otro bloque también.
- **Lote:** el lote es de la initiative en foco y de su fase abierta. Entran sus units `READY` sin claim con las dependencias cumplidas (en `DONE` o, dentro de su bloque, entregadas), sin pregunta pendiente y cuyo write-set no pisa una reserva viva ni la de otra unit ya elegida; la elección es voraz en orden del árbol. Tampoco salen juntas, ni con una que trabaja con su claim, dos units que se juzgan con el mismo comando de aceptación, salvo que una lo declare aislado (`sharesAcceptance`, PL1 1.5.0). Lo que espera lleva su motivo (`depends_on`, `human-gate`, `reservation`, `acceptance-overlap`, `write-outside-project`).
- **Revisión del plan:** `src/work/plan-lint.mjs` (PL1, 1.5.0) cruza cada unit de código abierta con las demás de su initiative: `acceptance-broad`, `acceptance-collision`, `acceptance-template` y `missing-dependency`. La corren `work:add` y `work:update` (en riesgo `high` o mayor rechazan con `PLAN-LINT-<SEÑAL>` salvo justificación en el `execution_profile`), `work:plan:write` (en `plan_lint`) y `nilo plan:lint`.
- **Auditoría del plan:** `src/work/plan-audit.mjs` (AU1, 1.5.0). Una initiative con alguna unit abierta de riesgo `high`, `critical` o `l5`, o con más de `agent_runtime.plan_audit.min_units` (8), no lanza lo que no empezó hasta que un auditor delegado con `delegation:add --plan` deja PASS con `nilo plan:audit`; `next` da el paso (delegar, esperar o, tras un FAIL, corregir con sus hallazgos), el lote las deja en `plan-audit` y el payload trae `plan_audit`. El veredicto guarda el riesgo de cada unit auditada en `.Nilo/runtime/plan-audits/<initiative>.json`: una unit de riesgo alto que no estaba lo deja sin valor (`stale`).
- **Carril:** el host, el único desde 13.0.0. `authorizeOperation` exige el claim de la unit y una operación contenida; no hay runner que configurar.
- **Ayuda y parser:** la sintaxis de un comando es su línea de uso más las líneas de continuación que sólo traen flags. `checkCliCommand`, y con él cada comando que emite `next`, se valida contra eso. Un flag que el parser acepta sin estar en ningún uso figura, con su motivo, en la lista de la prueba. Un comando retirado responde con la versión que lo retiró y su reemplazo.
- **Evidencia perdida:** lo fijado antes de 5.20.1 no tiene copia. Si su contenido ya no existe, se restaura con el que se fijó: desde 13.0.0 una pérdida no se atesta. Una atestación registrada hasta 12.x se sigue leyendo como aviso que nombra al auditor, no como verificado (#66).
- **Evidencia de un finding:** lo que prueba es el contenido fijado, no la ruta. Al fijarlo se guarda una copia en `.Nilo/runtime/finding-evidence/<sha256>`, y la verificación lo recupera del candidato (el objeto de git o la instantánea), de su ruta o de esa copia. Una ruta cambiada con la copia intacta es un aviso; una copia alterada es un error.
- **Control de versiones:** lo declara `scm.provider` (12.1.0, #87) y el flujo no llama a git: pide al proveedor del proyecto (`scmFor`) el candidato, lo cambiado desde una base, la historia, el contenido en una revisión y el acto de congelar.
  - **`git`:** un proyecto es la raíz de su repositorio. Las rutas de `status` y `diff` son relativas a la raíz del repositorio y cubren el repositorio entero, así que un `.Nilo` dentro de otro repositorio falla con `NILO_REPOSITORY_ROOT_REQUIRED`, que nombra la raíz real y las salidas. Un worktree vinculado es la raíz de su propio árbol. Sin repositorio, lo que mide, compara o congela falla con `SCM-REPOSITORY-MISSING` en vez de medir nada en silencio.
  - **`none`:** instantáneas de Nilo en `.Nilo/scm/`. Una instantánea es un manifiesto con el sha256 de cada fichero, su padre y su mensaje; su id es el sha256 de ese cuerpo y hace de commit, y `HEAD` nombra la cabeza. Congelar (`scm:commit`, el PASS de un bloque) crea una nueva con sólo esas rutas como están, y guarda su contenido; la base guarda hashes, no ficheros. Se mide lo que hay bajo la raíz salvo los directorios generados (`SKIP_DIRECTORIES`), los repos anidados, que mide cada uno su git, y los ficheros de credenciales (`credentialPath`: `.env*`, claves privadas), que son entorno como lo es lo que git ignora: no se miden, congelarlos se rechaza (`SCM-PATH-EXCLUDED`) y el árbol del bloque los copia (21.1.0). Un ejemplo (`.env.example`, `.env.sample`) es contenido y se guarda como cualquier fichero, salvo que lleve dentro lo que parece una clave: entonces queda fuera y se nombra en `withheld`, en `scm:status` y en la entrega (AM2, 1.8.2). Lo guardado se lee con el límite de ahora (`snapshotFiles`, 21.1.0, #93): una carpeta que pasó a ser repo después de la base ya no es de la raíz al montar, comparar ni heredar al congelar, y la cabeza siguiente no la lleva. `HEAD` y las instantáneas sólo cambian con la CLI y llevan su diario (`.Nilo/scm/journal/scm.jsonl`): antes de congelar, montar o medir un candidato el proveedor lo verifica, una instantánea se comprueba contra su id y un objeto contra su nombre al leerlos, y lo que difiere es `SCM-STORE-OUT-OF-BAND` (21.1.0, #95). La caché de medidas (`index.json`) no es estado y no se verifica. Dentro de un repositorio padre no se le pregunta nada a git.
  - **Rutas de git (1.0.24).** Toda lista de rutas que Nilo lee de git usa `-z` (`gitPaths`, y `porcelainEntries` para `status --porcelain`): una ruta con tildes, comillas o tabuladores llega entera, con `/`. Sin `-z`, git la cita (`core.quotePath`) y ninguna reserva la cubría.
  - **Varios repos (16.0.0).** `scmFor` es el proveedor de la instalación: la raíz con el suyo y cada directorio con `.git` bajo ella (sin bajar a los generados ni a otra instalación). Los repos los calcula `installationRepositories`, una vez por operación (1.0.24). Cada ruta se mide en el repo más profundo que la contiene, con rutas relativas a la instalación, y una revisión es la de cada repo (`repos:<ruta>@<id>;…`; con un solo repo, la suya). Congelar hace un commit en cada repo que toca, con su identidad, y dice cuál hizo cada uno: `scm:commit` devuelve `commits` (repo, sha, rutas) y `scm:status` agrupa lo sin congelar por repo con su proveedor (21.1.0).
  - **Un repo que la revisión no nombra (RN1, 1.8.2).** Apareció después, o entonces no tenía historia. Su «antes» es lo que guardaba en esa carpeta el repo que lo contiene (`originOf` en `scm.mjs`), y con él se mide, se monta y se compara. Si nadie guardaba nada, se mide desde su propia historia, la entrega lo nombra en `without_before` y la aceptación no se compara con la base (`UNAVAILABLE`): no saber qué había no es saber que no había nada.
- **Lo que una entrega dice que cambió entra en ella o se rechaza (AM1, 1.8.2).** El hook sólo suma a la reserva lo editado con las herramientas del host; lo cambiado desde la terminal llega declarado en `extensions` o `files_changed`. `reserveDeclared` lo pasa por `writeDecision`, la misma decisión que una edición, antes de medir: entra, o la entrega se rechaza entera (`CODE-DELIVERY-PATH-REFUSED`). Lo declarado que no cambió queda en `declared_unchanged`.
- **Una aceptación inestable vuelve a su rol (IE1, 1.8.2).** Con `INESTABLE`, el rol de código de la unit la puede reclamar desde `AWAITING_AUDIT`: `claim` devuelve el run a `DEVELOPING` (suceso `stabilize`), abre otra ronda y sube el tope en una, así que no gasta intento. Cuántas veces puede lo dice `MAX_STABILIZATIONS`; después decide la sesión. Si la entrega vigente está inestable se lee del run (`unstableAudit`), no del registro del bloque, que no sabe si después se entregó otra cosa. Lo que mueve un run (estados, sucesos, turno y escritura) vive en `code-run-transitions.mjs`, que `claims` puede importar.
  - `init` lo decide: el que se pide con `--scm`, o git si la raíz es la de un repositorio y `none` si no hay ninguno. `scm:use` lo cambia después; pasar a `none` toma la base dejando fuera lo que reservan las units en marcha, que cuenta como cambio suyo.

## El árbol de trabajo

Una unit define objetivo, alcance de lectura/escritura, riesgo, aceptación y pruebas. Para unidades de código, el contrato incluye además no objetivos, guía de implementación y límites explícitos. La sesión del orchestrator, que planifica, completa ese contrato antes de persistirlo, y antes de fijar un write-set lee el código que la unit toca. Cómo se escribe un árbol y una unit de código lo dice la guía `planning`, que `next` adjunta a cada paso de planificación.

Toda unit vive en una posición del árbol y quien planifica la declara al crearla: Initiative (un problema que se publica solo) → Fase (etapa del trabajo) → Bloque (units que corren en paralelo y se comprueban juntas al final) → Unit. Sólo la initiative lleva nombre, un slug que dice qué es (`creacion-componente-btnSubmint`), único entre activas y archivadas. Nilo numera fases, bloques y units por initiative desde `000` (`P-000/B-009/U-000`), secuenciales en toda la initiative y sin reutilizar nunca un número, y la referencia de una unit es `<initiative>/U-000`. `work:add` recibe la ubicación completa —por nivel, el número de un nodo existente o uno nuevo con lo que lo define— y rechaza la ubicación omitida o un id que Nilo no asignó. `work:update` con `placement` reubica lo existente y `work:placement` lista lo que falta. Hasta 8.1.0 había un nivel de sesión entre fase y bloque; una ubicación que la nombra falla con `UNIT-PLACEMENT-SESSION-RETIRED`, y `upgrade` aplana los árboles que la tenían sin cambiar los números de bloques y units.

`work:add --initiative` registra la initiative en `work-plan.json` y en su `initiative.json`. El árbol se reescribe con `work:plan:write`, cuyo archivo de entrada es siempre un manifiesto `work-plan` 2.0.0 completo con `initiatives[]` inline; el comando materializa los `initiative.json` y deja el manifiesto 3.0.0 con sólo sus ids. `work:add --from FILE` lee la unit entera de un JSON y la valida de una vez: devuelve todos los errores juntos (`WORK-ADD-INVALID`), cada uno con su campo y un ejemplo. `--dry-run` recorre las mismas validaciones y no escribe. Los ficheros de entrada de la CLI (`--from`, `--response`, `--diagnosis`, `--check-results`…) se nombran como en cualquier CLI, absolutos o relativos al cwd, y tienen que caer dentro de la instalación también tras resolver enlaces (`cliInputPath`, 20.1.0); la ruta del `code_unit` que nombra un `--from` y las rutas de alcance siguen relativas a la raíz. Una unit sin `risk` toma el mínimo que exige su alcance (nunca por debajo de `medium`); uno declarado por debajo se rechaza con ese mínimo y su motivo.

**El CRUD de units (10.0.0).** Crear, leer, cambiar y retirar una unit son cuatro comandos, y sólo los de escritura exigen autoridad de planificación: la sesión del orchestrator con su `--session-id` (20.0.0), que planifica cualquier initiative. Hasta 19.x era la del planner sobre su initiative (claim `planner` vivo, delegación `DISPATCHED` y contexto de planificación igual a la initiative); `--agent-id`, `--claim-id`, `--delegation-id` y `--planning-context` en un comando de planificación se rechazan con `PLANNING-AUTHORITY-PLANNER-RETIRED`:

- `work:add --from FILE` la crea y guarda quién lo hizo en `created_by` (la sesión del orchestrator y la initiative; en una unit de antes de 20.0.0, la delegación del planner).
- `work:show --id ID` la da entera y lo que la rodea: ubicación, dependencias con su estado, dependientes, run, claim, reserva y su registro de cambios. Es de lectura, para cualquier rol, y lee igual una unit viva, archivada o retirada.
- `work:quick` (`src/work/quick-request.mjs`, 1.7.0) es la entrada corta de un pedido pequeño: deriva el fichero de la unit, la crea con `work:add --from` y la lanza con `delegation:add`. No es otro flujo: mismas validaciones, aceptación y juicio. Se niega (`QUICK-NOT-SMALL`) con más de `ROUTINE_LIMITS.max_files_changed` ficheros, un patrón, riesgo que juzga un auditor o rutas que protege la arquitectura.
- `work:update --id ID --from FILE --reason TEXT` cambia los campos que trae el fichero. La clase de cada campo (`unit-fields`) decide: `identity` y `runtime` se rechazan (`WORK-UPDATE-FIELD`); `contract` conserva el juicio de la enmienda y cierra el run abierto, salvo que sólo amplíe el alcance del `code_unit` (`scopeWidens`, 20.1.0): entonces el run toma el contrato en su sitio con su ronda y su presupuesto, y una entrega reprobada por el alcance que ya cabe vuelve a `AUDITING` (evento `contract-widen`); `planning` incluye riesgo, perfil, `depends_on`, rol, entregable y seguridad; `placement` reubica con la forma de `work:add --from` y valida el árbol de origen y el de destino. Una dependencia nueva existe, no es la propia unit ni una `REMOVED`, no cierra un ciclo y no vive en una fase posterior; añadir a una unit en curso una que no se cumple (ni en `DONE` ni, dentro de su bloque, entregada) se rechaza. Todo cambio deja una sola constancia en `changes[]`: campos, valores anteriores, hashes, razón, sesión que lo hizo, estado y run.
- `work:remove --id ID --reason TEXT` retira una unit que no entregó: pasa a `REMOVED` con la constancia `removal`, sale del árbol, su run abierto se cierra `FAILED` y se conserva en el historial con su evidencia. Lo entregado no se retira (`WORK-REMOVE-DELIVERED`) mientras quede algo de ello en el proyecto o en la historia; si se deshizo entero, sí (1.8.4). Una referencia abierta —un dependiente, un hallazgo, una pregunta del Human-Gate, un claim o una delegación— lo impide (`WORK-REMOVE-REFERENCED`), con cada referencia y su remedio. No se borra en cascada.

`work:amend`, `work:risk`, `work:profile` y `work:place` se retiraron en 10.0.0 por `work:update`, y `work:plan:status` sin reemplazo: el estado de una unit lo mueven su run, sus claims y su historia.

**El almacén sólo cambia por sus comandos.** `unit-storage` es el único escritor de units y árboles, y cada escritura deja en el diario `.Nilo/work/journal/<initiative>.jsonl` su sha256, el comando y el actor. `work:verify`, `validate` y `next` comparan cada fichero con su última entrada: una diferencia, un fichero sin entrada o uno que falta es `WORK-STORE-OUT-OF-BAND`, y `next` lo da primero con el remedio (restaurarlo con git o repetir el cambio con su comando). `work:index:rebuild` no reestampa mientras haya diferencias, y el gate de escritura niega Edit y Write sobre `.Nilo/work/queue`, `.Nilo/work/history` y `.Nilo/work/journal`; los `--from` se redactan en `.Nilo/runtime/planning/`. El diario no se firma: su objetivo es que el atajo no pase inadvertido. El almacén de instantáneas (`.Nilo/scm`) es el segundo almacén con diario desde 21.1.0, con la misma comparación.

**Quién escribe cada área de `.Nilo/` (21.1.0, #95).** Una sola tabla, `HARNESS_AREAS`. Un agente redacta `runtime/planning/` (los ficheros que lee un comando), `runtime/human-gate-answers.json`, `runtime/evidence/`, `exploration/drafts/`, `memory/` (la memoria del proyecto), `docs/` y, desde 21.2.0, el `out/` de cada run de agente externo (`runtime/external/<run>/out/`). Lo demás lo escribe la CLI: el gate deniega Edit y Write con el comando que lo cambia (`scm:commit`, `agents:hooks:sync`, `claim`, `owner:set`, `upgrade`…), y lo que no está declarado bajo `.Nilo/` también se deniega. El alcance primario de cada rol en el catálogo, que el prompt lee como autoridad, sólo nombra áreas que redacta un agente. Hasta 21.0.0 todo `.Nilo/` era «estado del harness» y se permitía.

El árbol tiene un estándar que el código hace cumplir, con un solo validador (`initiativeTreeErrors`, `src/work/unit-placement.mjs`) que usan todos los escritores —`work:add`, `work:update`, `work:remove`, `work:plan:write`, `work:reconcile`— y toda lectura del plan, y que devuelve todos los incumplimientos a la vez:

- **Fases como etapas** (`src/work/phase-kinds.mjs`): `exploracion`, `planeacion`, `diseno`, `desarrollo`, `verificacion` y `entrega`, cada una con su propósito, sus roles y los tipos de unit que admite. Una unit que no encaja falla con `PHASE-KIND-MISMATCH`, que nombra la fase donde cabe o cómo abrirla. Sólo `desarrollo` admite `kind: "code"`, así que sólo ella toca producto.
- **Las fases se abren en orden** (`phaseGate`): la fase abierta de una initiative es la primera, por número, con una unit que no está en `DONE`. `claim` rechaza abrir una unit `READY` de una fase posterior (`WORK-PHASE-NOT-OPEN`) y `next` y el lote leen la misma regla. Lo que ya está abierto sigue.
- **Sin topes ni mínimo:** ningún nivel tiene un máximo, y un bloque puede tener una sola unit (15.0.0). Hasta 14.x un bloque se lanzaba con al menos dos y el de una volvía al planner, que tenía que inventar trabajo para completarlo: un pedido suelto es un bloque de una unit, que se lanza y se audita en cuanto entrega.
- **Planifica la sesión del orchestrator (20.0.0):** con su sesión como autoridad (`--session-id`, que el hook completa) escribe cualquier unit y cualquier árbol (`work:add`, `work:update`, `work:remove`, `work:plan:write`), en cualquier initiative. `created_by`, `changes[]` y `removal` guardan su `session_id`. De 15.0.0 a 19.x la sesión sólo escribía una unit suelta, sola en su bloque (`PLANNING-AUTHORITY-ORCHESTRATOR-*`), y un árbol era del planner; ese límite ya no existe. `next`, sin units abiertas, da el `work:add` de la sesión.
- **Una initiative, un propósito que se publica sola (19.0.0):** la initiative declara `purpose` (el único problema o mejora que resuelve) y `release` (qué ve el propietario en producción cuando termina, sin las demás), en `NODE_DECLARATIONS` como las de fase y bloque: `work:add` (`--initiative-purpose`, `--initiative-release` o `initiative_purpose`/`initiative_release` en `--from`) y `work:plan:write` rechazan una nueva sin ellas, y una que existe no se redeclara al colgarle una unit. Que resuelva un solo problema no se adivina leyendo el texto: quien planifica lo declara y `work:review`, `work:definition-report` y `nilo view` lo ponen delante del propietario. La guía es `initiatives`.
- **Una initiative no espera a otra (19.0.0):** una unit no depende de una unit sin terminar de otra initiative. `crossInitiativeDependencies` (`#work/initiative-dependencies`) da cada `depends_on` que cruza y si ya se cumple; `assertNoCrossInitiativeWait` compara el grafo entero antes y después de una escritura, así que `work:add` y `work:update` (`depends_on` y `placement`) rechazan en las dos direcciones lo que la escritura introduce (`WORK-DEPENDENCY-CROSS-INITIATIVE`), con el remedio: la misma initiative o degradación elegante. Hacia una unit `DONE` se admite: esa parte ya está publicada. `work:plan:write` no mueve units entre initiatives. Las cruzadas de antes se avisan en `validate`.
- **Árbol anterior al estándar:** el upgrade renumera los árboles de 6.x y deja sus fases sin tipo, y desde 19.0.0 marca también la initiative viva que no declara `purpose` y `release`; en los dos casos con `restructure_required` y su motivo. Sus units se leen y se trabajan, pero el árbol no admite units nuevas hasta que `work:plan:write` lo reescriba declarado.

`work:reconcile` inspecciona la cola, el manifiesto, cada árbol y el índice; su preview no escribe y `--apply` sólo completa datos recuperables. `work:verify` exige igualdad persistida exacta. Al llegar una unit a `DONE`, Nilo sincroniza los padres, archiva la unit y regenera las vistas automáticamente.

Una unit que declara una integración externa enlaza contratos inmutables bajo `.Nilo/knowledge/external-contracts/`. Cada referencia nombra el servicio, el contrato observado y los aspectos consumidos. La validación vuelve a leer las rutas observadas, así que una unit con contrato ajeno, incompleto o mutado falla cerrada. La evidencia fija una revisión observada; no asegura que el proveedor no cambie después.

## Una instalación por raíz de trabajo

Hay un solo modo (16.0.0): Nilo se instala una vez en la raíz de trabajo y cubre todos los repos que hay bajo ella. Hasta 16.0.0 el modo se declaraba al instalar (`standalone` o `ecosystem`) y un ecosistema tenía una instalación por servicio que se pedían trabajo entre sí (peticiones, buzón, despertar y `request:wait`, de 10.1.0 a 12.2.0). Lo que distingue a cada proyecto lo descubre la exploración.

- **Una unit escribe dentro de su instalación (11.0.0; U3, 16.0.0).** `#core/project-boundary` es el único dueño de «esta ruta es de esta instalación»: fuera queda lo que sale de la raíz (relativo con `..` o absoluto) y lo que cae en una instalación anidada —el primer directorio con `.Nilo/config.json` entre la ruta y la raíz—, porque las instalaciones se anidan (#86). Un repo anidado es de la instalación. `work:add` y `work:update` rechazan escribir fuera (`WRITE-OUTSIDE-PROJECT`); el write-gate lo deniega antes de toda regla de reservas y nunca lo suma a una reserva. El alcance de lectura es también la instalación, y se comprueba al escribir la unit: una de antes que leyó o escribió fuera se lee, pero si escribe fuera no se reclama ni se lanza: `next` la da a la sesión del orchestrator para replanificarla (`UNIT-WRITES-OUTSIDE-PROJECT`).
- **Commit por unit y por repo.** El PASS del bloque mide una vez lo que cada unit tiene sin commitear, comprueba la identidad Git en los repos donde va a commitear y commitea cada unit repo a repo; `unit_commit` lleva el commit de cada repo. Si un hook rechaza en un repo, lo de los anteriores queda en su historia y la siguiente auditoría commitea lo que falta.
- **Cuenta Git por repo.** `git:identity:show|apply|check` y `git:hooks:install` recorren los repos git de la instalación con el perfil de la instalación y los remotos y la ruta de cada repo; con la raíz como único repo responden como siempre. `next` nombra el repo de cada bloqueo de identidad.
- **Sobre qué instalación trabaja un comando (12.2.0).** La que contiene `--project` (por defecto el cwd): el primer directorio, hacia arriba, con `.Nilo/config.json` (`containingProject`); desde 16.0.0 un `.git` ya no corta la búsqueda, así que una sesión que hizo `cd` a un repo anidado trabaja sobre la raíz. El CLI la resuelve una vez antes de despachar, salvo en los comandos que instalan, y fuera de toda instalación un comando que trata del proyecto falla con `NILO-NOT-INSTALLED` sin escribir nada. Los hooks trabajan sobre la instalación de la sesión, la del propio hook, no sobre el cwd que Claude Code les manda. Los `.Nilo/` que dejaron versiones anteriores en subcarpetas los retira `upgrade` si sólo tienen `runtime/`.
- **Subir un ecosistema de antes (M1).** `upgrade` en la raíz (instalada antes con `nilo init`) archiva en `.Nilo/runtime/legacy-16/` la instalación de cada servicio, el localizador `.Nilo/ecosystem.json` y la raíz de gobierno, quita la integración de agente de los servicios y dice lo que cada uno tenía abierto (units y peticiones) para que la sesión lo replanifique como units. En un servicio, `upgrade` dice cuál es su raíz.

## Ciclo de una unit de código

El flujo developer, juicio del bloque y debugger es el mismo para toda unit de código, y el estado del run es la única autoridad sobre el estado de la unit mientras el ciclo esté abierto: `unitStatusForRunState` traduce uno en otro después de cada paso, y `claim` reconcilia con esa misma tabla antes de decidir quién puede continuar.

1. **Desarrollo en paralelo.** El orchestrator lanza el lote de `next`: varios developers trabajan a la vez en el mismo árbol, cada uno en su reserva. `delegation:add` abre el run si falta (1.7.0; `code:run:start` sigue valiendo a mano), el hook de `Agent` anota el arranque y `code:run:try` deja al developer correr su aceptación por el carril de la unit antes de entregar. `code:run:develop` registra la entrega: lo que cambió dentro de su reserva, y por qué tocó cada extensión (`CODE-DELIVERY-EXTENSION-REASON-REQUIRED`). La unit queda en `AWAITING_AUDIT` y conserva su reserva hasta auditarse. Nadie commitea durante el trabajo: el índice de git es compartido.
2. **Juicio por entrega (1.7.0).** Una entrega se juzga en cuanto está lo que usa, aunque sus hermanas sigan trabajando. `blockAuditState` (`src/work/block-state.mjs`) dice, por unit, si se puede juzgar ya y quién (`judgeable`), y a qué espera si no (`waits_for`): una hermana de la que depende y que aún no se cierra ni se juzga con ella, o una que está escribiendo sus mismos ficheros. Se corre la aceptación de cada una y su PASS la commitea y la cierra. Corre en una copia con lo guardado y lo de la tarea; si falla y en el proyecto hay algo sin guardar que no es de nadie, corre una vez más con ello puesto: si así pasa, el bloque queda `BLOCKED` (`blocked_by: unsaved`) con los ficheros y la orden de guardarlos, sin aprobar ni gastar ronda (JU1, 1.8.4; `src/execution/unsaved-files.mjs`). La base con que se compara es la revisión entera, en su propio árbol (RO1, 1.8.4; `src/execution/base-tree.mjs`). Con la última del bloque va la comprobación conjunta (`joint`), una vez: la aceptación de las ya cerradas y las validaciones que pide el riesgo (`unit` para todo salvo `docs`, `integration` desde `high`). Hasta 1.6.x la unidad de juicio era el bloque: lo entregado esperaba a la última hermana, y una unit de riesgo alto llevaba al auditor a todas. Las cerradas están en el árbol archivado, así que `readBlock` une ese árbol con el de la cola. Desde 1.3.0 sólo las que comprueban algo que el bloque cambió: `affectedBy` (`src/execution/workspace-graph.mjs`) da los paquetes que contienen las rutas entregadas y, por el grafo, los que dependen de ellos, y `scopeAffected` decide con el `scope` de cada validación; la de raíz o sin `scope`, un cambio en el paquete raíz o un bloque sin rutas conocidas lo corren todo. Lo omitido queda en el registro del bloque (`validations_skipped`, con su motivo). El `check` de arquitectura elige sus apps con la misma regla. Todo corre en el árbol del bloque (`mountBlockTree`, 20.1.0): HEAD montado fuera del árbol de trabajo (un worktree de git sin rama, o los ficheros de la instantánea), lo que la reserva de cada unit del bloque tiene distinto de HEAD y el entorno instalado que la revisión no guarda (lo que git ignora, o los directorios que la instantánea salta) enlazado; al terminar se quitan los enlaces y después el árbol. Lo que otras units vivas llevan a medias no está. Si el árbol no se puede montar, el bloque para con `BLOCK-TREE-UNAVAILABLE` y no se juzga sobre el árbol compartido. Desde 1.3.0 el juicio corre desacoplado del agente que lo pide (`src/execution/block-run.mjs`): `code:block:accept` y `code:block:audit` comprueban al momento (`prepareAccept`, `prepareAudit`), escriben el run en `.Nilo/runtime/block-runs/` (`src/work/block-runs.mjs`) y arrancan su supervisor con `detachNilo`, el de los runs externos; el supervisor late con el mismo plazo, juzga con `acceptBlock` o `auditBlock` y deja el veredicto en el registro, que se lee con `code:block:status --run ID [--wait]`. Mientras late, el claim del bloque es del run (`releaseHolderClaims` no lo suelta: ni SubagentStop ni una sesión desatendida muerta); lo suelta su cierre o, si el supervisor muere, quien lo lee sin latido (`settleStaleBlockRuns`, en `status`, en el lanzamiento y en los efectos de `next`). `blockAuditState` nombra el run vivo y `next` pide esperarlo; otra aceptación del mismo bloque devuelve ese run. Los runs de un bloque juzgan de uno en uno (`blockRunAhead`), para que quede claro cuál es la última entrega, y cada uno, al cerrarse, lanza la aceptación de lo que llegó mientras tanto. Quién juzga cada unit lo dice su `closer` (`"auditor" | "acceptance"`), con la regla de `auditedByAgent`:
   - **De riesgo `high`, `critical` o `l5`, un auditor.** Uno que no entregó ninguna parte toma las que se pueden juzgar ya con un `claim_id` (`claim --block`, que respeta las units de su delegación) y las juzga con `code:block:audit`, con checks etiquetados con su unit. Se validan todos antes de ejecutar nada. Un auditor no puede reclamar ni recibir una unit de código sola (`CLAIM-AUDIT-BY-BLOCK`). Al llegar la entrega corre primero su aceptación (JU2, 1.8.4; `checkBlock`): un rojo de la tarea la devuelve sin gastar un auditor, y si no, él recibe el resultado en su brief (`acceptance_run`) y su juicio no la repite si lo probado es lo mismo. Lo lanza Nilo (VF5, 1.7.0; `launchAuditor`, `src/execution/auditor-launch.mjs`): un subagente sólo lo arranca su sesión, y con ella ocupada o cerrada la entrega esperaba horas. Es la misma delegación (`createDelegation` con `detached`), firmada por la sesión que delegó la unit, con el auditor como run de rol de la CLI que el propietario eligió para auditar (`detachedExecutor`; si es la principal, la de su mismo proveedor). Respeta la admisión, la pausa y el presupuesto, éste también con la sesión atendida. Si no puede, `next` propone delegarlo con el motivo; si su run termina sin veredicto (`auditorRuns`, `src/work/auditor-runs.mjs`), lo vuelve a encargar, sin reintentos automáticos.
   - **Las demás, su aceptación (20.0.0).** La lanza cada entrega (1.6.1; una a una desde 1.7.0, `launchDeliveredBlock` en `src/execution/block-run.mjs`), firmada por la sesión que delegó la unit; si vino de la otra CLI, su supervisor al terminar. A mano es `code:block:accept --block REF --session-id ID`: las toma como orchestrator y Nilo corre la aceptación por el mismo camino que la auditoría (`closeUnits`, `src/execution/block-audit.mjs`). Cada check lo juzga la salida real de `acceptance.test_command`, no un agente. El PASS commitea y cierra igual que el de una auditoría, y un FAIL devuelve sólo la culpable a su developer. Si lo único entregado es de riesgo alto responde `BLOCK-NEEDS-AUDITOR` con el `delegation:add` del auditor.

   Hasta 19.x todo bloque lanzaba un auditor, aunque su aceptación fuera un comando que Nilo ya sabía correr. Medido en un proyecto real, el auditor era cerca del 23 % de todo el consumo: cada subagente arranca sin la conversación y relee el código. El juicio de un agente aparte queda para lo que tiene riesgo alto. `requiredRolesFor` ya no exige un auditor sólo porque la unit es `kind: code`.

   **Dependencias dentro del bloque (12.3.0).** Dentro del bloque, una dependencia de código se cumple para su hermana de código con la entrega, para que empiece sin esperar el veredicto: su run espera auditoría (`satisfied: "delivered"` en `dependencyResolver`, que leen `claim`, el lote, `next`, `work:update` y `work:show`). La dependiente se juzga con ella o cuando se cierra. Si además escriben los mismos ficheros, espera a que se cierre (`retainingReservation`): dos entregas mezcladas no se pueden juzgar ni commitear por separado. Entre bloques, o con una unit general de por medio (cierra sin la auditoría del bloque), la dependencia se cumple con `DONE`.
3. **FAIL.** Vuelve a su developer sólo la culpable, con hallazgos que la nombran. Las que dependen de ella o comparten sus ficheros esperan sin gastar ronda a juzgarse con su corrección; las demás se prueban otra vez sin ella y se cierran. Una dependencia que vuelve a desarrollo deja de cumplir para la hermana que aún no entregó nada; la que ya entregó construyó sobre ella y sigue, y se juzgan juntas. Cada unit tiene 3 FAIL de auditoría (`max_rounds`). Agotados, entra el debugger mientras le queden sesiones; si no, el run termina `FAILED` con un dossier de todas las auditorías y diagnósticos, y `next` lo da a la sesión del orchestrator: enmendar el contrato (`work:update`) o mantenerlo con `decision:record --id UNIT --session-id ID --decision TEXT` y volver a delegarla, que reabre el ciclo.
4. **PASS.** De cada unit que pasa, Nilo hace un commit (uno en cada repo que tocó, con su identidad), en orden de dependencias (en el del árbol a igualdad), con lo que cubre su reserva (`git commit --only`) y su objetivo en el mensaje; cada PASS anota su `unit_commit` y la unit pasa a `DONE`. Si un hook de git rechaza el commit de una unit, esa vuelve a su developer como un FAIL con la salida del hook. Las que dependen de ella en el bloque no se commitean sin ella: quedan retenidas sin gastar ronda y se juzgan con su corrección. Las demás se cierran. Lo que impide commitear cualquier unit sin ser culpa de ninguna —git sin identidad en un repo donde se va a commitear— se comprueba antes: no se registra nada (`BLOCK-COMMIT-FAILED`) y se repite la auditoría. Una unit L5 `mitigation-retest` espera su retest (`AWAITING_SECURITY_RETEST`) antes de cerrarse.
5. **Comprobación conjunta en rojo.** Si con la última entrega falla la aceptación de una unit ya cerrada o la suite del proyecto, la última no se cierra, ninguna unit recibe un FAIL ni gasta ronda, y nada del bloque queda pendiente de desplegar: el juicio queda `BLOCKED` con la salida, quien lo tenía (el auditor o la sesión) suelta el bloque y `next` delega el debugger sobre el bloque. `code:block:diagnose` registra el diagnóstico y la culpable (una unit o `preexisting`), y el siguiente juicio lo aplica; el veredicto sigue siendo de quien cierra el bloque. Un `preexisting` abre su seguimiento y vale para el proyecto mientras siga abierto (20.1.0): si otro bloque falla en las mismas validaciones, `next` le da a la sesión `code:block:diagnose --block B --cite C --session-id ID` con las dos salidas delante; citar no lanza otro debugger ni abre otro seguimiento, y si la falla es otra se delega el debugger como siempre.

Un diagnóstico de dependencias corre antes de cada comando de una unit (aceptación, `code:run:try`, validaciones): compara el lockfile más cercano con lo que el gestor registró como instalado. Si difieren y el comando falla, no se le imputa al candidato. En el bloque, la auditoría se detiene sin veredictos, rondas ni debugger hasta que la deriva desaparece, y el resultado nombra el comando de instalación del proyecto. Nilo nunca instala: reinstalar con developers en paralelo en el mismo árbol les rompe la ejecución.

**El debugger a demanda.** Developer, auditor u orchestrator lo piden sobre una unit en desarrollo, en auditoría o escalada, en cualquier fase, riesgo o bloque: `code:run:debug:open --id UNIT [--claim-id UUID] [--reason TEXT]`. Quien lo pide suelta su claim (el auditor, el del bloque entero), y la unit queda `BLOCKED` para que el debugger la reclame. `code:run:debug` exige un claim y una delegación `debugger` del mismo agente; no reutiliza ni acepta un claim de `developer` o `auditor`. La sesión no gasta ronda y vuelve a quien la pidió: al developer en la misma ronda, con el diagnóstico en su brief, o al auditor. Cada run tiene 2 sesiones (`MAX_DEBUG_SESSIONS`); abrir una tercera termina el run `FAILED` y lo lleva a la sesión del orchestrator.

**Clase de un fallo.** Cada FAIL o BLOCKED guarda una clase única con su origen y la evidencia que la sostiene. El arnés deriva `INFRASTRUCTURE` (un mount que falta, una deriva de dependencias, un runner que no puede ejecutar) y el auditor declara las semánticas: `SPEC_MISMATCH`, `AMBIGUOUS_REQUIREMENT`, `ARCHITECTURAL_CONFLICT` o `CROSS_MODULE_REGRESSION`. Las tres últimas escalan a la sesión del orchestrator sin gastar ronda. Que un fallo se repita no cambia su clase: lo que acota los intentos es el presupuesto.

La evidencia se exige en los dos sentidos. Un check en `FAIL` necesita cinco campos sustantivos, y uno en `PASS` necesita `observed` y `evidence`: pedir rigor sólo para reprobar es por donde entra un aprobado que nadie midió. Los `direct_tests` que trae la entrega los escribe el implementador y el arnés no los ejecuta —quedan marcados `verified_by_harness: false`—; cuando declaran el mismo comando que la unit acepta, la auditoría los contrasta con esa ejecución real.

**Un fallo que se repite.** Lo que reprobó un bloque se guarda 90 días en `.Nilo/runtime/failures/` (`src/execution/failed-candidates.mjs`). Cuando cinco units reprueban sólo por defectos que vio un auditor, la sesión los mira juntos y `failures:check` (`src/quality/failure-checks.mjs`) convierte el que se repite en una validación, si demuestra que falla sobre lo reprobado y pasa sobre lo aprobado en al menos dos units. Esa validación (`proven_by`) corre en todo bloque que toque su `scope`, sea cual sea su riesgo.

**Hallazgos.** Un `DIRECT-CANDIDATE` abierto reprueba su unit hasta que el auditor del bloque lo verifica corregido con un check que lo nombra (`{"unit", "finding", "status", "observed", "evidence"}`); el PASS del bloque lo resuelve sobre el commit de la unit. Una unit general que el auditor juzga sola lo resuelve con `finding:resolve`: claim independiente vivo, candidato nuevo y evidencia nueva. Un `RELATED-FOLLOW-UP` conserva su hallazgo abierto en la unit fuente y enlaza una unit destino responsable; sin `--target-id` abre un seguimiento del bloque que `next` da a la sesión del orchestrator. Una categoría que pide el riesgo sin validación registrada tampoco detiene nada: abre un seguimiento del bloque, y la sesión registra la validación (`quality:validation:add`) o crea la unit que la asume. Nilo no inventa comandos de prueba.

## Claims y autoridad temporal

Un `claim` pertenece a una unit existente y da autoridad temporal a un rol y
propietario concretos. `release` sólo suelta un claim que sigue vigente y
pertenece al solicitante. Planificar no toma claim: la autoridad es la sesión
del orchestrator. `claim:planning`, que reservaba un contexto de planificación
para el planner, se retiró en 20.0.0 y responde con su reemplazo. El
orchestrator sí toma claims para lo que trabaja él: una unit que tiene asignada
(de `planeacion`, `diseno`, `exploracion` o `entrega`), que reclama como
`orchestrator` y cierra con `COMPLETED` en su sesión, y el bloque que cierra con
`code:block:accept`. Es asignable, pero no se delega.

Un claim vive lo que vive el subagente que lo tomó. Al tomarlo, el hook
PostToolUse de `nilo claim` anota que la sesión lleva esa initiative y lo liga al `agent_id` del subagente (`claim:hook`; en
Claude y, desde 1.3.0, en Codex, cuyo gate de escritura exige el vínculo: la
salida de su shell se lee como texto o como objeto con `output`), y
SubagentStop suelta los claims ligados a quien termina: su unit vuelve a su estado
anterior y la reserva sigue viva si la unit entregó, o se apaga si no, con sus
extensiones. Pasado el TTL de 4 h el claim sigue vivo mientras viva su titular
(un subagente que no está stale, un run de rol que corre o el run de bloque que lo
tomó; CL1, 1.5.0). La regla tiene un solo dueño, `src/work/claim-liveness.mjs`,
por debajo de `claims`: la consultan el gate, la historia, las preguntas, los
hallazgos, la validación y `next`. El TTL es sólo la red para quien muere sin que
el hook lo vea, y el fin de cualquier ejecutor suelta lo suyo, también lo vencido.
Un claim no se renueva.

La liberación valida primero la unit cuando el claim la representa y sólo
después archiva el claim en recovery. Un error de validación no puede revocar
autoridad ni crear un recibo de liberación. Quien reciba un error de `release` puede tratar
el claim como todavía activo, salvo que haya expirado por separado y haya sido
recuperado por el runtime.

## Human-Gate: lo que sólo decide el propietario

Lo único que Nilo pregunta al propietario es el Human-Gate de cada initiative
(`.Nilo/work/queue/<INITIATIVE>/human-gate.json`), y el Human-Gate es de la
planificación. Lo que se autoriza una vez para todo el proyecto, como el despliegue
tras el PASS (15.0.0), va al gate del proyecto (`@proyecto`,
`.Nilo/work/human-gate.json`), que no retiene units, sobrevive al archivo de una
initiative y se pregunta en el mismo lote. Cada pregunta tiene la forma que acepta la herramienta de opción
múltiple del agente: un `header` de hasta 12 caracteres, la pregunta, de 2 a 4
opciones con su consecuencia, la recomendada y si admite varias. `human-gate:list`
da los lotes en la forma del proveedor (12.0.0): AskUserQuestion en Claude Code,
de hasta 4, y request_user_input en Codex, de hasta 3 con `id` e `isOther` (sin
selección múltiple: la pregunta lo dice). El proveedor sale de `--provider` o de
`NILO_PROVIDER`, que fija la integración; `human-gate:answer` reconoce las dos
respuestas, por texto o por `id`. Lo que el propietario lee va en palabras de
todos los días: `#core/plain-language` es el único dueño de «¿este texto es
técnico?» por clases de fragmento (comando, flag, ruta, fichero, id de unit,
pregunta o petición, código de error, identificador con guion bajo, comillas de
código), y `human-gate:add` rechaza la pregunta técnica
(`HUMAN-GATE-PLAIN-LANGUAGE`); las ya escritas se siguen leyendo. Además dice qué
units afecta y hasta qué paso hace falta (`needed_before: work|certify|close`:
el trabajo, la auditoría o el cierre). Sólo la sesión del orchestrator las
escribe (`human-gate:add --session-id`), al planificar o al decidir una
escalación. Quien no es la sesión recibe `HUMAN-GATE-SESSION-ONLY` con su vía de
escalación. Hasta 19.x las escribía el planner.

Quien trabaja una unit no pregunta al propietario: escala a la sesión por la vía
de su resultado. El developer, con `BLOCKED` y su motivo o, dentro de un ciclo de
código, con `code:run:escalate`; el auditor, con la clase del FAIL; el debugger,
cerrando la sesión sin arreglo con su diagnóstico. `next` da el paso a la sesión,
que decide con motivo (`decision:record --id UNIT --session-id ID --decision
TEXT`) o pregunta, y sólo la unit afectada espera. Una unit `BLOCKED`
que ningún run gobierna, con la decisión registrada después del bloqueo, la
retoma quien la reclamaría en `READY` (su rol asignado o, sin él, un ejecutor):
`next` propone ese claim y la tabla de estados lo admite por la misma condición.
Una unit de código bloqueada por su run sigue la vía del run.

El gate no bloquea el flujo. Una pregunta sin responder retiene sólo las units que
afecta, y sus dependientes, desde el paso que declara; `next` elige otro trabajo.
Si todo lo elegible espera, el paso es preguntar: `nilo human-gate:list` da los
lotes de 4 preguntas tal como los acepta la herramienta, con la recomendada
primero, y `human-gate:answer` registra lo que devuelve. Una respuesta no se
reescribe: es la prueba de por qué el trabajo siguió como siguió. Una
autorización (`kind: authorization`) es lo que exigen una operación con efecto
externo o una prueba de seguridad activa.

## Delegación y modelos de agentes

El modelo y el esfuerzo de cada rol salen de `MODEL_PROFILE_TABLE` (`src/agents/roles.mjs`):
el perfil del proyecto, sus ajustes por rol y su bajada por riesgo. `profile:show` y `roles:doctor`
publican esa resolución; `.Nilo/ROLES.md` se genera desde ella al instalar, al `profile:set` y en `upgrade`.
La sesión principal es el orchestrator. Los perfiles nativos generados y la sesión de Claude siguen el perfil;
en Codex interactivo se recomienda el modelo porque sus subagentes heredan el de la sesión.
Los perfiles y sus restricciones están documentados en [Delegación de agentes](agent-delegation.md#perfiles-de-modelos-2250).

El perfil de un rol no es evidencia de que el proveedor haya lanzado el modelo
correcto. SubagentStop guarda el modelo observado en el transcript y el esperado por la delegación;
si sus familias difieren, `next` y `roles:doctor` muestran el aviso `model_warnings` sin bloquear.
Cada `delegation:add` devuelve `launch`, la llamada exacta: en Claude,
`Agent` con el tipo nativo `nilo-<rol>`, cuyo frontmatter (que `init` y
`upgrade` instalan) fija modelo y esfuerzo; en Codex, la superficie de
colaboración recibe `task_name`, `message` y `fork_turns: "none"` —el
subagente nace sin la conversación de la sesión, porque su encargo es
autosuficiente (RD6, 1.6.0)— y hereda el modelo de la sesión.
Desde 22.4.1 lo que registra la delegación se contrasta con el `nilo-<rol>.md`
instalado, no con la matriz (`launchSettings`): sobre un perfil generado, el
lanzamiento pasa `model` y `effort` cuando difieren de su frontmatter; un perfil
del propietario manda y se registra como lo que corre (`owner-profile`); y si el
host contrastado (`HOST_LAUNCH`) no admitiera el esfuerzo, la delegación lo dice
(`effort_applied: false`). Esa misma resolución decide si el subagente cuenta
para el tope de pesados, una sola decisión (`admission`) que `delegation:add`
toma bajo el candado y `next` en lectura. La
sesión del orchestrator la abre el hook de SessionStart, y un PreToolUse sobre
Bash completa las credenciales de los comandos de Nilo desde el claim del
`agent_id`. La operación, los límites y la recuperación se documentan en
[Delegación de agentes y perfiles de proveedor](agent-delegation.md).

La sesión del orchestrator investiga y planifica (20.0.0): lee el código que una
unit toca, compara las alternativas técnicas, enlaza los contratos externos y
registra las validaciones del proyecto antes de fijar el alcance. Decide además
lo que llega escalado: escalaciones, runs sin arreglo, units `BLOCKED`,
seguimientos de un bloque, reestructurar un árbol y units que escriben fuera de
la instalación. El procedimiento está en la guía `planning`, que `next` adjunta a
esos pasos; el prompt del orchestrator sólo la nombra.

Hasta 19.x eso lo hacía el planner, un subagente delegado. Medido en un proyecto
real, el planner era cerca del 35 % de todo el consumo de tokens: cada subagente
arranca sin la conversación y relee el código que la sesión ya tenía, así que el
costo crece con cada lanzamiento, y la matriz de 14.0.0 pagaba cada uno en Opus
high o max. El rol se retiró y toda entrada que recibe un rol (`delegation:add`,
`claim`, `history:record`, `decision:record`, `brief`) rechaza `planner` con
`ROLE-RETIRED`, que nombra al orchestrator; lo mismo `architect` (retirado en
9.0.0), `skill-curator` y `plan-maintainer`, que se habían fundido en él.

La exploración la hace el `explorer` (20.0.0), un rol de sólo lectura y
delegable en Sonnet medium: `nilo explore` abre una unit suya por grupo de
dimensiones (`infraestructura`, `datos-seguridad` y `codigo`, en
`EXPLORATION_GROUPS`) en vez de una unit del planner por dimensión. La
clasificación (`explore:classify`) y `explore:apply` los hace la sesión con su
`--session-id`.

El modelo es sólo del rol. Una unit declara qué entrega (`deliverable:
code|report`), y una unit `kind: code` no admite `deliverable: report`: una unit
de código se juzga ejecutando su comando de aceptación y un informe no se juzga
ejecutando nada. El perfil de ejecución (`execution` o `control`) sigue
existiendo, pero sólo dice cuánto control necesita la unit; ya no elige modelo.

Los gates no trasladan el lenguaje interno del Harness a quien toma la
decisión. La guía `human-gate` explica a la sesión cómo escribir una pregunta del
Human-Gate en palabras de todos los días, y el prompt de cada otro rol, cómo escalarla.
Todo lo que se pide al propietario —una decisión, autorizar un commit, un push o
un deploy, un dato— se pregunta con la herramienta de opción múltiple del
proveedor, y numerado sólo si no está. Los doctores detectan si ese bloque
desaparece de un prompt instalado.

## El siguiente paso, el reanclaje y el gate de escritura

`next` es la única respuesta a "qué toca ahora", calculada del estado persistido
y entregada literal. Desde 9.0.0 (schema 2.0.0) describe todo lo que está en
curso, no una unit:

- `in_flight`: cada unit abierta que alguien tiene o que pasó de `READY`, con su
  estado, su agente y su bloque;
- `blocks`: el avance de cada bloque (entregadas, trabajando, listas) y quién lo
  cierra (un auditor o la aceptación con la sesión);
- `launch`: el lote lanzable, cada unit con su comando de delegación, y lo que
  espera con su motivo;
- `waits` (F0, 1.8.0): cada unit abierta que no puede empezar, con su causa. Va en
  la respuesta entera y en `nilo next --detail waits`; la compacta de cada turno
  no la repite;
- `cause`: en el paso que espera, en cada bloqueo, en lo que espera del lote y en
  `waits`, `{ code, unit, since, evidence }`. El código sale de un vocabulario
  cerrado (`WAIT_CAUSES`, `#work/wait-cause`; `#work/owner-words` dice cada una y el paso para el propietario, `next.for_owner`, y junta las esperas para «Ahora», `ownerWaits`, F1) y se pone donde se toma la decisión;
  `why` sigue siendo la frase para el agente, y nadie tiene que sacarla de ella.
  `values` lleva en campos lo que Nilo ya escribió en el comando;
- `parallel` (VF6, 1.7.0): sin nada más que lanzar en la initiative de la sesión,
  las units listas de las otras que puede trabajar (sin pausar, sin otra sesión y
  dentro de lo que se le fijó) que no comparten escritura ni aceptación con lo
  que está en marcha, hasta llenar la admisión (`parallelPayload`, con las
  comprobaciones de `launchBatch`). Es una oferta: no es el paso ni alarga el
  turno;
- `unowned`: rutas sin commitear fuera de toda reserva viva, de la última medida
  (`measured_at`): la toma el cierre del turno y `nilo next --detail unowned`, no
  cada decisión;
- el paso del orchestrator. Quien ejecuta un paso es parte del paso (`actor`):
  `next` recorre las units elegibles y devuelve el primer paso sin actor; una
  unit del lote lo convierte en lanzar el lote entero, y sólo cuando todo está
  con subagentes el paso nombra al que se espera.

`next` decide sin escribir (22.4.1): la decisión deriva el corte de un run sin
latido, trata «seguir sin el insumo» como estado y lista los avisos de una sola
vez sin marcarlos. Sus efectos los aplica `applyNextEffects` sólo en `nilo next`
—el que corre el hook de contexto—, después de entregar la respuesta y de forma
idempotente; lo desatendido sólo se da por nombrado a una sesión que no es
desatendida. La vista, `wake`, el relevo y el parte leen sólo la decisión. Hasta
22.4.0 cualquier lector escribía, y la vista o un fin de turno podían quedarse
con el aviso que debía llegar al propietario. Un paso que delega lleva su
intención (`delegation: { role, unit | block, risk, session_id, provider }`) y
uno que reclama, su `claim`: quien los lee no vuelve a sacar nada del texto del
comando.

Su tamaño y su tiempo son parte del contrato, porque se reinyecta en cada turno:
`NEXT_TIME_BUDGET_MS` es su presupuesto. El coste de una decisión crece con el
proyecto por varios ejes, y la prueba los mide todos (1.0.24): 200 units en
curso, una raíz sin git con 50 repos anidados y los dos juntos, con `next` y con
el hook Stop, por debajo de la mitad del presupuesto, el margen de una máquina
cargada. Desde 1.0.25 mide también la historia: con 400 registros asentados en
cada almacén que sólo crece, `next` hace las mismas lecturas de fichero que sin
ellos, y el hook de SessionStart entrega el estado de un proyecto con 1.000 por
debajo de la mitad del presupuesto de reloj. Que quepa depende de tres reglas:

- **Una decisión paga lo vivo, no la historia.** Las delegaciones, los runs
  externos y las sesiones desatendidas sólo crecen; una decisión sólo necesita
  las abiertas, los runs vivos o sin entregar (y los de una unit viva) y las
  sesiones por nombrar. Cuando un registro queda asentado —cerrado, terminado y
  entregado de algo que ya no está vivo, terminado y nombrado—, el archivado
  (`archiveSettledRecords`, al final de cada `archiveDoneWork`, que corre al
  cerrar una unit y en `upgrade`) deja a su lado una marca vacía
  `<id>.archived` (`#core/archive-marks`). El registro no se mueve, y quien lo
  lee por su id o por la ruta que guarda no nota nada. Los listados de una
  decisión (`includeArchived: false`) saltan lo marcado con el `readdir` del
  directorio; los completos (`delegation:list`, la vista, las métricas) lo dan
  todo. La sesión que pregunta se lee por su id (`readAgentSession`), no entre
  todas. El diario del almacén de trabajo se comprueba para las initiatives
  vivas (`liveInitiativeIds`: las de `queue/` y las del manifiesto, para que
  una borrada a mano siga contando): lo archivado entero no entra en ninguna
  decisión, la puerta de escritura lo niega a Edit y Write, y lo comprueban
  enteros la validación del plan y cada escritor de su initiative. Al abrir
  sesión, el hook pregunta a `update-record` si toca consultar versiones antes
  de lanzar un CLI que no haría nada.

- **Lo que una operación consulta muchas veces tiene un dueño que lo calcula una
  vez.** Los repos de la instalación los calcula `installationRepositories`
  (`#core/scm`), el único recorrido del árbol que los busca, y quien ya tiene la
  topología la pasa (`scmFor(root, { repositories })`). Lo que se lee del
  almacén lo guarda el ámbito de lectura de la operación (`#core/read-scope`):
  una decisión de `next` y el hook de autonomía corren en uno, y dentro cada
  árbol, cada unit, cada run, cada registro de run externo, la topología y la
  raíz del proyecto se leen una vez. Sólo entra lo que la operación no escribe
  (los claims y las reservas no, porque la decisión mueve claims caducados y
  apaga extensiones), se guarda texto y no objetos, y una escritura atómica
  olvida su ruta. El ámbito es de la operación, nunca del proceso: la vista y
  `wake` viven mucho.
- **Lo que se pregunta a cada repo va a la vez, con tope.** El estado de un repo
  es un solo `git status --porcelain=v2 --branch -z -uall`, que trae lo sucio y
  la cabeza; en un ámbito se guarda por repo y `headOf` toma de ahí la cabeza
  (sin él, un `rev-parse`). El proveedor de varios repos los lanza en paralelo con
  `os.availableParallelism()` como límite (`mapLimited`), con el ejecutor
  asíncrono de `#core/git` (`gitAsync`). Un repo que encontró la topología es
  la raíz de su repo y no se vuelve a verificar con git.

El estado del proyecto no vive en el contexto del agente —que se degrada
al crecer la sesión y se pierde al compactar—, así que reanclarlo cuesta un
comando y no depende de lo que el agente recuerde.

La integración de agente con Claude automatiza ese reanclaje y está activa por
defecto: `init` la instala, `upgrade` la activa en proyectos que no la tienen o
la tienen de otra versión, y `next` publica `AGENT-INTEGRATION-STALE` mientras
falte. `nilo agents:integration --apply` la reescribe (`agents:hooks:sync` es su
alias) y `--remove` la quita. Todo lo que escribe lleva rutas de esta máquina,
así que va a `.claude/settings.local.json`, que se añade al `.gitignore`. Una
statusline previa se guarda y `--remove` la restaura. Qué clave con valor es de
Nilo (modelo, esfuerzo, memoria, env y las de `.codex/config.toml`) lo dice el
registro de lo que escribió (`integration.json`, 22.4.1): lo de Nilo se
sustituye o se quita, y lo del propietario se guarda y `--remove` lo devuelve.
Hasta 22.4.0 se decidía por igualdad con lo que Nilo escribiría hoy, y un valor
suyo de otra matriz o de otra raíz pasaba por del propietario. Hace esto:

- Reinyecta la salida de `next` al abrir sesión —lo que incluye después de un
  `/clear`—, antes de compactar y cuando vuelve un subagente (PostToolUse de la
  herramienta Agent, el evento que llega a la sesión que lo lanzó). En los turnos
  intermedios sólo reinyecta lo que cambió y toca a la sesión: guarda por
  `session_id` una huella por sección de su vista —la unit activa, el paso, lo
  de su initiative o su frente, lo que no es de ninguna y lo que decide el
  propietario, sin lo ambiental como `elsewhere`—, que da
  `sessionView` de `#work/next-relevance` (NX1, 1.5.0; RD4, 1.6.0). Un turno
  con cambios lleva sólo las secciones que cambiaron, enteras, con los nombres de
  las que siguen igual (`igual`) y de las que ya no están (`quitado`); sin
  cambios suyos no lleva nada, y sin caché por sección, el estado entero. La
  compacta trae lo de la initiative de la unit activa y lo que no es de ninguna;
  de las demás, bloqueos, units en curso, bloques y dependencias van contados en
  `elsewhere`, con `nilo next --detail SECCION` para la lista: su tamaño lo marca
  la initiative de la sesión, no el proyecto. `nilo next` guarda por sesión su
  decisión con las entradas que leyó (cada fichero y listado con su firma) y el
  vencimiento más próximo del reloj; si ninguna cambió y no venció nada,
  responde la guardada con `reused` y la sección `session` medida de nuevo
  (RD3, 1.6.0). Si `next` falla, pasa
  su presupuesto o no devuelve JSON, el hook inyecta la causa y lo dice, en vez de
  callar.
- Juzga cada escritura en el momento del edit (`nilo write:gate`) y nunca
  pregunta. El agente que trabaja una unit escribe en su reserva y, fuera de toda
  reserva viva, la extiende: la ruta se suma a su reserva por el `agent_id` del
  hook, y la entrega dice por qué. La reserva de otra unit se deniega nombrando la
  unit y su agente, y `forbidden_paths` sigue prohibido. Sin unit propia (el
  orchestrator) se escribe sólo fuera de las reservas vivas. También deniega el
  perfil del propietario (`OWNER.md` y su confirmación en `.Nilo/runtime`) y las
  vistas derivadas del plan. `next --write-path` da el mismo veredicto sin
  registrar nada.
- Autoriza los comandos de Nilo con una sola regla por herramienta de shell,
  `Bash(nilo:*)` y `PowerShell(nilo *)`, y quita en cada sync las reglas por
  comando de versiones anteriores. En Windows sin Git Bash, Claude Code ejecuta
  los comandos con su herramienta `PowerShell` y corre los hooks en PowerShell
  (1.3.0): por eso cada guarda de shell (credenciales, Git, claim) escucha
  `Bash|PowerShell`, las reglas de denegación existen en las dos formas
  (`#agents/shell-tools`), y cada hook de Claude Code se escribe en exec form
  (`command` es el Node y `args` el handler), que no pasa por ninguna shell. La
  statusline no admite exec form: en Windows su línea vale en Git Bash y en
  PowerShell. Un permiso no dice si
  el código está bien: lo dicen las pruebas y la auditoría. Cada comando vuelve a
  comprobar claim, delegación y alcance, y falla cerrado si algo falta.
- Instala la statusline de Nilo (repintada cada 5 s, `refreshInterval`), registra
  la autonomía (Stop y UserPromptSubmit, `autonomy:hook`) y el registro de
  subagentes vivos con sus métricas y la suelta de sus claims (SubagentStart,
  SubagentStop y SessionStart), entrega el índice de `.Nilo/memory/` al inicio
  y fija el env de los agentes. Apunta la memoria automática de Claude Code a
  `.Nilo/memory/` (`autoMemoryDirectory`, desde 1.8.2); la ruta que el
  propietario tuviera se guarda y `--remove` la devuelve. Quita el servidor `nilo`
  que versiones anteriores registraron en `.mcp.json` y conserva los demás.

Las reglas y los hooks que el propietario ya tenía se conservan, y un segundo
sync no acumula copias de sí mismo. Los hooks se describen una sola vez, con los
proveedores que los instalan (`hooksFor`).

Para Codex (12.0.0) escribe, desde ese mismo modelo, `.codex/hooks.json` con la
apertura de sesión y la autonomía (`autonomy:hook`), que va al
`.gitignore` porque lleva rutas de esta máquina, y dos claves en
`.codex/config.toml` dentro de sus tablas, sin tocar lo ajeno:
`[features] default_mode_request_user_input = true` (la herramienta de preguntas
también fuera del modo plan) y `[shell_environment_policy.set] NILO_PROVIDER =
"codex"`. Claude Code recibe `NILO_PROVIDER=claude` en su env. Codex sólo carga
esos hooks en un proyecto de confianza y tras aprobarlos una vez en `/hooks`:
esa confianza es del propietario y la salida lo dice.

## Contexto real y autonomía

Ningún hook recibe la ventana de contexto; la statusline sí. La de Nilo guarda
por sesión la ventana y el uso del último turno que le da Claude Code en
`.Nilo/runtime/context/session-<id>.json`. La traducción de esa entrada y el
render son de `src/agents/statusline.mjs` (el fin de turno le deja el paso de ahora o le calla el de una unit cerrada, `settleStatusline`); la plantilla instalada sólo lee stdin
y lo importa del CLI. Pinta dos líneas: quién tiene el trabajo (los roles de los
subagentes vivos, o el `actor_role` de `next`), la initiative y la ruta
`P/B/U` de la unit, y el paso; y la barra de contexto sobre la ventana entera
(su color avisa de que se acerca la compactación), los tokens consumidos por la
sesión y sus subagentes (sumados del transcript con el mismo sumador que las
métricas, de forma incremental), la caché y los límites de 5 h y 7 d. Lo que no
llega se omite. `next --session-id --transcript` mide con ese registro; si la
statusline no escribió o se quedó atrás, con el `usage` del último turno
principal del transcript y la ventana conocida o `NILO_CONTEXT_LIMIT`. En Codex,
el `token_count` de su rollout trae el uso del último turno y la ventana del
modelo, y `turn_context` el modelo; un `compacted` posterior anula la medida como
`compact_boundary` en Claude. Sin datos, la sesión queda sin medir, nunca con un
número inventado. El veredicto `session` dice de dónde sale la medida y sobre qué
ventana, y nada más. Los subagentes tienen su propia ventana y no cuentan.

Desde 15.0.0 el contexto no corta nada. Hasta 14.x, al 30 % de la ventana real un
hook negaba las herramientas de la sesión principal, el mensaje del propietario se
retenía y el trabajo pasaba a un relevo en segundo plano (`claude --bg`, `codex
exec`) que recibía `HANDOFF.md`. Era un corte por un estado que ya vive fuera del
chat: la compactación es la del proveedor y el hook de contexto reinyecta `next`
al reabrir tras compactar (SessionStart), en Claude Code y en Codex, así que la
sesión sigue en el mismo sitio. En Claude Code, `PreCompact` pide además que el
resumen guarde lo que Nilo no tiene: lo que el propietario decidió sin registrar
y lo que ya se probó sin éxito. `HANDOFF.md` se escribe sólo al pedirlo
(`nilo generate --handoff`) y `nilo context` lo calcula en el momento.

Al terminar cada turno, el hook Stop (`autonomy:hook`) pide `next`. Sin trabajo en
segundo plano, con la autonomía activa (`agent_runtime.autonomy`, `nilo
agents:autonomy`) y un paso ejecutable (no es preguntar el Human-Gate), la sesión
sigue con ese paso mientras el trabajo avance, y sólo dentro de lo que ya llevaba
(SS1, 1.8.0): las initiatives que reclamó, delegó o planificó (`carryInitiative`,
`#agents/session-carry`, que toma su lease si está libre) o el frente que se le
fijó. Lo que quede fuera se nombra una vez, sin empezarlo; dos bloqueos seguidos sin progreso
la dejan parar; si el paso es de un subagente, lo nombra para relanzarlo en vez de
pedir al orchestrator su comando. UserPromptSubmit registra la presencia del
propietario con una foto del estado, le trae lo que la memoria sabe de su
mensaje (ver «Recuerdo» en la memoria del proyecto), y nunca bloquea su mensaje.

A la vuelta, `nilo report` resume desde su último mensaje las units que
cambiaron, los commits, las decisiones abiertas y el paso actual, sacado del
estado de Nilo y de git.

Desde 21.6.0 una sesión también se abre sin nadie delante. El registro de la
máquina (`src/autonomy/machine.mjs`, `NILO_HOME/machine.json`) dice su tipo, sus
proyectos y la cuenta de cada uno, y el timer del sistema (`src/autonomy/timer.mjs`)
corre `nilo wake`. `wake` (`src/autonomy/wake.mjs`) no llama a ningún modelo: bajo
un candado de máquina pregunta el apagado de administrador y la lista autorizada
(`src/autonomy/activation.mjs`), en una PC la
inactividad y la corriente (`src/autonomy/probe.mjs`) y, por proyecto, la pausa de
la cuenta en todos los proyectos que la usan y lo ejecutable de `next`, que deja
fuera las initiatives con el lease de otra sesión viva (`src/agents/relay-state.mjs`,
uno por initiative desde 1.3.0: el chat del propietario ya no detiene la autonomía); ordena por
la prioridad de las initiatives (`src/work/priority.mjs`) y abre una sesión por
cuenta. La sesión desatendida (`src/autonomy/unattended.mjs`) es el host sin
interfaz con la cuenta del proyecto, en `nilo/auto/<initiative>` y con reglas de
denegación, lanzada por un supervisor desacoplado (`detachNilo`) que late con el
mismo `superviseProcess` que un run externo, la termina al apagar la autonomía o
cuando el propietario la toma (`autonomy:takeover`, que le pasa sus leases) y la cierra con la taxonomía de K1; un cupo agotado o una
sesión caída pausan la cuenta. Sus hooks la reconocen por `NILO_UNATTENDED`: su
prompt no es presencia, su Stop no empuja con la autonomía apagada ni sin el lease de la initiative del paso. Lo
que publica (`deploy`, el push) consulta `src/autonomy/unattended-store.mjs`. El
parte (`src/autonomy/report.mjs`) y los issues urgentes (`src/autonomy/incidents.mjs`)
cierran el ciclo.

Desde 22.4.1 la vida de lo desacoplado la decide un solo dueño, `detachNilo`
(`detachPlan`, sobre el gestor de usuario observado): sacar al supervisor del árbol
y del grupo de procesos basta en Windows, macOS y un Linux sin systemd, pero
systemd mata por cgroup a todo lo que arrancó un servicio o una sesión. Con gestor
de usuario, el supervisor de la sesión desatendida y el de cada run externo viven
en su unidad transitoria (`systemd-run --user`), que no depende de `nilo-wake` ni
de la sesión SSH. El timer lleva el `PATH` con que se instaló y, en Linux, el
linger lo activa `install`. La instalación se prueba por el propio timer
(`src/autonomy/install-probe.mjs`): su unidad hermana corre `wake --probe`, que
resuelve las CLIs con la misma resolución de PATH que la ejecución
(`src/core/system.mjs`) y desacopla un hijo que debe latir cuando `wake` ya
terminó. Los leases se sueltan en SessionEnd por su titular, y el final de cada
sesión se lee siempre de su registro en el proyecto (`sessionEnding`): el
despertar no guarda una copia que un supervisor muerto por una señal no llegaría a
escribir.

Desde 21.7.0, sin trabajo de initiatives, `wake` lanza la inspección diaria si el
propietario la encendió para ese proyecto (`autonomy:inspect:on`, en el registro de
la máquina) y venció (`src/autonomy/inspection-schedule.mjs`); desde 1.3.0 corre con
ese interruptor aunque la autonomía de initiatives esté apagada. La sesión de
inspección vigila sin escribir código (sin rama propia y con `INSPECT_DENY`): corre
la capa sin modelo (`src/knowledge/inspection.mjs`), la capa con modelo sólo sobre
lo commiteado desde la línea base y lo que aquélla marcó
(`src/knowledge/inspection-explore.mjs`) y el triage
(`src/knowledge/inspection-triage.mjs`), que no decide nada: deja cada hallazgo
pendiente y el resumen en `.Nilo/exploration/INSPECCION.md`. El hook del mensaje del
propietario se lo plantea (`inspectionNotice`) y `nilo inspect:decide` aplica su
decisión, la única vía de un hallazgo al trabajo. Su supervisor la termina si se
apaga la inspección.

## Despliegue tras el PASS

El despliegue va detrás del juez (15.0.0). Flash desplegaba antes de que nadie
juzgara el código y el flujo normal no desplegaba; ahora, si el proyecto declara
`config.deploy.command` (`nilo deploy:config --command TEXT`), el PASS de un bloque
commitea sus units y lo deja pendiente de desplegar en `.Nilo/runtime/deploy.json`,
con la marca `deploy: pending` en su entrada de auditoría. `next` da al
orchestrator `nilo deploy`, que ejecuta el comando una vez para todo lo pendiente,
desde la raíz, y escribe cada intento (salida, HEAD y commits) en el registro de
cada bloque. Un fallo no cierra nada: lo pendiente sigue y `next` lo publica como
`DEPLOY-FAILED` en vez de repetir el paso.

El comando actúa fuera de la máquina, así que el propietario lo autoriza una vez,
en el gate del proyecto (`@proyecto`, `.Nilo/work/human-gate.json`): no en el de
una initiative, que se archiva al cerrarse, a veces en el mismo PASS. La respuesta
del comando vigente se copia a `config.deploy.authorized_by` con su sha256; un
comando nuevo la vuelve a pedir y un «No autorizar» deja los PASS sin despliegue
pendiente. Sin la autorización, `nilo deploy` no ejecuta nada y `next` lo dice
como `DEPLOY-AUTHORIZATION-PENDING`. El dueño es `#execution/deploy`.

El plan puede llevar además `verify`, `rollback` y `files` (1.8.0): se comprueba que
lo publicado responde y, si no, se vuelve a lo anterior. Todo entra en la huella que
se autoriza. Desde el chat, `nilo deploy` va a la puerta del encierro
(`src/chat/deploy-order.mjs`): el propietario ve el commit, lo que cambió y las
órdenes, y se publica ese commit desde una copia fuera del alcance del agente
(`NILO_HOME/chat/deploy/`), por la misma vía (`publish`) que en la terminal.


## Contexto justo a tiempo

Cada pieza que entra en la ventana de un agente tiene un techo en bytes,
declarado en una única tabla de `test/context-budget.test.mjs`; subirlo exige
editarla con su motivo.

- **Adaptador y prompts.** `AGENTS.md` es la única fuente de instrucciones:
  Codex la lee y `CLAUDE.md` sólo la importa (`@AGENTS.md`), así que no hay dos
  copias que diverjan. Lleva sólo lo que toda sesión necesita: la línea que un subagente lanzado usa para ignorarlos, la identidad
  del orchestrator (la sesión principal, de principio a fin), preflight de `next`
  dónde está la memoria y fuentes de verdad. Cada prompt de rol es su núcleo —autoridad, límites,
  contrato del catálogo y su bloque de decisiones, que `roles:doctor` exige—. El
  procedimiento de un momento del ciclo vive en `.Nilo/guides/<tema>.md`; `next`
  lo nombra en `guide` cuando el estado lo pide y `nilo guide TEMA` lo imprime.
  `roles:doctor` falla si falta una guía que `next` puede nombrar.
- **Salida para agentes.** Con `NILO_AGENT=1` (lo exportan los hooks) o
  `--compact`, la salida es JSON de una línea, y los comandos del ciclo devuelven
  identificadores, rutas y resultado más `ref` al documento completo. `--full` y
  la salida sin variable no cambian.
- **Briefs.** `nilo brief --role ROL --id UNIT` arma, desde el estado persistido
  y la memoria del proyecto, lo que cada rol necesita ahora, acotado por
  presupuesto y con lo omitido declarado. Sólo cita rutas, entradas de la memoria
  y rangos dentro del alcance de la unit; nunca contenido. `delegation:add` devuelve `brief_command` para que el
  subagente pida su propio contexto.

## Exploración del proyecto

La verdad es lo que corre, no lo que dicen los ficheros (18.0.0). Hasta 17.0.0 el análisis tras `init` leía manifiestos
y afirmaba lo que decían, que es justo lo que puede mentir: un compose desactualizado, un README de un flujo anterior,
una ruta del proxy hacia un puerto que ya ocupa otro servicio. Ahora la exploración se demuestra contra el sistema vivo, en cinco pasos:

1. **Inventario** (`src/knowledge/exploration.mjs`, `inventoryProject`). Cada repo bajo la raíz con su estado y su
   último commit, y los restos que se prueban por fichero. `init` lo registra como la primera sonda.
2. **Sondas** (`src/knowledge/probes.mjs`, `nilo explore:probe`). Un catálogo cerrado (contenedores, procesos,
   puertos, tareas, proxy, tráfico, esquema, almacenamiento, comparación por sha256, uso, definiciones, http). Cada
   tipo tiene su consulta fija por plataforma, en esta máquina (desde 22.0.0 ninguna sonda va por ssh: cada máquina
   se inspecciona a sí misma y lo publica en el hub). El agente elige tipo y parámetros, nunca el
   comando. Cada corrida queda con su huella, y lo que se guarda va redactado. Una sonda que no corre queda
   `unavailable` y no prueba nada.
3. **Hallazgos** (`src/knowledge/findings-ledger.mjs`, `nilo explore:finding`). Cada uno lleva dimensión,
   categoría, clase, gravedad y evidencia (sondas o `ruta:línea` con hash), y cada clase exige su prueba: «muerto»,
   por ejemplo, una sonda de vida y 7 días de tráfico sin personas. Lo que no se pudo probar queda `no-verificado` con
   lo que faltó.
4. **Exploradores en paralelo** (`src/knowledge/explore.mjs`, `nilo explore`). La initiative `exploracion-proyecto`
   tiene, en un bloque, una unit `report` del `explorer` por grupo de dimensiones (`EXPLORATION_GROUPS`:
   `infraestructura`, `datos-seguridad` y `codigo`; 20.0.0), y la unit de `planeacion` que clasifica, asignada al
   orchestrator, que la trabaja en su sesión. Hasta 19.x era una unit del planner por dimensión. `writeDecision` no
   deja a un explorador escribir fuera de `.Nilo/`. En una carpeta sin código ni servicios declarados no se abre el grupo
   de infraestructura (`skippedGroups`). Las sondas ven la máquina entera, así que un hallazgo dice de quién es
   (`belongs_to`, 1.8.0): lo del `equipo` lleva en `relation` qué se miró, no tiene gravedad ni propuesta, no se
   pregunta ni pasa a la memoria, y sale en su propia sección del informe.
5. **Decisión, limpieza y verificación.** `explore:classify` lleva al Human-Gate, en un solo lote y en palabras de
   todos los días, cada hallazgo que muta y cada mejora. `explore:apply` crea una unit sólo por cada autorización
   concedida y la liga a su pregunta (`linkAuthorization`):
   - lo que cambia un repo, una unit de código por tema, cuya aceptación es `explore:verify`;
   - lo que necesita root, un programa auditado con respaldo, prueba, recarga y vuelta atrás;
   - y una verificación del auditor con el humo de lo afectado.

Las salidas llegan a donde el flujo las lee (`src/knowledge/exploration-outputs.mjs`): una entrada de memoria por
dimensión con sus fuentes, el mapa del ecosistema, las validaciones, el despliegue y las rutas de interfaz probados.
`EXPLORACION.md` (`src/knowledge/exploration-report.mjs`) se genera de los hallazgos, con lo urgente primero. Repetir la
exploración lo compara con la anterior.

Explorar se propone y no retiene nada (`src/knowledge/exploration-offer.mjs`, 1.8.0): lo que el propietario pide sale
siempre antes. `next` trae `exploration_offer` una vez, al terminar el primer trabajo, y la recuerda una vez por cada plan
grande que espera su auditoría; la respuesta (`nilo explore:offer`) queda en `.Nilo/exploration/offer.json`. Hasta 1.7.5 una
instalación nueva no ofrecía otro trabajo hasta tener informe (`exploration.mandatory`), y el fin de turno empujaba a
hacerla después de un encargo pequeño. 18.0.0 retiró `project:explore`, `docs:ensure` y las plantillas de documentos.

## Normas de una app o de una marca

Una entrada de la memoria sabe de qué documento sale (`sources`) y, desde 1.8.3, también sobre qué manda
(`metadata.applies_to`, `memory:add --applies-to`; `src/knowledge/norm-entries.mjs`). Hasta 1.8.2 una norma de diseño sólo
llegaba si alguien escribía su documento o el encargo se le parecía, y con la memoria compacta casi nunca.

- **Entrega** (`src/knowledge/memory-norms.mjs`). `launchMemory` lleva enteras, con la memoria compacta y con la entera, las
  que rigen el `write_set` del encargo, de la general a la concreta, y las que ellas nombran (una marca) si el encargo dice
  las palabras que distinguen su nombre. Hasta 4 KB en total: caben antes las concretas y las demás se nombran con
  `memory:show`. Quedan en `memory_delivery.norms`, y sus documentos en el `read_set` de la delegación. Los briefs las nombran
  con esos documentos, fijadas al abrir la ronda.
- **Lo esencial.** Una preferencia que sólo rige unas rutas no va en la vista de toda sesión, igual que la de un tema.
- **Vigencia.** Si cambió el documento, el encargo lo dice. Si sus rutas se quedan sin ficheros, `next` pide revisarla; las que
  aún no existían al guardarla (`applies_pending`) no se reclaman. Dos normas de rutas distintas no se funden.
- **Oferta** (`src/work/norm-offer.mjs`). `next` trae `norm_offer` una vez por app con pantallas por hacer y sin norma propia. Lo
  ofrecido queda en `.Nilo/work/norm-offers.json`; no retiene nada y no necesita respuesta.

No es un permiso: el contrato de arquitectura y los límites de la unit mandan sobre ella.

## Notas

Desde 1.4.0 lo que queda para después (una idea, una mejora o un error que no es
prioridad, con lo investigado) es una nota, no memoria ni un documento: la
memoria se entrega en cada sesión y es la memoria nativa del proveedor, y los
documentos no tienen estado. Las escribe sólo `#knowledge/notes`, bajo el lock
`notes`, en `.Nilo/notes/N-NNN-titulo.md` (versionado; el gate deniega Edit y
Write a los agentes): número, título, tipo (`idea`, `mejora`, `error`), tema
(el de `--topic` o el del repo de sus fuentes, como la memoria), fecha, origen,
fuentes con su hash, cuerpo y observaciones con fecha. El número es el siguiente
al mayor, bajo el lock, y el nombre lleva además el título: dos máquinas que
crean a la vez no se pisan y `note:list` avisa del número repetido. El cierre va
en la cabecera: `resuelta` (con su prueba y sus rutas), `descartada` (con su
motivo) o `duplicada` de otra, que recibe su contenido; `note:reopen` lo deshace
y lo deja como observación. Usan el mismo motor que la memoria (`#knowledge/entry-files`,
el catálogo y el índice por colección en `.Nilo/runtime/notes/`): `note:search`
busca por número, título, tema, rutas y cuerpo, por defecto las abiertas, y
`note:add` devuelve en `similar` las abiertas más parecidas. Antes de cada
búsqueda, el catálogo concilia lo que cambió a mano (`freshIndex`, también en la
memoria).

Una nota se enlaza con el trabajo desde la unit (desde 1.4.0, esquema de unit
1.7.0): su campo `notes` lista las que resuelve, y sólo admite notas que existen
y están abiertas. El estado de la nota no se escribe en ella: se deriva al
leerla de las units que la citan (`#work/note-links`), que se leen de sus
ficheros —el índice de trabajo no se regenera cuando una unit cambia de estado—
y, las archivadas, del índice, que las guarda al archivar. Mientras alguna está
abierta, la nota está `en trabajo`; cuando todas están `DONE`, por cualquier
camino, `resuelta`; una retirada no cuenta, así que la nota vuelve a abierta.
`note:list`, `note:show` y `note:search` dan ese estado, y una resuelta cuenta
como cerrada. Al planificar, `work:add`, `work:update` y `work:plan:write`
devuelven `related_notes`: hasta cinco notas abiertas sin trabajo que citan una
ruta del `write_set` de una unit o cuyo título dice los términos que distinguen
su objetivo (la regla del recuerdo de la memoria), con su razón. Al cerrar un
bloque con PASS, en el mismo paso que marca obsoleta la memoria, el veredicto
devuelve `notes_to_check`: las abiertas que citan una ruta de su commit o hablan
de lo que hacían sus units, para que el agente las compruebe y las cierre con su
prueba. Nada se cierra sólo por parecerse.

Las notas olvidadas llegan solas (NT3). El recuerdo de cada mensaje y de cada
encargo (`#agents/memory-delivery`) es uno solo: primero hasta tres notas
abiertas y sin resolver que citan una ruta del encargo o cuyo título dice los
términos que distinguen el texto (`recallNotes`), y después la memoria, en los
bytes que dejan dentro del mismo presupuesto. Lo entregado se registra en la
misma huella de la sesión, la nota por su ruta, y no se repite hasta que cambie.
Una nota abierta cuyas fuentes cambian queda por comprobar (`stale_since` y
`stale_sources` en su cabecera): al cerrar un bloque, en el mismo paso que la
memoria obsoleta (`markStaleNotes`), y en la pasada acotada por sus fuentes de
`note:review` (`scanChangedSources`, compartida con la memoria en
`#knowledge/entry-files`), que encuentra lo cambiado fuera de un bloque. Sin otro
trabajo ni mantenimiento de memoria, `next` propone `note:review` como mucho una
vez al día (`notesReviewStatus`, que no escribe); la revisión da hasta diez notas
con sus fuentes de ahora y guarda su cursor y su fecha en
`.Nilo/runtime/notes/review.json`. La marca sólo la quita un agente: cerrando la
nota con su prueba o con `note:add --to`, que renueva los hashes de sus fuentes.
La sesión desatendida no se abre para revisar notas: `executableStep` sólo
continúa sin units abiertas para la memoria.

Lo que otro registro deja para después llega a las notas (NT4). Registrar un
finding `UNRELATED-EVIDENCE` (`createFinding`), en el mismo paso, abre una nota
de tipo `error` con el finding como origen y sus rutas citables, o añade una
observación a la abierta sin resolver cuyo título habla de lo mismo
(`deferToNote`, la misma regla que el recuerdo); el finding guarda su número y
sigue sin ser deuda ni bloquear. En la inspección, `inspect:decide --later`
deja el hallazgo en una nota con su prueba, su impacto y su propuesta, y lo pasa
a `deferred` (`#knowledge/findings-ledger`): está decidido como uno descartado,
así que la misma comprobación con el mismo detalle no vuelve a la pregunta. Una
pregunta del Human-Gate abierta antes de 1.3.0 tiene las opciones fijas de una
autorización: aplazar la responde «No autorizar», con la nota como comentario.

Lo escrito antes de las notas se traslada a ellas (NT5). `note:import --memory
NOMBRE | --doc RUTA` (`#knowledge/note-import`) abre la nota con el contenido,
las fuentes tal como las citó el original y su fecha, y retira el original en la
misma operación: de la memoria, con una transacción de la memoria
(`applyMemoryTransaction`, que admite una retirada sin reemplazo con `outputs:
[]`) dentro de la cual se abre la nota, así que si la nota no se abre la entrada
vuelve a su sitio; de un documento .md de `.Nilo/docs/`, archivado antes y
borrado después, sólo si no cambió. El original queda en
`.Nilo/runtime/notes/imports/` y `note:import:restore` lo devuelve sin sustituir
lo que ocupe su sitio y descarta la nota. Qué es pendiente lo juzga el agente:
al actualizar desde antes de 1.4.0 con memoria o documentos (sin contar los
avisos que el propio upgrade escribe en `.Nilo/docs/`), la migración crea una
sola vez `.Nilo/runtime/notes/import-review.json` pendiente, que desde entonces
es de `next`: otro upgrade no lo toca. `next` lo propone una vez a
la sesión del propietario (`notes_import`); `note:import:list` es el informe, con
el índice de la memoria de cuando se propuso y el de ahora.

Las notas se ven en `nilo view` (NT6), en «Decisiones»: la sección `notes`
(`notesView`) lleva las abiertas con su estado derivado y las cerradas de los
últimos 30 días, las más recientes de cada lista con su total, y las cuentas por
tema. Como el resto de la vista, no escribe: concilia el catálogo en memoria sin
guardarlo ni tocar el índice. Buscar y leer una entera no cargan la colección: `/api/notes/search` usa
el índice de las notas y `/api/notes/show`, `note:show`. La vista en vivo ya
observa `.Nilo/`, así que una nota nueva o cerrada llega como cambio de la
sección.

## Memoria del proyecto

Hay una sola memoria del proyecto en `.Nilo/memory/`, sin tope (desde 1.4.0), y
desde 1.8.2 es también la oficial de Claude Code: la integración apunta ahí su
`autoMemoryDirectory`, así que Claude lee `MEMORY.md` por su cuenta y guarda
notas con Write y Edit como sabe hacerlo. El gate de escritura comprueba cada
nota con su contenido, con las reglas de `memory:add` (secretos, repetidas,
formato), y un PostToolUse (`memory:hook`) la hace suya: la normaliza, la deja
buscable y rehace `MEMORY.md`. Una nota que Claude escribe en su carpeta de
antes (`~/.claude/projects/<ruta>/memory/`) se guarda en la del proyecto y se le
dice. Lo que llega sin pasar por Nilo (una orden de shell) se comprueba al
conciliar: con un secreto, no sale en la vista, la búsqueda ni el recuerdo hasta
que se quita, y `next` lo pide. Si el propietario apagó la memoria automática
(`autoMemoryEnabled: false` o `CLAUDE_CODE_DISABLE_AUTO_MEMORY`) se respeta.
Nilo entrega la vista en la apertura de sesión donde Claude no la carga solo
(Codex, y Claude con la memoria apagada) y en el lanzamiento de cada rol, que
corre con la automática apagada. La vista cabe siempre en 8.000 caracteres:
una cabecera con el total de entradas y temas y cómo buscar, el núcleo (lo
fijado con `memory:add --core`, luego lo del propietario `user` y las preferencias
`feedback` sin tema, las más recientes primero) y el mapa de temas; lo que no cabe
se cuenta al final, y ninguna línea se corta. Depende sólo del contenido de las
entradas; si falta o no cuadra, Nilo la rehace al entregarla. Hasta 1.3.0 el
índice listaba cada entrada, `memory:add` rechazaba lo que no cabía
(`MEMORY-INDEX-FULL`) y un índice que no cabía detenía la sesión. Al reanudar
una sesión, Nilo registra huellas de las líneas emitidas y envía sólo las nuevas,
modificadas o retiradas; tras limpiar o compactar vuelve a entregar la vista. Las huellas indican lo que Nilo preparó,
no prueban lo que recibió el modelo. Si una huella no se puede leer,
`nilo memory:reset-context --session-id ID` la descarta y la próxima reanudación
prepara la vista entera otra vez. El host debe ejecutar sus hooks; la configuración por sí sola
no demuestra lo que el modelo recibió. En la prueba de Codex CLI
0.171.0-alpha.13.2, un `SessionStart` detenido no mostró el motivo de Nilo en
la salida no interactiva; `nilo doctor` informa del tamaño de la memoria y de
la vista, y la cantidad de contextos preparados y despachos comunicados por
combinación de proveedores. Esos registros no prueban recepción por el modelo.
Hasta 16.0.0 Nilo mantenía un índice propio
del código (`index`, `find`, `outline`, `related`, `where` y `nilo mcp`), que
sólo respondía si el modelo lo llamaba; 17.0.0 lo retira y `upgrade` quita su
hook y el índice derivado.

Nilo gestiona la memoria común:

- **Formato.** `nilo memory:add` escribe un hecho por fichero con el
  frontmatter nativo (`name`, `description`, `metadata.type`) y las fuentes que
  cita con su sha256 (y, si se dan, su tema, `core` y la fecha `updated`), y
  deriva `MEMORY.md` de los ficheros. Rechaza secretos, fuentes sensibles o fuera
  de la instalación y una descripción que ya tiene otra entrada; nunca por tamaño.
  Una entrada escrita por el proveedor, sin fuentes, se lee igual. `nilo memory:sync`
  rehace el catálogo, la búsqueda y la vista desde las entradas, sin modificarlas;
  `upgrade` hace lo mismo.
- **Catálogo.** Las listas de la memoria (`next`, la apertura de sesión, el
  lanzamiento de roles, `memory:list`, la vista) no abren cada fichero: leen un
  catálogo derivado en `.Nilo/runtime/memory/` con el nombre, la
  descripción, el tipo, las fuentes, la obsolescencia, el tamaño, la fecha y el
  sha256 de cada entrada: `catalog.json` es la cabecera, con lo mínimo de cada
  una, y las entradas van repartidas en grupos (`catalog/`), así que escribir una
  no toca las demás. Lo mantiene al día el único escritor de entradas
  (`memory:add`, `memory:remove`, el curador y la transacción de la revisión);
  cada lectura lista el directorio y comprueba tamaño y fecha de una tanda de
  ficheros, así que lo que se añade, borra o edita fuera de Nilo también entra.
  Los ficheros siguen siendo la fuente: `memory:sync` lo rehace desde ellos.
- **Búsqueda y temas.** `nilo memory:search "consulta" [--topic] [--type] [--max]`
  consulta un índice invertido con puntuación BM25 en
  `.Nilo/runtime/memory/search/`, repartido en ficheros por término y por
  entrada (su número crece con la memoria) y una tabla con el fichero y las
  facetas de cada entrada, que el catálogo actualiza en la misma escritura. Busca en nombre, descripción, tema, rutas citadas y cuerpo,
  sin mayúsculas ni acentos, con más peso en nombre y descripción, y dice
  cuántas coinciden de cada tema; cada resultado se comprueba contra su fichero
  antes de salir. `nilo memory:show NOMBRE…` da la entrada entera. El tema de
  una entrada es el de `--topic` o el repo bajo la raíz que contiene sus fuentes
  (varios: `ecosistema`; ninguna: `general`), derivado al leer. Desde 1.4.0 el
  área `.Nilo/memory/` pasa por Nilo: a Codex el gate le deniega escribir ahí y le da
  `memory:add` y `memory:remove`, y a Claude le admite la nota que cumple (1.8.2); el
  propietario puede seguir editando a mano, y el catálogo lo ve.
- **Obsolescencia.** El PASS de un bloque, al commitear, marca obsoleta cada
  entrada que cita una ruta del commit cuyo contenido ya no es el que citó: en su
  fichero y en su línea del índice, que el modelo ve al abrir sesión. Sólo se
  hashean las fuentes que el commit tocó. Reescribirla con `memory:add` la
  renueva.
- **Curación.** `next` propone revisar la memoria al inicio y después a diario,
  o tras un cambio y el intervalo mínimo de una hora; no desplaza trabajo activo.
  La comprobación acotada de fuentes corre como máximo cada hora y `wake` puede
  hacerla y preparar candidatos sin lanzar un agente; sólo lo abre si hay pares
  que juzgar. `memory:review` prepara candidatos por vecindad (desde 1.4.0):
  cada entrada examinada trae sus vecinas más parecidas de toda la memoria en el
  índice de búsqueda (`similar`: su puntuación BM25 con los términos de la
  entrada, dividida por la de la propia entrada, sin los términos que dice más
  del 20 % de la memoria), primero las cambiadas o con fuentes cambiadas y
  después las demás con un cursor que da la vuelta completa (`coverage.round`).
  Una pasada examina hasta 200 entradas y propone hasta 40 pares, sin partir una
  entrada; un par juzgado no vuelve mientras sus dos ficheros y sus fuentes no
  cambien. `memory:add` usa las mismas vecinas para devolver `similar`. El
  agente contrasta cada par y sus fuentes antes de responder con
  `memory:review:finish`. Una coincidencia superficial no es una equivalencia;
  las dudas y contradicciones no se fusionan. Se eliminan sólo párrafos idénticos,
  se conservan las fuentes y los fragmentos únicos, y se dejan sin fusionar los
  formatos con metadatos que Nilo no puede preservar. `memory:list` sigue mostrando
  fuentes modificadas fuera del flujo y `memory:sync` repara el índice derivado.
- **Traslado desde la memoria de Claude** (1.8.2). `memory:import` busca las notas de
  este proyecto y de sus carpetas en la configuración de Claude de cada cuenta. La
  carpeta se nombra con la ruta, y dos rutas pueden dar el mismo nombre: decide la
  carpeta de trabajo que anotan sus sesiones, y sin ella no se lee. Entra lo que la
  memoria no tiene; lo que se parece (el mismo `similar`, con una nota que aún no
  está en el índice) o se llama igual lo juzga el agente en
  `memory:import:finish`, y una contradicción exige la respuesta del propietario.
  Cada traslado guarda en `.Nilo/runtime/memory-imports/` el texto de las notas,
  menos las que llevan un secreto, y lo que había en la memoria;
  `memory:import:restore` lo devuelve. Los originales no se tocan: están fuera del
  proyecto. `next` lo propone una vez al instalar o al actualizar.
- **Recuperación y medidas.** Las fusiones guardan originales en
  `.Nilo/runtime/memory-maintenance/`, fuera del índice. Un diario permite revertir
  o terminar una operación interrumpida; la consulta pura de `next` propone `memory:recover` sin
  reparar por sí misma. `memory:review:restore` devuelve los originales si no hay
  cambios posteriores, y `memory:review:history` y `memory:review:show` muestran
  los informes. Los tiempos y los bytes del índice se miden; los tokens y el coste
  del agente quedan desconocidos si no hay datos atribuibles. El tamaño por sí
  solo no demuestra ahorro de tokens en lecturas futuras.
- **Recuerdo.** Desde 1.4.0, lo que la memoria sabe de cada mensaje y de cada
  encargo llega sin que el agente lo busque (`recallMemory`). En
  UserPromptSubmit, el mismo proceso de `autonomy:hook` (Claude y Codex) añade
  «Memoria relacionada con tu mensaje»; el lanzamiento de cada rol añade
  «Memoria relacionada con tu encargo», primero las entradas que citan lo que va
  a escribir. Del índice de búsqueda sólo sale una entrada cuyo nombre o
  descripción dice un término raro del texto (dos si el texto tiene más de
  tres), hasta 5 entradas y 3 KB, con su línea y un extracto del cuerpo; de las
  que ya trae la vista sale el nombre, sin repetir la línea. Lo recordado en
  una sesión queda en su huella (`recalled`) y no se repite hasta que la
  entrada cambie o la sesión se abra de nuevo o compacte. Lo de una sesión tiene
  techo (1.8.2): pasados 12.000 caracteres llegan sólo los nombres, y 2.000 después,
  nada. No construye el
  índice ni espera más de un segundo a la memoria: si no puede, el mensaje
  sigue y se dice por qué. Hasta 1.3.0 la memoria sólo llegaba por la vista y
  por lo que el agente decidiera buscar.
- **Encargo compacto.** Hasta 1.5.0 el `launch_prompt` de cada rol llevaba la
  vista entera (la misma memoria para todos los roles, 1.1.0). Desde 1.6.0 (RD5)
  `agent_runtime.launch_memory` es `compact` por defecto: las líneas de la vista
  que citan su write-set, el recuerdo del encargo y los nombres de lo que omite,
  que el rol lee con `memory:show` (`launchMemory`). `profile:set
  --launch-memory full` vuelve a la vista entera, y `delegation:add
  --compact-memory` la acota en una delegación aunque el perfil diga `full`.
  La delegación registra `memory_delivery.mode` y `omitted`, y la huella es la de lo
  entregado; `doctor` cuenta las compactas.
- **Un proyecto que se muda** (1.8.2). Lo que une la memoria a Claude y a Codex son rutas
  completas, así que `integration.json` guarda para qué carpeta y máquina se escribieron
  (`root`, `machine`). Cada orden lo compara antes de hacer nada
  (`reconnectMovedProject`) y, si no coincide, reescribe la integración, marca las notas
  que citan rutas de antes (`markMovedMemory`) y deja `moved` en el registro hasta que una
  sesión abra con los hooks nuevos. Los handlers trabajan para la carpeta donde se abrió
  la sesión si lleva su propio registro: una copia cuyos ajustes aún citan la original no
  escribe en ella. No se mira dentro del encierro del chat ni en el WSL de un Nilo de
  Windows, donde la carpeta es la misma con otro nombre.
- **Un manual con páginas** (1.8.2). Cada nota conserva su texto y gana una ficha en su
  frontmatter (`card`, `signals`, `class`, `page`; `#knowledge/memory-cards`): qué hacer y
  cuándo hay que abrirla. La escribe quien guarda la nota o un modelo
  (`#agents/memory-writer`) y la compara otro; `card_check` es la huella de lo que se
  comparó, así que cambiar la nota o la ficha la invalida sin que nadie lo apunte. Una
  página son las notas de un tema, se calcula al pedirla (`#knowledge/memory-pages`) y no
  pasa de 7.000 caracteres. La página de una nota no es su tema: una regla con página
  sigue llegando a todas las sesiones.
- **El manual llega solo** (1.8.2). `claude-page-hook.mjs` corre en cada herramienta
  (PreToolUse en Claude, PostToolUse en Codex; en los dos entra con el resultado) y no
  arranca la CLI: `#agents/memory-touch` compara la orden o la ruta con el índice de
  señales (`.Nilo/runtime/memory-use/signals.json`, que se rehace si cambia `MEMORY.md` o
  al día) y sólo carga `#agents/memory-manual` si salta una nueva. El mensaje y el encargo
  pasan por lo mismo. Las dos páginas que van siempre llegan con el primer mensaje o la
  primera herramienta: no van en `MEMORY.md`, que sigue siendo igual en cualquier equipo.
  Tope por respuesta y por sesión en `MANUAL`; una señal que salta en más de una de cada
  diez sesiones no cuenta. El diario de cada sesión (`#knowledge/memory-use`) guarda lo que
  se hizo, lo entregado y las notas que hubo que abrir: lo apunta el hook, no el agente.
- **Aprende de sus fallos** (1.8.2). Un fallo es una nota que el agente abrió sin tenerla
  delante. Al abrir una sesión, si hubo fallos nuevos y pasaron 12 horas, arranca aparte
  `memory:learn:run` (`#knowledge/memory-learning`), que no llama a ningún modelo:
  propone otra señal (`learned`), otra página o que una página vaya siempre (`always`),
  repite los diarios con el índice cambiado (`#knowledge/memory-exam`, con el mismo
  `buildIndex` de `#knowledge/memory-signals` que usa la entrega) y se queda con el cambio
  si acierta más en las sesiones de práctica y en las reservadas, sin perder un caso ni
  entregar de más. La mitad reservada sale del nombre de la sesión y nunca se usa para
  proponer. Antes comprueba que el examen distingue un fallo conocido; si no, no toca nada.
  Lo rechazado se apunta y cada pasada se deshace entera. Mejora la memoria, no su manera
  de mejorar: el examen y los umbrales son código.
- **Un tope que no crece** (1.8.2). `MEMORY.md` no pasa de 8.000 caracteres, con cien
  notas o con cinco mil: lleva el núcleo (lo fijado, lo del propietario y las reglas sin
  tema) y el mapa de temas. Una regla con tema llega cuando el mensaje, el encargo o la
  ruta lo tocan (`touchedTopic`). `sessionHook` mide la apertura entera
  (`openingContext`): la memoria va antes que los avisos, y el aviso que no cabe se
  nombra con su comando, porque los dos programas recortan hacia los 10.000 caracteres
  sin decir qué falta. Si el núcleo no cabe, `memory:add` lo dice al guardar,
  `doctor` avisa desde el 85 % y la revisión propone tema a las reglas.
- **Briefs.** No repiten el índice entregado al agente. La ronda del developer
  sigue priorizando la lectura de fuentes relacionadas con las rutas de la unit.

## Registro de consumo

Desde 22.1.0 el consumo tiene un solo dueño: `#runtime/usage-ledger`, que es el
único módulo que abre `.Nilo/runtime/metrics/usage.jsonl`. Cada ejecución medida
deja una línea con su fuente (`subagent`, `session`, `external-run`), proveedor,
modelo, cuenta, rol, delegación, initiative, unit, run, sesión, tokens, coste
informado, duración, turnos y final. El fichero sólo crece; al leer, gana la
última medición de cada ejecución (`agent:`, `run:`, `session:`), así que un
subagente reanudado, un run cerrado dos veces o una sesión medida tras cada turno
cuentan una vez.

Los tokens van en un vocabulario neutral (`#runtime/usage-formats`): `input` (la
entrada sin caché), `output`, `cache_read`, `cache_write` y `reasoning`, que es
un desglose de `output` y no suma aparte. Cada formato de proveedor tiene su
adaptador, contrastado con la versión que se nombra, y ninguna rama por proveedor
vive fuera de ellos. Nada se estima: sin un formato contrastado, la medición
queda con `tokens: null` y `unmeasured` dice por qué. El coste es el que informa
el proveedor, o null: Nilo no tiene tabla de precios.

Las fuentes:

- **Subagentes de Claude.** El hook SubagentStop lee el transcript del subagente:
  tipo, rol y unit de la delegación que lo lanzó (por el `delegation_id` de su
  `launch_prompt`; la unit o, en una de bloque, el bloque y sus units), duración,
  turnos, herramientas, tokens y contexto pico; `stops` dice cuántas paradas hubo.
- **La sesión principal.** El hook `Stop` de cada anfitrión, al terminar cada
  turno: en Claude, el transcript sumado con el mismo estado incremental que la
  statusline; en Codex, el último `token_count` del transcript que su hook nombra
  (Codex 0.159.0). No corre en el proceso de un agente externo.
- **Runs externos y sesiones desatendidas.** Al cerrarse, su salida estructurada
  pasa por el adaptador de su formato (`claude-json`, `codex-jsonl`). Una sesión
  desatendida se mide con la clave de la sesión de su host, la misma que usaría su
  hook `Stop`. Gemini no tiene formato contrastado: sus runs quedan sin medir.

`nilo metrics:subagents [--since] [--role]`, `nilo metrics`, la statusline y la
vista leen del registro. Las métricas sólo miden: no limitan ni bloquean.

`nilo metrics:flow [--since] [--until] [--initiative]` (ME1, 1.5.0) compara antes y
después: tokens por unit terminada y por subagente, units por despertar y
despertares `EXHAUSTED`, el porcentaje de fallos de aceptación `PREEXISTENTE`
(`audit.acceptance_comparison`), las units registradas con `acceptance-broad` o
`acceptance-collision` y si se corrigieron (la unit guarda en `plan_signals` las
señales de su registro), turnos del orchestrator por unit terminada, bytes y
segundos de `next` por turno (cada `nilo next` deja una etapa `next`/`turno` en
`stages.jsonl`, salvo `--detail`), claims vencidos y delegaciones paradas sin
entregar. Cada medida nombra su fuente; sin datos, `value: null` con el motivo.

## Perfil del propietario

El propietario tiene un perfil en dos niveles. `~/.nilo/OWNER.md` (o `NILO_HOME`) guarda su identidad y sus cuentas Git; las preferencias de trabajo van en la memoria del proyecto (`--type feedback`), y `owner:set` rechaza `defaults` con esa vía. `.Nilo/OWNER.md` es privado: además del alias y la cuenta Git admite la identidad y el contacto del propietario del proyecto, que prevalecen sobre los del usuario. Antes de escribirlos, Nilo comprueba que Git ignore el archivo y que no esté rastreado, incluso si el proyecto usa `scm.provider: none`. El formato es un frontmatter JSON entre `---`, que Nilo lee, seguido de prosa libre, que Nilo conserva. Nilo no guarda secretos: los tokens siguen en el llavero de `gh` o de SSH.

Un archivo que el agente puede editar no es autoridad. Por eso sólo `nilo owner:set` escribe el perfil, y queda fuera del auto-allow de la integración de agente; el write-gate de Claude deniega editar cualquiera de los dos `OWNER.md`; y Nilo registra el hash de cada frontmatter. Si cambia por fuera de `owner:set`, el nivel queda en deriva (`OWNER-PROFILE-DRIFT` en `next`) y no aporta identidad hasta que `nilo owner:set --scope NIVEL --apply` lo reconfirme. Sin perfil, o con la plantilla vacía que crea `init`, todo se comporta como si no existiera.

Una decisión registrada queda a nombre de quien actúa: sin `--approved-by`, del agente con el claim (`approver: { id, source: agent }`), y con la flag, de quien nombra (`source: flag`). El perfil del propietario no decide nada por sí solo: atribuirle lo que hizo un agente era la forma de que pareciera presente sin estarlo. Las aprobaciones permanentes (`standing_approvals`) se retiraron en 9.0.0 con las aprobaciones de ejecución: el campo se sigue leyendo para que un `OWNER.md` existente cargue, y no concede nada.

## Identidad Git por repo

Nilo no alterna la cuenta global de `gh` ni de Git: `gh auth switch` afecta a todas las terminales, y ahí nacía el commit o el push con la cuenta equivocada. Cada repo se resuelve a su cuenta y lo global nunca se toca. El perfil de usuario declara `accounts` (alias → `login`, `name`, `email`, `transport: https|ssh`, `ssh_key` si aplica, `signing_key` y `sign_commits` opcionales) y `rules` ordenadas (`remote: github.com/<org>/*`, `path: <glob>` o `default: true`); gana la primera que coincide, y `git_account` en `.Nilo/OWNER.md` gana sobre todas. Si los remotos del repo apuntan a cuentas distintas, la resolución es ambigua y la decide el propietario fijando `git_account`. `nilo git:identity:show` dice la cuenta esperada y por qué, la configuración efectiva con su ámbito (local, global o de sistema) y si `gh` tiene sesión para ese login: pide el token y lo descarta, nunca lo imprime.

`nilo git:identity:apply --apply` (sin `--apply`, preview) escribe esa cuenta en `.git/config` del repo con `git config --local` y nada más: autor, clave de firma si existe y `commit.gpgsign` sólo si la cuenta lo pide. Con `https`, un helper de credencial para `https://github.com` que primero reinicia la lista con un helper vacío —así anula los de los ámbitos global y de sistema— y después entrega `username=LOGIN` y el token que `gh auth token --user LOGIN` tiene para esa cuenta, además de `credential.https://github.com.username`. Con `ssh`, `core.sshCommand` con la clave de la cuenta e `IdentitiesOnly=yes`. Aplicarlo dos veces deja las mismas claves. Nunca ejecuta `gh auth switch` ni escribe `--global`; si `gh` no tiene sesión con ese login, no escribe el helper y dice que el propietario ejecute `! gh auth login`.

Para cuando se olvida, hay guardas. `nilo git:hooks:install --apply` (opt-in) instala `pre-commit` y `pre-push` donde Git los busca —`core.hooksPath` si existe, como el de husky— y encadena el hook que ya hubiera en vez de sustituirlo: `pre-commit` compara el autor efectivo con la cuenta del repo, y `pre-push` revisa el autor y el committer de cada commit que sale y que la credencial de `https://github.com` esté atada a esa cuenta. Si algo no coincide, bloquean con el comando que lo arregla. `agents:hooks:sync` añade la misma comprobación como `PreToolUse` de Claude sobre `Bash` ante `git commit`, `git push` y `gh`, y `next` y la sesión al abrirse publican `GIT-IDENTITY-MISMATCH` o `GIT-IDENTITY-UNASSIGNED`. `harness:feedback` ejecuta `gh` con el `GH_TOKEN` de la cuenta del repo. Sin cuentas en el perfil, ninguna guarda bloquea nada.

Sin git (`scm.provider: none`) no hay commits ni pushes que firmar: la identidad no se resuelve ni bloquea `next`, el guard de Claude sólo conserva la redirección al canal de feedback, y `git:identity:*` y `git:hooks:install` responden `SCM-NOT-GIT`.

Lo que ya se commiteó con la cuenta equivocada lo encuentra `nilo git:identity:check`: los commits sin publicar —`@{upstream}..HEAD` o, sin upstream, los que ningún remoto alcanza— cuyo autor o committer no es la cuenta del repo. Propone reescribirlos con un rebase que les pone esa identidad y sólo lo aplica con `--apply` y sin cambios sin commitear en ficheros versionados; si el rebase falla, lo aborta y la historia queda como estaba. Los commits ya publicados se informan y nunca se reescriben.

## Ejecución y seguridad

Los comandos de una unit —su aceptación, `code:run:try` y las validaciones del proyecto— corren por el carril de la unit, sin propuesta, aprobación ni firma. Hasta 8.1.0 cada ejecución pasaba por una proposal aprobada y la certificación exigía el runner Docker con un recibo firmado; esa maquinaria no decía si el código estaba bien, y la configuración que exigía era la que un agente terminaba tocando para que una prueba pasara. 9.0.0 la retira entera: `execution:plan|approve|rebind|run`, los grants del broker, las clases `sensitive` y `release`, `audit:create|verify`, `close` y `close:prepare`, `candidate:isolate|list|release` y `quality:approve|waive`.

Desde 13.0.0 el carril es uno: el host. La operación corre contenida en entorno (sin el heredado) y con red `deny`
o `loopback` declarada, con los permisos del agente, y queda registrada como `unit-local-host` sin verificar el
aislamiento. 13.0.0 retiró el runner Docker (`isolation`, `tools:ensure|status`, `quality:runner:configure`,
`execution:doctor`, los mounts y el aprovisionamiento): sólo corría con `isolation: docker`, y el propietario
eligió el host. Un `execution.isolation: docker` o un `code_unit.acceptance.runner: host` de antes se leen y no
cambian nada.

Desde 1.8.0 un proyecto puede tener su propio Docker (`nilo docker:on`, sólo en Linux). No es el runner que retiró
13.0.0: no juzga nada y su falta no bloquea; es el sitio donde las órdenes del proyecto encuentran `docker`. Es el Docker
oficial sin privilegios dentro de un contenedor del Docker del equipo, con su red, su volumen y sus topes, y del equipo
sólo ve la carpeta del proyecto, con las partes de sólo lectura y las claves tapadas de `projectGuards` y `secretFiles`:
las mismas del encierro del chat, porque si no montar la carpeta en un contenedor sería la forma de saltárselo. El acceso
va por entorno (`dockerEnvironment`) y se pone aunque esté apagado, para que una orden falle antes que acabar en el del
equipo. Lo enciende quien va a usarlo (`useProjectDocker`: un turno del chat, una orden que corre Nilo) y se apaga solo
tras 30 minutos sin contenedores ni conexiones. `nilo deploy` va siempre al del equipo. En una sesión de terminal evita
el descuido, no el propósito: la cuenta es la del propietario.

La seguridad no promete controlar lo que el entorno no puede imponer. Los logs se acotan y redactan; las credenciales no se copian a registros ni a feedback. Un hallazgo de seguridad pasa por autorización, evidencia y revisión, no por una ejecución implícita.


## Instalación, migración y recuperación

Hay dos límites operativos que no se mezclan. `npm install -g nilo-cli` instala el CLI desde npm; no ejecuta un
asistente de Nilo. `init` monta Nilo en un proyecto y, al terminar, dice lo que falta del entorno (Node 20, git
salvo con `--scm none`, GitHub CLI), para qué lo usa Nilo y cómo tenerlo; no instala herramientas (`setup` se
fundió en `init` en 13.0.0).

`init` monta Nilo en un proyecto: construye un plan y crea archivos faltantes;
`--dry-run` no escribe. No es un wizard ni una migración. Con git, `--project` tiene
que ser la raíz del repositorio, y es donde vive `.Nilo/`; sin repositorio instala
con `scm.provider: none` y toma la instantánea base (`--scm` lo fuerza). Un monorepo se gobierna con una
sola instalación en su raíz: cada unit acota su `write_set` a su paquete. Un
proyecto que prefiera su propio `.Nilo/` tiene que ser su propio repositorio.
`upgrade` prepara un preview para actualizar un `.Nilo/` ya existente, toma un
snapshot estable y respalda cada target antes de aplicar. Si falla, restaura el
backup comprobado. `rollback` acepta sólo backups dentro del proyecto y
autoridades permitidas; no es un restaurador genérico de archivos.

Desde 13.0.0, `upgrade` sólo sube un proyecto en 11.0.0 o posterior: lee la versión del manifest y rechaza uno
anterior sin escribir nada (`UPGRADE-FROM-TOO-OLD`), nombrando el paso intermedio, subirlo con 12.x. Las
conversiones de 2.2.0, 8.x, 9.x y 10.x salieron con él.

El `upgrade` a 13.0.0 (`src/install/release-13-migration.mjs`) archiva lo retirado sin borrarlo:

- el estado del storage, los conectores, el registro de skills, la telemetría, el uso, el contexto compilado y
  el catálogo de knowledge, con el `config.json` de antes, se copian byte a byte a `.Nilo/runtime/legacy-13/`
  y salen de su sitio; el preview los nombra;
- los schemas y las guías que el producto instalaba para ellos se retiran;
- el config pasa a 3.0.0: la política fija del paquete (`CANONICAL_CONFIG`, la misma que escribe `init`) y lo
  que es del proyecto; un proyecto en Docker vuelve al host y el informe lo dice, y una validación pierde su
  coste, sus dependencias y su cobertura, que el informe nombra.

El `upgrade` a 12.1.0 (`src/install/release-12-1-migration.mjs`) pasa a `none` un
proyecto con `scm.provider: git` cuya raíz no está en ningún repositorio, con su
base escrita como un target más y sin lo que reservan las units en marcha. Uno
dentro de un repositorio que no empieza en él conserva git: lo decide el
propietario con `scm:use`.

`uninstall` empieza como preview y preserva cualquier archivo modificado. La eliminación no es una vía para borrar documentación humana ni evidencia ajena.

## En qué idioma habla Nilo

- **A una persona, en el de su equipo** (inglés o español) o en el que eligió con `nilo language`: lo decide `#core/language`
  y queda en `~/.nilo/language.json`. Un equipo que ya usaba Nilo antes de que hubiera dos sigue en español.
- **A un agente, siempre en inglés,** hable lo que hable el propietario: dos versiones de una instrucción acaban diciendo dos
  cosas. `templates/` se escribe directamente en inglés, y el agente contesta a cada persona en el suyo. Quién lee lo dicen las
  marcas de su entorno (`AGENT_MARKS`), y lo que un agente deja escrito para el propietario, o al revés, se escribe con
  `toOwner` y `toAgent` (`#core/texts`).
- **Un texto se escribe una vez, en español y en su sitio,** con `t`; su traducción vive en `src/core/locales/en/`, con el
  mismo texto por clave. `language-catalog.test.mjs` exige que cada uno la tenga, con los mismos huecos, y que no sobre
  ninguna; `english.test.mjs` recorre Nilo en inglés y no admite español, y `agent-language.test.mjs` hace lo mismo con lo que recibe un agente cuyo
  propietario lee en español.
- **Los datos no se traducen:** estados, clases, identificadores y lo que un registro ya guardó quedan como se escribieron.
  Lo que se compara con un texto guardado usa `stored` y `sameText`, que lo reconocen en los dos idiomas.

## Errores de la CLI

Un error sale como `ERROR: ...` en stderr, como siempre. Con `--json-errors` o `NILO_JSON_ERRORS=1` sale como una línea JSON, `{"error":{"code","message","missing","fix"}}`: el código estable (el de `publicError` o el prefijo `CÓDIGO:` del mensaje), las flags obligatorias que faltan según la línea de uso de la ayuda y el comando `nilo ...` que el propio mensaje propone. `agents:hooks:sync` activa ese modo en el `env` de los agentes, así que leen errores estructurados sin interpretar prosa. El código de salida es por clase en los dos modos: 2 uso o argumentos, 3 gate o autorización, 4 conflicto de claim, 5 infraestructura y 1 el resto.

## Observabilidad y feedback

`nilo metrics` da lo que sólo Nilo sabe de su flujo: métricas por rol de la historia de cada unit, el enrutamiento y la recuperación, y lo que midieron los subagentes; el uso y el coste los da el proveedor. `harness:feedback` redacta un informe con versiones del launcher y proyecto, salida redactada y una posible unit, y lo guarda en `NILO_HOME/feedback/`, fuera del proyecto: el canal remoto está cerrado desde 1.0.22, y el archivo se envía a quien entregó Nilo. No lanza `gh` ni nada que salga de la máquina. El contenido sigue siendo no confiable. Consulta el [triage de feedback](feedback-triage.md) antes de convertirlo en trabajo.

### La vista del propietario

`nilo view` es la vista del estado para quien no lee ficheros. Una vista anterior, `dashboard`, se retiró en
13.0.0 por tres razones que esta no repite: releía el estado con su propia proyección y divergía de los comandos,
sólo mostraba el árbol de units, y ningún paso del flujo la ofrecía.

- **Un modelo, de los lectores dueños.** `projectView(root)` (`src/view/project-view.mjs`) compone `nextAction`,
  el árbol, los code-runs, las auditorías de bloque, las delegaciones, los subagentes vivos, el Human-Gate, la
  exploración, el despliegue, la memoria y el consumo, cada dato del lector que usa el comando que lo muestra. No
  abre un fichero de estado ni escribe nada: si un dato no tiene lector, el lector se crea en su dominio. Lleva una
  huella por sección (`section_hash`) y `nilo view --json` lo imprime. Lo que se le pide al propietario sale de su
  dueño: el comando que responde cada opción del Human-Gate lo escribe `answerCommand` (`#work/human-gate`).
- **La actividad.** `projectActivity` une el diario del almacén (sólo lo que planifica la sesión del orchestrator), las transiciones de
  cada code-run, las delegaciones, las auditorías, diagnósticos y despliegues de cada bloque, el Human-Gate y la
  exploración con un mismo esquema, `{at, kind, actor, ref, title, source, effect}`, de lo más reciente a lo más
  antiguo. `effect` (`{ref, field, from, to}`) es lo que el evento cambió, puesto por el registro dueño y nunca
  deducido de `title`: la máquina del tiempo de la página (`assets/view/js/timeline.js`) lo deshace hacia atrás para
  pintar las units, las delegaciones y las preguntas de un instante.
- **Los ficheros.** El inventario sale de las rutas de `harnessPaths()`, no de un recorrido a ciegas, etiqueta
  cada fichero por su zona, no lista los nombres sensibles y redacta los secretos al leer. El Markdown se renderiza
  en el servidor con un subconjunto propio y escapado, probado contra cada plantilla y generador de Nilo; no hay
  dependencias. Cada «ver la fuente» de la página es un fichero de ese inventario.
- **El servidor.** `node:http` sólo en loopback, sólo GET y sólo para un `Host` que es él mismo, con CSP estricta.
  `fs.watch` de `.Nilo/` agrupa ráfagas, reconstruye el modelo y la actividad (como mucho una reconstrucción en
  curso y otra pendiente) y avisa por SSE sólo de las secciones cuya huella cambió. Cada aviso lleva su número de
  orden, el contenido de esas secciones y los cambios de estado del trabajo (`#view/changes`, que compara los dos
  modelos por sus campos): la página aplica en orden lo que el servidor calculó, sin volver a pedir el modelo.
  Repinta por sección (`patch.js`): cada nodo se compara por su clave y su huella y sólo se reemplaza el que
  cambió, así que lo conservado mantiene su foco, su scroll y lo escrito.
- **El consumo.** `#view/usage-view` es el único lector del consumo en la vista: la sección `usage` (series,
  totales, finales, pausas y la matriz rol × modelo) y `/api/usage` (lo mismo filtrado, con cada ejecución y sus
  ficheros) salen del registro de consumo, `activePauses`, los code-runs, los registros de bloque y el árbol.
- **El frontend.** `assets/view/`: CSS y JS de navegador sin compilación, concatenados por
  `uiBundle()` en una sola función. Ese mismo resultado lo sirve `nilo view` y lo incrusta `nilo view --export
  FILE`, un HTML autónomo con el modelo, la actividad y los ficheros, para compartir sin el repo.
- **Librerías de terceros.** GSAP es una dependencia npm fijada. `assets/view/vendor/` conserva
  `manifest.json` (versión, licencia, cabecera y sha256 de cada archivo) y `LICENSES.md`. `#view/vendor` lee
  los archivos instalados: el servidor sirve en `/vendor/` sólo lo del manifiesto y comprobado contra su sha256;
  `--export` incrusta GSAP y `verify:package` comprueba las huellas, las cabeceras y los avisos distribuidos.
- **El movimiento.** `motion.js` es la única capa que llama a GSAP, con las duraciones y curvas de los tokens
  (`--motion-*`): sin GSAP, con «reducir movimiento» o con la pestaña oculta no crea animaciones y deja el estado
  final. Las vistas sólo declaran qué es cada cosa (`data-count-key`, `data-bar-key`, `data-state-key`,
  `data-pulse-key`, `data-tilt`, `data-depth`) y `micro.js` y `depth.js` animan lo que entró al repintar desde su
  valor anterior.
- **Enterarse de los cambios.** `#view/watch` (`watchState`) es el único que observa el estado, para la página y para
  `nilo top`. En Linux pone un vigilante por carpeta (`#core/watch-folders`), porque el recursivo de Node pone uno por
  fichero y calla los que no caben; si el sistema no deja vigilar, al arrancar o después, compara el estado cada 5 segundos
  y lo dice. El servidor escucha antes de construir el primer modelo, y un error al construirlo se ve en la página.
- **El flujo la ofrece.** `.Nilo/runtime/view.json` registra la URL, la raíz y el pid de la vista abierta.
  `openView` (`#runtime/view-registry`) la da sólo si es de esta raíz y su proceso vive: con ella, el siguiente
  `nilo view` reutiliza el servidor y `next` trae `view.url`. `#view/launch` es dueño de su ciclo de vida: `nilo view`
  la deja sirviendo en un proceso propio y vuelve con la URL, `--stop` lo termina y quita el registro. El adaptador pide ofrecerla una vez por sesión; la
  guía es `nilo guide view`.
- **Actuar.** Leer es `GET` y no cambia nada. Lo que cambia algo entra sólo por `/api/act/` (`#view/actions`): una lista
  cerrada de acciones que llaman a la misma función que su comando, con `POST` de JSON, el `Origin` de la propia página y
  un navegador autorizado (`#autonomy/browsers`). Autorizarlo pide un código de un solo uso que sólo sale en una terminal
  con una persona (`nilo view:allow`); desde ahí presenta una cookie que la página no puede leer y una clave guardada
  para esa dirección, porque la cookie la reciben todos los puertos del equipo. El permiso es de la página de un proyecto,
  se guarda en la carpeta de Nilo del equipo (sólo huellas) y se quita con `nilo view:revoke`. Evita que otra web, otro
  usuario o un agente encerrado conteste por el propietario; no a un agente sin encierro que se lo proponga, que corre con
  su mismo usuario. Sin permiso, la página enseña cada acción como su comando; la copia exportada nunca actúa.
- **Decidir (IW4, 1.8.0).** «Ajustes» y el botón de pausar de «Trabajo» son más acciones de esa lista: frentes, autonomía,
  reanudación, inspección, chat y cuentas. Cada una deja lo mismo que su comando (`test/view-settings.test.mjs` los
  compara) y dice antes a qué afecta; las que mueven a otros proyectos lo preguntan con `preview`, que no cambia nada. Cómo
  están esos ajustes (`#view/settings`) es de la máquina, así que no va en el modelo de la vista: sólo lo recibe un navegador
  autorizado, con los otros proyectos por su nombre. Quien decide es ese navegador, no el programa que dejó abierta la
  página. Publicar, conectar una cuenta y dejar leer secretos siguen en la terminal.
- **Conectar el chat (CV1, 1.8.0).** Es el recorrido de `nilo chat:connect`, `connectChannel`, con otra cara: habla con un
  `ui`, y `ConnectSession` (`#chat/connect-session`) es uno cuyas preguntas esperan a la página. Ella pinta lo que declara el
  canal, así que uno nuevo aparece solo. Vive en la memoria de quien sirve la página: lo que se contesta va en el cuerpo de la
  petición y no se devuelve, y cancelar, cerrar la página (deja de preguntar cómo va) o que caduque el código no dejan nada.
- **Canales que reciben (WB1, 1.8.0).** Un canal pregunta (`receive`) o recibe (`door`). La puerta (`#chat/door`) la abre quien
  escucha, sólo en 127.0.0.1, y sólo atiende a quien va a esa dirección o a la que el propietario declaró; llegar desde fuera,
  y quién llega, lo pone él delante. Quién es lo comprueba el canal: la página propia (`webchat`) usa los mismos navegadores
  autorizados que la vista (`#autonomy/browsers`), con su propia lista, y no sirve un mensaje sin ellos.
- **WhatsApp, en pruebas (WA1, 1.8.0).** Usa la misma puerta y sólo atiende avisos con la firma de la aplicación del
  propietario, comparada en tiempo constante; el id de cada mensaje evita atenderlo dos veces, y si no se pudo guardar se
  falla para que Meta lo repita. `trial` lo deja fuera de toda lista hasta que alguien lo recorra con un número real.
- **Windows trabaja dentro de WSL (CH6, 1.8.0).** El turno es de Windows (cola, latido, final) y su trabajo corre en Linux:
  `#chat/wsl` arranca `wsl-turn.mjs`, del mismo Nilo, que llama a `workTurn` con el encierro de siempre. Los dos lados
  comparten `NILO_HOME`, cuyos candados son del sistema de ficheros y no de un proceso; las rutas guardadas son las de Windows
  y `#core/host-paths` las traduce. La sesión de la CLI vive donde empezó (`place`).
- **Lo que el encierro no cierra tapando carpetas (CH6, 1.8.0).** Una máquina virtual habla con su anfitrión por `AF_VSOCK`,
  que no es red ni carpeta: en WSL, Windows sirve por ahí el disco entero. `#chat/wall-filter` lo niega en el núcleo, en
  cualquier Linux.

## Garantías y no garantías

Nilo garantiza contratos y verificaciones sólo cuando se cumplen sus precondiciones: rutas dentro de raíz autorizada, reservas disjuntas entre units vivas, un juez que no entregó lo que juzga (el auditor con riesgo alto; si no, la aceptación que corre Nilo), y evidencia no alterada. La trazabilidad de una unit es su commit, el registro de la auditoría de su bloque y sus hallazgos. No garantiza que un comando corra aislado en el host, que un token sea seguro después de exponerse, ni que una copia local modificada sea auténtica.

**El modelo de amenaza de `.Nilo/` (21.1.0, #95).** El gate de escritura ve Edit, Write y NotebookEdit y niega lo que sólo cambia la CLI. Lo que llega por Bash u otro proceso no lo ve: lo detecta la lectura, porque el almacén de trabajo y el de instantáneas llevan su diario, los objetos y las instantáneas se verifican contra su nombre y los hooks instalados se comparan con los que genera Nilo. Eso hace visible el atajo. No resiste a un falsificador deliberado con el mismo usuario del sistema: la CLI corre como el agente, así que quien reescribe a la vez el estado y su diario, o los hooks y el CLI, no se distingue de Nilo. Una firma tendría su clave al alcance del mismo usuario y sería una garantía falsa. La barrera dura (otro usuario, el sandbox del host, permisos que el agente no puede cambiar) es del host.

La operación correcta consiste en declarar esos límites, detenerse cuando no se pueden verificar y conservar evidencia para una decisión humana posterior.
