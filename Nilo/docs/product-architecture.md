# Arquitectura del producto Nilo

Nilo es un CLI portable de gobernanza de trabajo. Se instala como `nilo-cli`, monta estado local bajo `.Nilo/` y aplica contratos a units, reservas de rutas, pruebas, auditoría y commits. No es un agente autónomo, un sistema de publicación ni una fuente de autoridad fuera del proyecto indicado.

## Límites fundamentales

El repositorio productor crea un tarball. El consumidor instala ese artefacto y lo usa localmente. No existe una ruta integrada desde una instalación hacia el origen del producto, ni se distribuyen remotos, identidad, credenciales o automatizaciones del productor. Quien controla su disco puede modificar una copia local; esa modificación no se vuelve un release ni altera el origen.

El único estado de Nilo instalado en un proyecto es `.Nilo/`. Los documentos humanos no se sobrescriben: el montaje sólo crea lo que falta y conserva documentos existentes. Las instrucciones generadas para agentes apuntan a ese estado, no crean documentación paralela.

## Dominios de código

El código se separa por dominios bajo `src/`. Las importaciones internas usan el mapa de `package.json`; la prueba arquitectónica prohíbe módulos planos, ciclos y dependencias hacia CLI desde otros dominios.

| Dominio | Responsabilidad |
|---|---|
| `core` | Rutas, archivos, JSON, hashes y utilidades sin dependencia de dominio. |
| `cli` | Parseo de argumentos y presentación; coordina, no es dependencia interna. |
| `install` | Planes de montaje, setup, upgrade, backup, rollback y desinstalación segura. |
| `knowledge` | Descubrimiento, importación, confianza, contexto y conocimiento compartido. |
| `work` | Units y sus estados, árbol y fases, claims, reservas, lote lanzable, historia, handoff y plan de trabajo. |
| `agents` | Perfiles de rol, sesiones, delegaciones, briefs, hooks, skills y conectores aprobados. |
| `execution` | Carril de ejecución (host o Docker), flujo developer–auditor–debugger y auditoría por bloque. |
| `quality` | Validaciones del proyecto, las que pide el riesgo en una auditoría y el candidato de una unit. |
| `governance` | Hallazgos, evidencia, seguridad y perfil del propietario. |
| `runtime` | Logs, uso, métricas y storage. El feedback no se guarda aquí: va por issue. |
| `validation` | Doctor, integridad del proyecto, filesystem y payload distribuible. |
| `ui` | Estado para consumidor y dashboard local. |

## Invariantes con un solo dueño

Estas preguntas del dominio se respondían en varios módulos, cada uno con su fuente y su regla. Cada issue corregía la respuesta de uno de ellos y el siguiente aparecía en otro. Desde 5.18.0 cada pregunta tiene un módulo dueño y una prueba de familia, que recorre los casos de los issues del área y otros que ningún issue reportó. Un arreglo futuro en estas áreas empieza por ese módulo y añade la fila a esa prueba: una copia local de la regla en otro módulo es el defecto que estas pruebas existen para detectar.

9.0.0 retiró la certificación, el Quality Plan firmado y la atribución del candidato por instantes; sus dueños (`certification`, `certification-scope`, `foreign-work`) y sus matrices se fueron con ellos. Las preguntas que quedan, y las que trajo el trabajo en paralelo:

| Pregunta | Módulo dueño | Prueba de familia | Issues |
|---|---|---|---|
| ¿En qué estado está una unit y quién la mueve desde él? | `src/work/unit-states.mjs` (`UNIT_STATUSES`, `claimRule`, `requiresAudit`) | `test/state-reachability.test.mjs` | #62 |
| ¿De quién es una ruta y quién puede escribirla? | `src/work/reservations.mjs` (`writeDecision`, `liveReservations`, `reservedChanges`) | `test/reservations.test.mjs` | #64, #65, #71, #84 |
| ¿Qué se puede lanzar a la vez? | `src/work/launch.mjs` (`launchBatch`) | `test/launch.test.mjs` | — |
| ¿Qué fase de una initiative está abierta? | `src/work/work-plan.mjs` (`phaseGate`, `singleUnitBlocks`) | `test/phase-order.test.mjs` y `test/tree-standard.test.mjs` | — |
| ¿Dónde corren las pruebas? | `src/execution/isolation.mjs` (`projectIsolation`, `executionLane`) | `test/host-lane.test.mjs` | #42 |
| ¿Están instaladas las dependencias que declara el lockfile? | `src/execution/dependency-drift.mjs` | `test/dependency-drift.test.mjs` | — |
| ¿Qué corre una auditoría además de la aceptación? | `src/quality/audit-validations.mjs` (`auditCategories`, `auditValidationPlan`) | `test/block-audit.test.mjs` | — |
| ¿Cómo se audita y commitea un bloque? | `src/work/blocks.mjs` (sus units) y `src/execution/block-audit.mjs` (`blockAuditState`, `auditBlock`) | `test/block-audit.test.mjs` | #84 |
| ¿Cuándo entra el debugger y cuántas veces? | `src/execution/code-run.mjs` (`openDebuggingTask`, `MAX_DEBUG_SESSIONS`) | `test/debugger-on-demand.test.mjs` | — |
| ¿Qué puede escribir `runner.user` dentro del contenedor? | `src/execution/execution.mjs` (`containerMounts`, `mountArgs`) | `test/docker-integration.test.mjs` | #42, #45, #47, #48, #49, #53 |
| ¿Desde dónde corre una validación? | `src/execution/operation-cwd.mjs` (`resolveOperationCwd`) | `test/validation-cwd.test.mjs` | #29, #58 |
| ¿Qué flags acepta un comando? | `src/cli/cli.mjs` (`usageEntries` y `parseArgs`) | `test/cli-surface.test.mjs` | #32 |
| ¿Qué prueba la evidencia que fija un finding? | `src/governance/findings.mjs` (`pinFile` al fijar, `pinnedContent` al verificar, `lostEvidence` para atestar) y `src/governance/evidence-attestation.mjs` (el registro del auditor) | `test/findings-durability.test.mjs` | #63, #66 |
| ¿Quién mueve la fase de una unit con run abierto? | `src/execution/code-run-status.mjs` (`unitStatusForRunState` al reconciliar, `runContradiction` antes de que un escritor fuera del run la mueva) | `test/run-owned-transitions.test.mjs` | #68, #69 |
| ¿Qué es cada campo de una unit y quién lo cambia? | `src/work/unit-fields.mjs` (`UNIT_FIELDS`: una clase por propiedad del schema, `identity`, `contract`, `planning`, `placement`, `runtime` o `legacy`) | `test/unit-fields.test.mjs` | #70, #85 |
| ¿Cómo cambia y se retira una unit existente? | `src/work/work-update.mjs` (`work:update`: la regla de cada clase, constancia única en `changes[]`, cierre del run abierto si cambia el contrato) y `src/work/work-remove.mjs` (`work:remove`: estado `REMOVED`, referencias abiertas), y `decidesContract` en `failure-taxonomy.mjs` para cuándo `next` lo propone | `test/work-update.test.mjs`, `test/work-update-dependencies.test.mjs` y `test/work-remove.test.mjs` | #70, #85 |
| ¿Qué servicios tiene un ecosistema y cómo se llaman? | `src/knowledge/ecosystem.mjs` (`ecosystemProjectRoots`, `ecosystemServices`, `serviceId`) | `test/ecosystem-services.test.mjs` | — |
| ¿Si una dependencia de una unit la sigue reteniendo? | `src/work/dependency-graph.mjs` (`dependencyResolver`: units y peticiones; dentro de un bloque de código, la entrega) | `test/requests.test.mjs`, `test/work-update-dependencies.test.mjs` y `test/block-dependencies.test.mjs` | #85 |
| ¿En qué está una petición entre servicios y quién la mueve? | `src/work/requests.mjs` (ciclo de vida), `src/work/request-store.mjs` (buzón y su escritor), `src/work/request-graph.mjs` (esperas entre servicios) | `test/requests.test.mjs` | — |
| ¿Cuándo se despierta a otro servicio? | `src/agents/wake.mjs` (`processWakes`) y `src/agents/wake-state.mjs` (la cadena de despertares) | `test/wake.test.mjs` | — |
| ¿Sobre qué proyecto trabaja un comando o un hook? | `src/core/paths.mjs` (`containingProject`), `src/cli/cli.mjs` (`commandProject`: la resolución única antes de despachar) y las plantillas de hooks (la raíz de su instalación) | `test/project-resolution.test.mjs` y `test/hook-project.test.mjs` | — |
| ¿Cómo se llama una sesión que Nilo abre y cuáles hay? | `src/agents/relay-state.mjs` (`sessionName`, `sessionService`), `src/agents/host-cli.mjs` (`launch`, el único que nombra) y `src/agents/sessions.mjs` (`agents:sessions`) | `test/session-names.test.mjs` y `test/agents-sessions.test.mjs` | — |
| ¿Quién escribe el almacén de trabajo y qué cambió por fuera? | `src/work/unit-storage.mjs` (`writeUnit`, `writeTree`: único escritor) y `src/work/store-journal.mjs` (el diario y `WORK-STORE-OUT-OF-BAND`) | `test/work-store-journal.test.mjs` | #85 |
| ¿Esta ruta es de este proyecto? | `src/core/project-boundary.mjs` (`outsideProject`, `writeOutsideProblem`: la raíz y los repos anidados) y `unitWriteOutsideProblem` en `src/work/work-items.mjs` | `test/project-boundary.test.mjs` | #86 |
| ¿Qué control de versiones tiene el proyecto y desde qué raíz mide? | `scm.provider` de `.Nilo/config.json`, leído sólo por `src/core/scm.mjs` (`scmFor`); `src/core/git.mjs` (`assertRepositoryRoot`) con git; `init`, `mount`, `docs:ensure` y `setup` lo deciden con `resolveInstallTarget` | `test/scm.test.mjs`, `test/scm-contract.test.mjs`, `test/scm-install.test.mjs`, `test/repository-root.test.mjs` | #74, #87 |

- **Estado de la unit:** los estados son `READY`, `IN_PROGRESS`, `AWAITING_AUDIT`, `AWAITING_SECURITY_RETEST`, `BLOCKED`, `DONE` y, desde 10.0.0, `REMOVED`: una unit retirada está cerrada pero no satisface a quien depende de ella, y cada lector pregunta por lo que significa (`isClosed`, `satisfiesDependency`, `isDelivered`), no por el literal. Pasa por un auditor independiente toda unit de código y toda unit de riesgo `high` o mayor (`requiresAudit`); las demás llegan a `DONE` con su entrega. Desde cada estado abierto hay un rol que puede continuar, y siguiendo sólo a `next` toda combinación llega a `DONE` o a una pregunta del propietario.
- **Reserva:** el write-set de una unit es una reserva, no una jaula. La reserva es el write-set más sus extensiones, y está viva mientras la unit no está en `DONE` y tiene un claim de escritura vivo o ya entregó. Lo que cambió una unit es lo que su reserva cubre y difiere de la base de su candidato, commiteado o no: con reservas disjuntas el dueño de cada ruta se sabe sin medirlo.
- **Lote:** el lote es de la initiative en foco y de su fase abierta. Entran sus units `READY` sin claim con las dependencias cumplidas (en `DONE` o, dentro de su bloque, entregadas), sin pregunta pendiente y cuyo write-set no pisa una reserva viva ni la de otra unit ya elegida; la elección es voraz en orden del árbol. Lo que espera lleva su motivo (`depends_on`, `human-gate`, `reservation`, `block-single`, `write-outside-project`).
- **Carril:** `execution.isolation` es la única fuente, `host` por defecto. `nilo isolation docker --apply` es la decisión del propietario de aislar, y sólo entonces se configura y aprovisiona el runner.
- **Ayuda y parser:** la sintaxis de un comando es su línea de uso más las líneas de continuación que sólo traen flags. `checkCliCommand`, y con él cada comando que emite `next`, se valida contra eso. Un flag que el parser acepta sin estar en ningún uso figura, con su motivo, en la lista de la prueba. Un comando retirado responde con la versión que lo retiró y su reemplazo.
- **Evidencia perdida:** lo fijado antes de 5.20.1 no tiene copia. Si su contenido ya no existe, el auditor independiente de la unit lo atesta con su motivo (`finding:attest-evidence`), y la verificación lo da como aviso que lo nombra, no como verificado. Una copia alterada no es una pérdida y no se atesta (#66).
- **Evidencia de un finding:** lo que prueba es el contenido fijado, no la ruta. Al fijarlo se guarda una copia en `.Nilo/runtime/finding-evidence/<sha256>`, y la verificación lo recupera del candidato (el objeto de git o la instantánea), de su ruta o de esa copia. Una ruta cambiada con la copia intacta es un aviso; una copia alterada es un error.
- **Control de versiones:** lo declara `scm.provider` (12.1.0, #87) y el flujo no llama a git: pide al proveedor del proyecto (`scmFor`) el candidato, lo cambiado desde una base, la historia, el contenido en una revisión y el acto de congelar.
  - **`git`:** un proyecto es la raíz de su repositorio. Las rutas de `status` y `diff` son relativas a la raíz del repositorio y cubren el repositorio entero, así que un `.Nilo` dentro de otro repositorio falla con `NILO_REPOSITORY_ROOT_REQUIRED`, que nombra la raíz real y las salidas. Un worktree vinculado es la raíz de su propio árbol. Sin repositorio, lo que mide, compara o congela falla con `SCM-REPOSITORY-MISSING` en vez de medir nada en silencio.
  - **`none`:** instantáneas de Nilo en `.Nilo/scm/`. Una instantánea es un manifiesto con el sha256 de cada fichero, su padre y su mensaje; su id es el sha256 de ese cuerpo y hace de commit, y `HEAD` nombra la cabeza. Congelar (`scm:commit`, el PASS de un bloque, un flash) crea una nueva con sólo esas rutas como están, y guarda su contenido; la base guarda hashes, no ficheros. Se mide lo que hay bajo la raíz salvo los directorios generados (la misma lista que el índice) y los repos anidados, así que una raíz de ecosistema con sus servicios dentro sólo mide lo suyo. Dentro de un repositorio padre no se le pregunta nada a git.
  - `init` lo decide: el que se pide con `--scm`, o git si la raíz es la de un repositorio y `none` si no hay ninguno. `scm:use` lo cambia después; pasar a `none` toma la base dejando fuera lo que reservan las units en marcha, que cuenta como cambio suyo.

## El árbol de trabajo

Una unit define objetivo, alcance de lectura/escritura, riesgo, aceptación y pruebas. Para unidades de código, el contrato incluye además no objetivos, guía de implementación y límites explícitos. El planner debe completar ese contrato antes de persistirlo, y antes de fijar un write-set lee el código que la unit toca.

Toda unit vive en una posición del árbol y el planner la declara al crearla: Initiative (espacio de trabajo durable) → Fase (etapa del trabajo) → Bloque (units que corren en paralelo y se auditan juntas) → Unit. Sólo la initiative lleva nombre, un slug que dice qué es (`creacion-componente-btnSubmint`), único entre activas y archivadas. Nilo numera fases, bloques y units por initiative desde `000` (`P-000/B-009/U-000`), secuenciales en toda la initiative y sin reutilizar nunca un número, y la referencia de una unit es `<initiative>/U-000`. `work:add` recibe la ubicación completa —por nivel, el número de un nodo existente o uno nuevo con lo que lo define— y rechaza la ubicación omitida o un id que Nilo no asignó. `work:update` con `placement` reubica lo existente y `work:placement` lista lo que falta. Hasta 8.1.0 había un nivel de sesión entre fase y bloque; una ubicación que la nombra falla con `UNIT-PLACEMENT-SESSION-RETIRED`, y `upgrade` aplana los árboles que la tenían sin cambiar los números de bloques y units.

`work:add --initiative` registra la initiative en `work-plan.json` y en su `initiative.json`. El árbol se reescribe con `work:plan:write`, cuyo archivo de entrada es siempre un manifiesto `work-plan` 2.0.0 completo con `initiatives[]` inline; el comando materializa los `initiative.json` y deja el manifiesto 3.0.0 con sólo sus ids. `work:add --from FILE` lee la unit entera de un JSON y la valida de una vez: devuelve todos los errores juntos (`WORK-ADD-INVALID`), cada uno con su campo y un ejemplo. `--dry-run` recorre las mismas validaciones y no escribe.

**El CRUD de units (10.0.0).** Crear, leer, cambiar y retirar una unit son cuatro comandos, y sólo los de escritura exigen la autoridad de planner sobre su initiative (claim `planner` vivo, delegación `DISPATCHED` y contexto de planificación igual a la initiative):

- `work:add --from FILE` la crea y guarda quién lo hizo en `created_by` (agente, delegación, initiative).
- `work:show --id ID` la da entera y lo que la rodea: ubicación, dependencias con su estado, dependientes, run, claim, reserva y su registro de cambios. Es de lectura, para cualquier rol, y lee igual una unit viva, archivada o retirada.
- `work:update --id ID --from FILE --reason TEXT` cambia los campos que trae el fichero. La clase de cada campo (`unit-fields`) decide: `identity` y `runtime` se rechazan (`WORK-UPDATE-FIELD`); `contract` conserva el juicio de la enmienda y cierra el run abierto; `planning` incluye riesgo, perfil, `depends_on`, rol, entregable y seguridad; `placement` reubica con la forma de `work:add --from` y valida el árbol de origen y el de destino. Una dependencia nueva existe, no es la propia unit ni una `REMOVED`, no cierra un ciclo y no vive en una fase posterior; añadir a una unit en curso una que no se cumple (ni en `DONE` ni, dentro de su bloque, entregada) se rechaza. Todo cambio deja una sola constancia en `changes[]`: campos, valores anteriores, hashes, razón, planner, estado y run.
- `work:remove --id ID --reason TEXT` retira una unit que no entregó: pasa a `REMOVED` con la constancia `removal`, sale del árbol, su run abierto se cierra `FAILED` y se conserva en el historial con su evidencia. Lo entregado no se retira (`WORK-REMOVE-DELIVERED`), y una referencia abierta —un dependiente, un hallazgo, una pregunta del Human-Gate, un claim o una delegación— lo impide (`WORK-REMOVE-REFERENCED`), con cada referencia y su remedio. No se borra en cascada.

`work:amend`, `work:risk`, `work:profile` y `work:place` se retiraron en 10.0.0 por `work:update`, y `work:plan:status` sin reemplazo: el estado de una unit lo mueven su run, sus claims y su historia.

**El almacén sólo cambia por sus comandos.** `unit-storage` es el único escritor de units y árboles, y cada escritura deja en el diario `.Nilo/work/journal/<initiative>.jsonl` su sha256, el comando y el actor. `work:verify`, `validate` y `next` comparan cada fichero con su última entrada: una diferencia, un fichero sin entrada o uno que falta es `WORK-STORE-OUT-OF-BAND`, y `next` lo da primero con el remedio (restaurarlo con git o repetir el cambio con su comando). `work:index:rebuild` no reestampa mientras haya diferencias, y el gate de escritura niega Edit y Write sobre `.Nilo/work/queue`, `.Nilo/work/history` y `.Nilo/work/journal`; los `--from` se redactan en `.Nilo/runtime/planning/`. El diario no se firma: su objetivo es que el atajo no pase inadvertido.

El árbol tiene un estándar que el código hace cumplir, con un solo validador (`initiativeTreeErrors`, `src/work/unit-placement.mjs`) que usan todos los escritores —`work:add`, `work:update`, `work:remove`, `work:plan:write`, `work:reconcile`— y toda lectura del plan, y que devuelve todos los incumplimientos a la vez:

- **Fases como etapas** (`src/work/phase-kinds.mjs`): `exploracion`, `planeacion`, `diseno`, `desarrollo`, `verificacion` y `entrega`, cada una con su propósito, sus roles y los tipos de unit que admite. Una unit que no encaja falla con `PHASE-KIND-MISMATCH`, que nombra la fase donde cabe o cómo abrirla. Sólo `desarrollo` admite `kind: "code"`, así que sólo ella toca producto.
- **Las fases se abren en orden** (`phaseGate`): la fase abierta de una initiative es la primera, por número, con una unit que no está en `DONE`. `claim` rechaza abrir una unit `READY` de una fase posterior (`WORK-PHASE-NOT-OPEN`) y `next` y el lote leen la misma regla. Lo que ya está abierto sigue.
- **Sin topes, pero sin bloques de una unit:** ningún nivel tiene un máximo. Un bloque existe para correr units en paralelo y auditarlas juntas, así que un árbol escrito entero rechaza un bloque de una sola unit (`WORK-TREE-BLOCK-SINGLE`, que nombra a qué bloque sumarla o qué completar). `work:add` y `work:update` hacen crecer el árbol de a una unit; `next` no lanza un bloque de una unit y, si no queda otra cosa, delega al planner para completarlo.
- **Árbol anterior al estándar:** el upgrade renumera los árboles de 6.x y deja sus fases sin tipo, marcadas con `restructure_required`. Sus units se leen y se trabajan, pero el árbol no admite units nuevas hasta que `work:plan:write` lo reescriba tipado.

`work:reconcile` inspecciona la cola, el manifiesto, cada árbol y el índice; su preview no escribe y `--apply` sólo completa datos recuperables. `work:verify` exige igualdad persistida exacta. Al llegar una unit a `DONE`, Nilo sincroniza los padres, archiva la unit y regenera las vistas automáticamente.

Una unit que declara una integración externa enlaza contratos inmutables bajo `.Nilo/knowledge/external-contracts/`. Cada referencia nombra el servicio, el contrato observado y los aspectos consumidos. La validación vuelve a leer las rutas observadas, así que una unit con contrato ajeno, incompleto o mutado falla cerrada. La evidencia fija una revisión observada; no asegura que el proveedor no cambie después.

## Peticiones entre servicios de un ecosistema

En modo ecosystem un servicio no construye en el repo de otro: se lo pide (10.1.0), y desde 11.0.0 es la única vía. Antes, lo único representable era una unit de A con rutas de B en su `write_set`, y entonces decidía A lo que se hacía en B, fuera de los claims, el diario y las auditorías de B.

- **Servicios.** `#knowledge/ecosystem` enumera los proyectos con `.Nilo/config.json` bajo `ecosystem_root`, una sola vez para `storage`, la reconciliación de conocimiento y las peticiones. El id de un servicio es su `project.name` en minúsculas con la forma de `LOWER_ID`; dos iguales son `ECOSYSTEM-SERVICE-DUPLICATE`. Admite peticiones con Nilo 10.1.0 o posterior.
- **El buzón.** Una petición vive en el servicio que la atiende, `.Nilo/requests/inbox/REQ-….json`, y ésa es la única fuente de verdad de su estado. El emisor guarda sólo la referencia (`outbox/`) y lee el estado del destino. La procedencia (servicio, unit que la espera, sesión, agente con claim vivo) la pone Nilo, no el fichero, y el texto se normaliza como dato no confiable. Como el almacén de trabajo, el buzón tiene diario y sólo cambia con `request:*`: lo editado a mano es `REQUEST-STORE-OUT-OF-BAND` y el gate de escritura niega `.Nilo/requests/`.
- **Ciclo de vida.** `SENT` → `ACCEPTED` (el destino liga units que creó su planner) → `COMPLETED` (con esas units en `DONE` y evidencia que existe en su repo), o `REJECTED` por el destino, o `CANCELLED` por el emisor mientras no esté completada. Quién actúa lo dice dónde corre el comando.
- **Esperas.** `depends_on` admite `request:SERVICIO/REQ-…` (schema de unit 1.5.0). `dependencyResolver` la lee en el buzón del destino: `COMPLETED` la satisface; `REJECTED` y `CANCELLED` no la satisfarán nunca y son `REQUEST-REJECTED` en `next`, con el paso del planner. `request-graph` recorre las esperas entre servicios —una unit espera sus dependencias y las peticiones que envió; una petición abierta, las units que la atienden— y rechaza la que cerraría un ciclo (`REQUEST-WAIT-CYCLE`). `requests.max_hops` acota cuántas peticiones encadena una petición.
- **Despertar.** El modo de permisos de una sesión sólo llega a un hook, así que lo hace el hook PostToolUse(Bash) que sigue a `request:send`, `complete`, `reject` o `cancel`: abre el orchestrator de la otra parte con `claude --bg` en su raíz y ese modo, nunca uno más alto. No despierta con la autonomía apagada, una sesión viva o el propietario presente, ni para una respuesta que nadie espera. Una sesión despierta por servicio y `requests.max_awake` por ecosistema, en la cadena `<autoridad>/.Nilo/requests/wakes.jsonl`. La sesión despertada se llama `nilo-<servicio>-peticiones` (por su servicio y su papel, porque absorbe las peticiones siguientes) y su primer mensaje nombra emisor, destino y `request:show`. Recibe la petición con ese mensaje, por el id que lleva, dentro de `<datos-no-confiables>` (12.2.0): hasta 12.1.0 la recibía en SessionStart buscando la entrada del despertar, que se escribe después de lanzar. SessionStart la reconoce por `session_title`, el nombre con que se lanzó, y no la trata como el propietario que vuelve (no toma sus mensajes retenidos ni detiene el relevo). Su primer prompt no cuenta como presencia del propietario y `next` le da el paso de la petición antes de abrir una unit nueva. `nilo agents:sessions` lista las sesiones que Nilo abrió en todo el ecosistema con su servicio, ruta, peticiones y si siguen vivas.

- **Una unit sólo escribe en su repo (11.0.0).** `#core/project-boundary` es el único dueño de «esta ruta es de este proyecto»: fuera queda lo que sale de la raíz (relativo con `..` o absoluto) y lo que cae en un repo anidado bajo ella —el primer directorio con `.git` o `.Nilo/config.json` entre la ruta y la raíz—, porque los proyectos se anidan (#86). `work:add`, `work:update` y `flash:brief` rechazan escribir fuera (`WRITE-OUTSIDE-PROJECT`, con el servicio dueño y el remedio `request:send`); el write-gate lo deniega antes de toda regla de reservas y nunca lo suma a una reserva; el runner no monta un hermano con escritura (`DOCKER-EXTRA-MOUNT-WRITE-OUTSIDE-PROJECT`), y el Quality Plan mide sólo el diff del proyecto (`--diff-project` se retiró). Leer el ecosistema sigue permitido: `read_set` y mounts `read-only`. Una unit 10.x que escribe fuera se lee, pero no se reclama ni se lanza: `next` la lleva al planner (`UNIT-WRITES-OUTSIDE-PROJECT`), y `upgrade` la lista y deja los mounts del runner en sólo lectura.
- **Esperar sin que nadie avise (12.0.0).** Despertar sólo abre una sesión que no existe; una viva quedaba `ABSORBED` y sólo veía la respuesta en un `next` que una sesión parada no pide. `nilo request:wait` bloquea como la salida de un comando hasta que hay algo para el servicio —una petición recibida sin atender, o una enviada resuelta que espera una unit sin empezar, con el mismo `dependencyResolver` de `next`— o vence su plazo (`READY` o `TIMEOUT`, siempre código 0). Mira el estado, no los cambios, y sondea el buzón cada 3 s (`fs.watch` no es fiable en OneDrive ni en Windows). El paso «Esperar» de `next` es esa espera y `next.requests.wait` dice cómo armarla: en Claude Code en segundo plano, que avisa al volver y deja el turno sin empujar; en Codex en primer plano con el plazo de su terminal, y se rearma.
- **Sobre qué proyecto trabaja un comando (12.2.0).** La instalación que contiene `--project` (por defecto el cwd): el primer directorio, hacia arriba, con `.Nilo/config.json` (`containingProject`); un `.git` sin Nilo corta la búsqueda. El CLI la resuelve una vez antes de despachar, salvo en los comandos que instalan, y fuera de toda instalación un comando que trata del proyecto falla con `NILO-NOT-INSTALLED` sin escribir nada. Los hooks trabajan sobre la instalación de la sesión, la del propio hook, no sobre el cwd que Claude Code les manda, que sigue a cada `cd`. Así no aparecen `.Nilo/` en subcarpetas; los que dejaron versiones anteriores los retira `upgrade` si sólo tienen `runtime/`.
- **Proyectos del ecosistema.** Un proyecto no es una hoja: la lista incluye la raíz del ecosistema si es un proyecto y los servicios anidados dentro de otro (#86).

## Ciclo de una unit de código

El flujo developer–auditor–debugger es el mismo para toda unit de código, y el estado del run es la única autoridad sobre el estado de la unit mientras el ciclo esté abierto: `unitStatusForRunState` traduce uno en otro después de cada paso, y `claim` reconcilia con esa misma tabla antes de decidir quién puede continuar.

1. **Desarrollo en paralelo.** El orchestrator lanza el lote de `next`: varios developers trabajan a la vez en el mismo árbol, cada uno en su reserva. `code:run:start` abre el run y `code:run:try` deja al developer correr su aceptación por el carril de la unit antes de entregar. `code:run:develop` registra la entrega: lo que cambió dentro de su reserva, y por qué tocó cada extensión (`CODE-DELIVERY-EXTENSION-REASON-REQUIRED`). La unit queda en `AWAITING_AUDIT` y conserva su reserva hasta auditarse. Nadie commitea durante el trabajo: el índice de git es compartido.
2. **Auditoría por bloque.** El auditor entra cuando todas las units de código del bloque entregaron; una unit general no lo retiene. Un solo auditor, que no entregó ninguna parte, toma el bloque entero con un `claim_id` (`claim --block`) y lo juzga con `code:block:audit`, con checks etiquetados con su unit. Se validan todos antes de ejecutar nada. Corre la aceptación de cada unit y, una vez para el bloque, las validaciones que pide el riesgo (`unit` para todo salvo `docs`, `integration` desde `high`). Un auditor no puede reclamar ni recibir una unit de código sola (`CLAIM-AUDIT-BY-BLOCK`).

   **Dependencias dentro del bloque (12.3.0).** Una unit de código sólo llega a `DONE` con el PASS de su bloque, así que dentro del bloque una dependencia de código se cumple para su hermana de código con la entrega: su run espera auditoría (`satisfied: "delivered"` en `dependencyResolver`, que leen `claim`, el lote, `next`, `work:update` y `work:show`). Una cadena corta va en un solo bloque y se audita una vez. Entre bloques, con una unit general de por medio (cierra sin la auditoría del bloque) o para una petición que espera a sus units, la dependencia se cumple con `DONE`.
3. **FAIL.** Vuelve a su developer sólo la culpable, con hallazgos que la nombran. Las demás esperan sin gastar ronda, y la siguiente auditoría del bloque las vuelve a juzgar. Una dependencia que vuelve a desarrollo deja de cumplir para la hermana que aún no entregó nada; la que ya entregó construyó sobre ella y sigue, y se juzgan juntas. Cada unit tiene 3 FAIL de auditoría (`max_rounds`). Agotados, entra el debugger mientras le queden sesiones; si no, el run termina `FAILED` con un dossier de todas las auditorías y diagnósticos, y `next` lo lleva al planner: enmendar el contrato (`work:update`) o mantenerlo con `decision:record` y reabrir el ciclo con `code:run:start`.
4. **PASS.** Con todas las units en PASS, Nilo hace un commit por unit, en orden de dependencias (en el del árbol a igualdad), con lo que cubre su reserva (`git commit --only`) y su objetivo en el mensaje; cada PASS anota su `unit_commit` y la unit pasa a `DONE`. Si un hook de git rechaza el commit de una unit, esa vuelve a su developer como un FAIL con la salida del hook. Las que dependen de ella en el bloque no se commitean sin ella: quedan retenidas sin gastar ronda y se juzgan con su corrección. Las demás se cierran. Lo que impide commitear cualquier unit sin ser culpa de ninguna —git sin identidad— se comprueba antes: no se registra nada (`BLOCK-COMMIT-FAILED`) y se repite la auditoría. Una unit L5 `mitigation-retest` espera su retest (`AWAITING_SECURITY_RETEST`) antes de cerrarse.
5. **Suite del proyecto en rojo.** Si todas pasan su aceptación pero la suite del bloque falla, ninguna unit recibe un FAIL ni gasta ronda: la auditoría queda `BLOCKED` con la salida, el auditor suelta el bloque y `next` delega el debugger sobre el bloque. `code:block:diagnose` registra el diagnóstico y la culpable (una unit o `preexisting`), y la siguiente auditoría lo aplica; el veredicto sigue siendo del auditor.

Un diagnóstico de dependencias corre antes de cada comando de una unit (aceptación, `code:run:try`, validaciones): compara el lockfile más cercano con lo que el gestor registró como instalado. Si difieren y el comando falla, no se le imputa al candidato. En el bloque, la auditoría se detiene sin veredictos, rondas ni debugger hasta que la deriva desaparece, y el resultado nombra el comando de instalación del proyecto. Nilo nunca instala: reinstalar con developers en paralelo en el mismo árbol les rompe la ejecución.

**El debugger a demanda.** Developer, auditor u orchestrator lo piden sobre una unit en desarrollo, en auditoría o escalada, en cualquier fase, riesgo o bloque: `code:run:debug:open --id UNIT [--claim-id UUID] [--reason TEXT]`. Quien lo pide suelta su claim (el auditor, el del bloque entero), y la unit queda `BLOCKED` para que el debugger la reclame. `code:run:debug` exige un claim y una delegación `debugger` del mismo agente; no reutiliza ni acepta un claim de `developer` o `auditor`. La sesión no gasta ronda y vuelve a quien la pidió: al developer en la misma ronda, con el diagnóstico en su brief, o al auditor. Cada run tiene 2 sesiones (`MAX_DEBUG_SESSIONS`); abrir una tercera termina el run `FAILED` y lo lleva al planner.

**Clase de un fallo.** Cada FAIL o BLOCKED guarda una clase única con su origen y la evidencia que la sostiene. El arnés deriva `INFRASTRUCTURE` (un mount que falta, una deriva de dependencias, un runner que no puede ejecutar) y el auditor declara las semánticas: `SPEC_MISMATCH`, `AMBIGUOUS_REQUIREMENT`, `ARCHITECTURAL_CONFLICT` o `CROSS_MODULE_REGRESSION`. Las tres últimas escalan al planner sin gastar ronda. Que un fallo se repita no cambia su clase: lo que acota los intentos es el presupuesto.

La evidencia se exige en los dos sentidos. Un check en `FAIL` necesita cinco campos sustantivos, y uno en `PASS` necesita `observed` y `evidence`: pedir rigor sólo para reprobar es por donde entra un aprobado que nadie midió. Los `direct_tests` que trae la entrega los escribe el implementador y el arnés no los ejecuta —quedan marcados `verified_by_harness: false`—; cuando declaran el mismo comando que la unit acepta, la auditoría los contrasta con esa ejecución real.

**Hallazgos.** Un `DIRECT-CANDIDATE` abierto reprueba su unit hasta que el auditor del bloque lo verifica corregido con un check que lo nombra (`{"unit", "finding", "status", "observed", "evidence"}`); el PASS del bloque lo resuelve sobre el commit de la unit. Una unit general que el auditor juzga sola lo resuelve con `finding:resolve`: claim independiente vivo, candidato nuevo y evidencia nueva. Un `RELATED-FOLLOW-UP` conserva su hallazgo abierto en la unit fuente y enlaza una unit destino responsable; sin `--target-id` abre un seguimiento del bloque que `next` da al planner. Una categoría que pide el riesgo sin validación registrada tampoco detiene nada: abre un seguimiento del bloque, y el planner registra la validación (`quality:validation:add`) o crea la unit que la asume. Nilo no inventa comandos de prueba.

## Claims y autoridad temporal

Un `claim` pertenece a una unit existente y da autoridad temporal a un rol y
propietario concretos. `claim:planning` es distinto: reserva un contexto antes
de que exista una unit, por lo que su identificador `planning-<uuid>` no es un
ID de work-item. `release` sólo suelta un claim que sigue vigente y pertenece
al solicitante.

Un claim vive lo que vive el subagente que lo tomó. Al tomarlo, el hook
PostToolUse de `nilo claim` lo liga al `agent_id` del subagente (`claim:hook`), y
SubagentStop suelta los claims ligados a quien termina: su unit vuelve a su estado
anterior y la reserva sigue viva si la unit entregó, o se apaga si no, con sus
extensiones. El TTL de 4 h es sólo una red para quien muere sin que el hook lo
vea; un claim no se renueva.

La liberación valida primero la unit cuando el claim la representa y sólo
después archiva el claim en recovery. Un error de validación no puede revocar
autoridad ni crear un recibo de liberación. Un claim de planificación se libera
sin resolverlo como work-item. Quien reciba un error de `release` puede tratar
el claim como todavía activo, salvo que haya expirado por separado y haya sido
recuperado por el runtime.

## Human-Gate: lo que sólo decide el propietario

Lo único que Nilo pregunta al propietario es el Human-Gate de cada initiative
(`.Nilo/work/queue/<INITIATIVE>/human-gate.json`), y el Human-Gate es de la
planificación. Cada pregunta tiene la forma que acepta la herramienta de opción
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
el trabajo, la auditoría o el cierre). Sólo el planner las escribe, al planificar
o al decidir una escalación, y Nilo añade las de lo que él no puede hacer solo,
como instalar Docker con privilegios. Otro rol que intenta escribir una recibe
`HUMAN-GATE-PLANNER-ONLY` con su vía de escalación.

Quien trabaja una unit no pregunta al propietario: escala al planner por la vía
de su resultado. El developer, con `BLOCKED` y su motivo o, dentro de un ciclo de
código, con `code:run:escalate`; el auditor, con la clase del FAIL; el debugger,
cerrando la sesión sin arreglo con su diagnóstico. El planner decide con motivo
(`decision:record`) o pregunta, y sólo la unit afectada espera. Una unit `BLOCKED`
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

El perfil de un rol no es evidencia de que el proveedor haya lanzado el modelo
correcto. Cada `delegation:add` emite un `launch_contract` con los argumentos
que el launcher debe aplicar y una `thinking_policy`: `required` sólo cuando
el launcher puede materializar el esfuerzo, y `advisory` cuando no lo expone.
Claude puede usar perfiles nativos opt-in para resolver modelo y esfuerzo por
tipo de agente; Agent genérico conserva el modelo y trata el esfuerzo como
advisory. Codex usa parámetros explícitos en su llamada de lanzamiento. La operación, los límites y la recuperación de
perfiles se documentan en [Delegación de agentes y perfiles de
proveedor](agent-delegation.md).

Un solo planner investiga y planifica: lee el código que una unit toca, compara
las alternativas técnicas, enlaza los contratos externos y registra las
validaciones del proyecto antes de fijar el alcance. Hasta 8.1.0 eso lo hacía un
architect que no creaba units; el rol se retiró en 9.0.0 y toda entrada que
recibe un rol (`delegation:add`, `claim`, `history:record`, `decision:record`,
`brief`) rechaza `architect` con `ROLE-RETIRED`, que nombra al planner.

El tier de razonamiento no depende sólo del rol: una unit declara qué entrega
(`deliverable: code|report`) y eso, junto con su riesgo, puede subir el tier del
rol que la trabaje. Una unit `kind: code` no admite `deliverable: report`: una
unit de código se audita ejecutando su comando de aceptación y un informe no se
juzga ejecutando nada.

Los gates no trasladan el lenguaje interno del Harness a quien toma la
decisión. El prompt del planner explica cómo escribir una pregunta del
Human-Gate en palabras de todos los días, y el de cada otro rol, cómo escalarla.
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
  audita;
- `launch`: el lote lanzable, cada unit con su comando de delegación, y lo que
  espera con su motivo;
- `unowned`: rutas sin commitear fuera de toda reserva viva;
- el paso del orchestrator. Quien ejecuta un paso es parte del paso (`actor`):
  `next` recorre las units elegibles y devuelve el primer paso sin actor; una
  unit del lote lo convierte en lanzar el lote entero, y sólo cuando todo está
  con subagentes el paso nombra al que se espera.

Su tamaño y su tiempo son parte del contrato, porque se reinyecta en cada turno:
`NEXT_TIME_BUDGET_MS` es su presupuesto, y la prueba lo mide con 200 units en
curso. El estado del proyecto no vive en el contexto del agente —que se degrada
al crecer la sesión y se pierde al compactar—, así que reanclarlo cuesta un
comando y no depende de lo que el agente recuerde.

La integración de agente con Claude automatiza ese reanclaje y está activa por
defecto: `init` la instala, `upgrade` la activa en proyectos que no la tienen o
la tienen de otra versión, y `next` publica `AGENT-INTEGRATION-STALE` mientras
falte. `nilo agents:integration --apply` la reescribe (`agents:hooks:sync` es su
alias) y `--remove` la quita. Todo lo que escribe lleva rutas de esta máquina,
así que va a `.claude/settings.local.json`, que se añade al `.gitignore`. Una
statusline previa se guarda y `--remove` la restaura. Hace esto:

- Reinyecta la salida de `next` al abrir sesión —lo que incluye después de un
  `/clear`—, antes de compactar y cuando vuelve un subagente (PostToolUse de la
  herramienta Agent, el evento que llega a la sesión que lo lanzó). En los turnos
  intermedios sólo la reinyecta si el estado cambió: guarda por `session_id` una
  huella del `next` compacto sin lo que cambia con el reloj. Si `next` falla, pasa
  su presupuesto o no devuelve JSON, el hook inyecta la causa y lo dice, en vez de
  callar.
- Juzga cada escritura en el momento del edit (`nilo write:gate`) y nunca
  pregunta. El agente que trabaja una unit escribe en su reserva y, fuera de toda
  reserva viva, la extiende: la ruta se suma a su reserva por el `agent_id` del
  hook, y la entrega dice por qué. La reserva de otra unit se deniega nombrando la
  unit y su agente, y `forbidden_paths` sigue prohibido. Sin unit propia (el
  orchestrator) se escribe sólo fuera de las reservas vivas. También deniega el
  perfil del propietario (`OWNER.md` y su confirmación en `.Nilo/runtime`) y las
  vistas derivadas del plan. `next --write-path` y el `write_check` del MCP dan el
  mismo veredicto sin registrar nada.
- Autoriza los comandos de Nilo con una sola regla, `Bash(nilo:*)`, y quita en
  cada sync las reglas por comando de versiones anteriores. Un permiso no dice si
  el código está bien: lo dicen las pruebas y la auditoría. Cada comando vuelve a
  comprobar claim, delegación y alcance, y falla cerrado si algo falta.
- Cumple el límite de contexto (12.0.0): un hook ligero en PreToolUse, en toda
  herramienta, carga sólo la medida y deniega las del hilo principal al 30 %.
- Instala la statusline de Nilo (repintada cada 5 s, `refreshInterval`), registra
  el relevo autónomo (Stop, SessionStart y UserPromptSubmit) y el registro de
  subagentes vivos con sus métricas y la suelta de sus claims (SubagentStart,
  SubagentStop y SessionStart), registra `nilo mcp` en `.mcp.json` y lo
  pre-aprueba (`enabledMcpjsonServers`), sólo a él, y fija el env de los agentes.

Las reglas y los hooks que el propietario ya tenía se conservan, y un segundo
sync no acumula copias de sí mismo. Los hooks se describen una sola vez, con los
proveedores que los instalan (`hooksFor`).

Para Codex (12.0.0) escribe, desde ese mismo modelo, `.codex/hooks.json` con el
relevo (`relay:hook --host codex`) y el límite de contexto, que va al
`.gitignore` porque lleva rutas de esta máquina, y dos claves en
`.codex/config.toml` dentro de sus tablas, sin tocar lo ajeno:
`[features] default_mode_request_user_input = true` (la herramienta de preguntas
también fuera del modo plan) y `[shell_environment_policy.set] NILO_PROVIDER =
"codex"`. Claude Code recibe `NILO_PROVIDER=claude` en su env. Codex sólo carga
esos hooks en un proyecto de confianza y tras aprobarlos una vez en `/hooks`:
esa confianza es del propietario y la salida lo dice.

## Contexto real y relevo autónomo

Ningún hook recibe la ventana de contexto; la statusline sí. La de Nilo guarda
por sesión la ventana y el uso del último turno que le da Claude Code en
`.Nilo/runtime/context/session-<id>.json`. La traducción de esa entrada y el
render son de `src/agents/statusline.mjs`; la plantilla instalada sólo lee stdin
y lo importa del CLI. Pinta dos líneas: quién tiene el trabajo (los roles de los
subagentes vivos, o el `actor_role` de `next`), la initiative y la ruta
`P/B/U` de la unit, y el paso; y la barra de contexto (llena en el umbral del
relevo), los tokens consumidos por la sesión y sus subagentes (sumados del
transcript con el mismo sumador que las métricas, de forma incremental), la
caché, los límites de 5 h y 7 d y el estado del relevo. Lo que no llega se
omite. `next --session-id --transcript` mide con ese registro; si la
statusline no escribió o se quedó atrás, con el `usage` del último turno
principal del transcript y la ventana conocida o `NILO_CONTEXT_LIMIT`. En Codex,
el `token_count` de su rollout trae el uso del último turno y la ventana del
modelo, y `turn_context` el modelo; un `compacted` posterior anula la medida como
`compact_boundary` en Claude. Sin datos, la sesión queda sin medir, nunca con un
número inventado. El veredicto `session`
dice de dónde sale la medida y sobre qué ventana: prepara el relevo al 20 % y
releva al 30 % de la ventana real. Los subagentes tienen su propia ventana y no
cuentan.

El límite se cumple (12.0.0). Hasta 11.x el veredicto era un consejo que sólo
leían `next` y el Stop, y la presencia del propietario, que él renueva al
escribir, decidía entre relevar y pedir `/clear`: mientras escribiera, el relevo
no llegaba. `#agents/context-gate` es el único dueño de «¿esta sesión pasó el
límite?» (medida real y veredicto), sin cargar `next`, y lo usan los tres sitios
donde la sesión avanza:

- un mensaje del propietario (UserPromptSubmit) pasado el 30 % no llega al
  modelo: se guarda en `.Nilo/runtime/relay/held-<sesión>.json` y el chat dice,
  en palabras sencillas, que está guardado y cómo seguir. El primer mensaje de
  una sesión que abrió Nilo (relevo o petición) nunca se retiene;
- cada herramienta del hilo principal (PreToolUse) se deniega; un subagente
  tiene su propia ventana, termina lo suyo y devuelve;
- el fin de turno (Stop).

Al terminar cada turno, el hook Stop pide `next`. Sin trabajo en segundo plano:

- por debajo del 30 %, con la autonomía activa (`agent_runtime.autonomy`, `nilo
  agents:autonomy`) y un paso ejecutable (no es preguntar el Human-Gate), la
  sesión sigue con ese paso mientras el trabajo avance; dos bloqueos seguidos sin
  progreso la dejan parar; si el paso es de un subagente, el relevo lo nombra en
  vez de pedir al orchestrator su comando;
- al 30 %, esté o no el propietario, Nilo regenera `HANDOFF.md` y, si hay un paso
  ejecutable o un mensaje retenido, abre en el acto una sesión nueva en segundo
  plano con el mismo modo de permisos, nunca uno más alto, que empieza en 0 y
  recibe el estado, el HANDOFF y el mensaje retenido al arrancar. El chat dice el
  nombre del relevo, el comando para verlo, solo en su línea, y que `/clear` lo
  retoma aquí. Sin relevo posible (autonomía apagada, sin paso ni mensaje, un
  modo que no se reproduce, sin CLI) dice por qué y pide `/clear`. Un mensaje
  retenido sin nadie que lleve el trabajo abre el relevo desde UserPromptSubmit,
  porque un mensaje bloqueado no termina ningún turno; con un relevo vivo se
  guarda y el chat dice dónde sigue. La relevada, si era un relevo que el
  propietario no adoptó, se detiene; la suya nunca, pero el límite ya no la deja
  seguir. Sólo hay un relevo vivo por proyecto, y el vigilante de 11.x
  (`relay:watch`) se retiró. La auto-compactación del proveedor no se toca.

Cómo se abre, encuentra, detiene, nombra y retoma una sesión es del proveedor
(`#agents/host-cli`); el nombre, `nilo-<servicio>-<papel>` (12.2.0), lo arma sólo
él al lanzar: Claude Code con `claude --bg`, vivo según `claude agents`,
detenido con `claude stop` y retomado con `claude attach`; Codex con `codex exec
--json -C <raíz>` desacoplado, el id de su `thread.started`, vivo mientras viva
su proceso y retomado con `codex resume`. En Codex los permisos sólo bajan:
`default`, `acceptEdits` y `dontAsk` al sandbox `workspace-write`, `plan` a
`read-only`, y sólo `bypassPermissions` sin sandbox.

A la vuelta, `nilo relay:report` resume desde su último mensaje los relevos, las
units que cambiaron, los commits, las decisiones abiertas y el paso actual,
sacado del estado de Nilo y de git. Un `/clear` (o una conversación nueva) detiene
el relevo vivo y trae ese parte con los mensajes retenidos, una sola vez; escribir
en otra sesión por debajo del límite le avisa una vez; escribir en la sesión del
relevo la adopta, y deja de detenerse sola. `nilo relay:status` y
`nilo relay:stop` gobiernan la cadena.


## Contexto justo a tiempo

Cada pieza que entra en la ventana de un agente tiene un techo en bytes,
declarado en una única tabla de `test/context-budget.test.mjs`; subirlo exige
editarla con su motivo.

- **Adaptador y prompts.** `CLAUDE.md`/`AGENTS.md` sólo llevan lo que toda sesión
  necesita: la línea que un subagente lanzado usa para ignorarlos, la identidad
  del orchestrator (la sesión principal, de principio a fin), preflight de `next`
  y fuentes de verdad. Cada prompt de rol es su núcleo —autoridad, límites,
  contrato del catálogo y su bloque de decisiones, que `roles:doctor` exige—. El
  procedimiento de un momento del ciclo vive en `.Nilo/guides/<tema>.md`; `next`
  lo nombra en `guide` cuando el estado lo pide y `nilo guide TEMA` lo imprime.
  `roles:doctor` falla si falta una guía que `next` puede nombrar.
- **Salida para agentes.** Con `NILO_AGENT=1` (lo exportan los hooks) o
  `--compact`, la salida es JSON de una línea, y los comandos del ciclo devuelven
  identificadores, rutas y resultado más `ref` al documento completo. `--full` y
  la salida sin variable no cambian.
- **Briefs.** `nilo brief --role ROL --id UNIT` arma, desde el estado persistido
  y el índice, lo que cada rol necesita ahora, acotado por presupuesto y con lo
  omitido declarado. Sólo cita rutas, símbolos y rangos dentro del alcance de la
  unit; nunca contenido. `delegation:add` devuelve `brief_command` para que el
  subagente pida su propio contexto.

## Índice del proyecto

`nilo index` construye en `.Nilo/runtime/index/` un índice derivado y
descartable: por fichero, lenguaje, tamaño, fecha, hash, definiciones de nivel
superior con su rango, imports, encabezados y términos, nunca contenido. Se
construye por código, sin IA, red ni ejecución del proyecto; lista lo que git
conoce más lo nuevo no ignorado y excluye `.Nilo`, binarios, ficheros grandes y
sensibles. Toda consulta refresca antes lo que cambió —con git, un fichero limpio
cuyo blob coincide ni se mira— y declara la edad del índice y sus límites; el
hook de edición refresca además el fichero tocado. `find`, `outline`, `related`
y `where` responden `ruta:línea` con una línea leída del disco, marcada como dato
no confiable. Con índice, cada ronda del developer fija al abrirse su lectura
priorizada (lo que importa lo que escribe, sus pruebas y sus importadores), y
`code:unit:validate` avisa de rutas inexistentes, radio de impacto y una
aceptación que no ejecuta las pruebas relacionadas.

`nilo mcp` sirve por stdio, sin red, las mismas lecturas (`next`, `brief`,
`guide` y las consultas del índice) y cinco más: `symbol` (el código de una
definición, acotado), `read` (un rango de líneas con las exclusiones del
índice), `changes` (lo que el candidato de una unit cambió en su reserva, con
cada extensión y su motivo), `write_check` (el veredicto del gate de escritura) y
`context` (la medida de la sesión). No expone mutaciones ni ejecución; todas
declaran `readOnlyHint` y el proyecto se fija al arrancar. El índice vive en
memoria del servidor: cada consulta sólo mira los modificados y los no
rastreados, relista el índice de git cuando cambia y persiste sólo si algo
cambió. El texto para el modelo es compacto (`ruta:línea  fragmento`, agrupado
por fichero); el resultado entero va en `structuredContent`. La integración lo
registra y lo pre-aprueba.

## Métricas de subagentes

El hook SubagentStop lee el transcript de cada subagente y añade una línea a
`.Nilo/runtime/metrics/subagents.jsonl`: tipo, rol y unit de la delegación de
Nilo que lo lanzó (por el `delegation_id` de su `launch_prompt`), duración,
turnos, herramientas, tokens y contexto pico. Las métricas sólo miden: no limitan
ni bloquean.
`nilo metrics:subagents [--since] [--role]` lo resume por rol y por tipo.

## Perfil del propietario

El propietario tiene un perfil en dos niveles. `~/.nilo/OWNER.md` (o `NILO_HOME`) guarda su identidad, sus cuentas Git y sus valores por defecto. `.Nilo/OWNER.md`, que se commitea, sólo referencia su alias (`owner`) y fija la cuenta Git del repo; no lleva correos, claves ni tokens. El formato es un frontmatter JSON entre `---`, que Nilo lee, seguido de prosa libre, que Nilo conserva. Nilo no guarda secretos: los tokens siguen en el llavero de `gh` o de SSH.

Un archivo que el agente puede editar no es autoridad. Por eso sólo `nilo owner:set` escribe el perfil, y queda fuera del auto-allow de la integración de agente; el write-gate de Claude deniega editar cualquiera de los dos `OWNER.md`; y Nilo registra el hash de cada frontmatter. Si cambia por fuera de `owner:set`, el nivel queda en deriva (`OWNER-PROFILE-DRIFT` en `next`) y no aporta identidad hasta que `nilo owner:set --scope NIVEL --apply` lo reconfirme. Sin perfil, o con la plantilla vacía que crea `init`, todo se comporta como si no existiera.

Una decisión registrada queda a nombre de quien actúa: sin `--approved-by`, del agente con el claim (`approver: { id, source: agent }`), y con la flag, de quien nombra (`source: flag`). El perfil del propietario no decide nada por sí solo: atribuirle lo que hizo un agente era la forma de que pareciera presente sin estarlo. Las aprobaciones permanentes (`standing_approvals`) se retiraron en 9.0.0 con las aprobaciones de ejecución: el campo se sigue leyendo para que un `OWNER.md` existente cargue, y no concede nada.

## Identidad Git por repo

Nilo no alterna la cuenta global de `gh` ni de Git: `gh auth switch` afecta a todas las terminales, y ahí nacía el commit o el push con la cuenta equivocada. Cada repo se resuelve a su cuenta y lo global nunca se toca. El perfil de usuario declara `accounts` (alias → `login`, `name`, `email`, `transport: https|ssh`, `ssh_key` si aplica, `signing_key` y `sign_commits` opcionales) y `rules` ordenadas (`remote: github.com/<org>/*`, `path: <glob>` o `default: true`); gana la primera que coincide, y `git_account` en `.Nilo/OWNER.md` gana sobre todas. Si los remotos del repo apuntan a cuentas distintas, la resolución es ambigua y la decide el propietario fijando `git_account`. `nilo git:identity:show` dice la cuenta esperada y por qué, la configuración efectiva con su ámbito (local, global o de sistema) y si `gh` tiene sesión para ese login: pide el token y lo descarta, nunca lo imprime.

`nilo git:identity:apply --apply` (sin `--apply`, preview) escribe esa cuenta en `.git/config` del repo con `git config --local` y nada más: autor, clave de firma si existe y `commit.gpgsign` sólo si la cuenta lo pide. Con `https`, un helper de credencial para `https://github.com` que primero reinicia la lista con un helper vacío —así anula los de los ámbitos global y de sistema— y después entrega `username=LOGIN` y el token que `gh auth token --user LOGIN` tiene para esa cuenta, además de `credential.https://github.com.username`. Con `ssh`, `core.sshCommand` con la clave de la cuenta e `IdentitiesOnly=yes`. Aplicarlo dos veces deja las mismas claves. Nunca ejecuta `gh auth switch` ni escribe `--global`; si `gh` no tiene sesión con ese login, no escribe el helper y dice que el propietario ejecute `! gh auth login`.

Para cuando se olvida, hay guardas. `nilo git:hooks:install --apply` (opt-in) instala `pre-commit` y `pre-push` donde Git los busca —`core.hooksPath` si existe, como el de husky— y encadena el hook que ya hubiera en vez de sustituirlo: `pre-commit` compara el autor efectivo con la cuenta del repo, y `pre-push` revisa el autor y el committer de cada commit que sale y que la credencial de `https://github.com` esté atada a esa cuenta. Si algo no coincide, bloquean con el comando que lo arregla. `agents:hooks:sync` añade la misma comprobación como `PreToolUse` de Claude sobre `Bash` ante `git commit`, `git push` y `gh`, y `next` y `session:start` publican `GIT-IDENTITY-MISMATCH` o `GIT-IDENTITY-UNASSIGNED`. `harness:feedback` ejecuta `gh` con el `GH_TOKEN` de la cuenta del repo. Sin cuentas en el perfil, ninguna guarda bloquea nada.

Sin git (`scm.provider: none`) no hay commits ni pushes que firmar: la identidad no se resuelve ni bloquea `next`, el guard de Claude sólo conserva la redirección al canal de feedback, y `git:identity:*` y `git:hooks:install` responden `SCM-NOT-GIT`.

Lo que ya se commiteó con la cuenta equivocada lo encuentra `nilo git:identity:check`: los commits sin publicar —`@{upstream}..HEAD` o, sin upstream, los que ningún remoto alcanza— cuyo autor o committer no es la cuenta del repo. Propone reescribirlos con un rebase que les pone esa identidad y sólo lo aplica con `--apply` y sin cambios sin commitear en ficheros versionados; si el rebase falla, lo aborta y la historia queda como estaba. Los commits ya publicados se informan y nunca se reescriben.

## Ejecución y seguridad

Los comandos de una unit —su aceptación, `code:run:try` y las validaciones del proyecto— corren por el carril de la unit, sin propuesta, aprobación ni firma. Hasta 8.1.0 cada ejecución pasaba por una proposal aprobada y la certificación exigía el runner Docker con un recibo firmado; esa maquinaria no decía si el código estaba bien, y la configuración que exigía era la que un agente terminaba tocando para que una prueba pasara. 9.0.0 la retira entera: `execution:plan|approve|rebind|run`, los grants del broker, las clases `sensitive` y `release`, `audit:create|verify`, `close` y `close:prepare`, `candidate:isolate|list|release` y `quality:approve|waive`.

El carril lo decide `execution.isolation`:

- **`host`, por defecto.** La operación corre en el host contenida en entorno, con los permisos y la red del agente, y queda registrada como `unit-local-host` sin verificar el aislamiento.
- **`docker`, la decisión del propietario** (`nilo isolation docker --apply`). Nilo aprovisiona el runner sin preguntar: `nilo tools:ensure runner --apply` instala Docker si falta, lo arranca, construye una imagen desde la toolchain del proyecto (Node de `.nvmrc`, `engines` o el host; el gestor de `packageManager`; Python si lo hay), la etiqueta con la huella de esa toolchain y la registra. Lo que el sistema reserva a una persona —la ventana de administrador, `sudo`, un reinicio— queda `PENDING` y entra como autorización en el Human-Gate. `nilo quality:runner:configure --image REFERENCIA --apply` registra una imagen propia: fija la referencia inmutable, verifica las capacidades de aislamiento antes de escribir y restablece usuario no privilegiado, rootfs y workspace de sólo lectura, `no-new-privileges` y `cap-drop ALL`. Un monorepo registra imágenes por directorio con `--path RUTA`. Una unit cuya prueba necesita el host (p. ej. Docker real) lo declara en su contrato (`code_unit.acceptance.runner: host`). Sin un runner que funcione, la ejecución falla con `ISOLATION-RUNNER-UNAVAILABLE`, que nombra lo que falta y las dos salidas; un runner presente que no aísla se rechaza en cualquier modo.

Con `host`, `quality:runner:configure`, `tools:ensure` y `--execution-runner docker` se rechazan (`ISOLATION-HOST`): un agente no reconfigura el runner para que una prueba pase. `nilo isolation host --apply` vuelve al host conservando la configuración del runner para volver a ella.

El runner Docker monta `/workspace` de sólo lectura y sólo puede exponer un repositorio hermano declarado como `extra_mounts`. Cada ruta del contenedor tiene una clase (`workspace`, `ephemeral`, `excluded`, `external`, `tmp`, `scratch`), y `mountArgs` es la única traducción a `--mount`/`--tmpfs`. Un hermano se monta en su misma ruta del host (en Windows, su forma posix `/c/...`). Los doctores reportan mount ausente o modo insuficiente antes de ejecutar; los déficits de mounts sólo existen con un contenedor, así que con `host` no se piden. Una auditoría que falla por uno de ellos queda BLOCKED como infraestructura y no gasta ronda.

La seguridad no promete controlar lo que el entorno no puede imponer. Los logs se acotan y redactan; las credenciales no se copian a registros ni a feedback. Un hallazgo de seguridad pasa por autorización, evidencia y revisión, no por una ejecución implícita.

## Modo flash

Una urgencia del propietario —un desarrollo, una corrección o un parche de última hora— no puede esperar al árbol, los claims y el bloque. `nilo flash:start --request TEXT` abre un flash con la petición tal como la dio. Nilo investiga y `flash:brief` deja la indicación para el developer. El developer codea y corre una prueba concreta, que `flash:deliver` registra con lo que cambió. Después el orchestrator despliega con `flash:deploy`, sin commit ni push. Todo queda documentado en `.Nilo/work/flash/FLASH-NNN.md` para retomarlo después con el flujo normal. Desplegado, el planner verifica (`flash:verify`) y, con OK, el auditor que no codeó lo juzga (`flash:audit`). Con PASS, `flash:commit` commitea exactamente lo que se probó y desplegó, citando el documento, y lo pushea; si el push falla, repetirlo sólo reintenta el push. Sin git congela lo probado en una instantánea y el flash queda cerrado: no hay a dónde publicar. Si no pasa, vuelve al developer con el motivo y, tras redesplegar, directamente al auditor. La verificación y la auditoría viven en el registro del flash: ningún paso crea, mueve ni cierra units. Mientras haya un flash abierto, `next` lo conduce antes que cualquier otro trabajo, y el gate de escritura admite sus rutas.

## Instalación, migración y recuperación

Hay tres límites operativos que no se mezclan. `npm install -g` instala el CLI
desde un tarball; no ejecuta un asistente de Nilo. `nilo setup` se ejecuta
después y es el flujo interactivo: pide alcance local o global, presenta cada
acción y exige elegir aplicar, saltar o salir. El plan no convierte acciones
externas en permisos implícitos; si una acción no puede ejecutarse bajo sus
límites, queda omitida o requiere la vía gobernada correspondiente.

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

El `upgrade` a 9.0.0 (`src/install/release-9-migration.mjs`) lleva un proyecto 8.x
al modelo nuevo sin borrar evidencia:

- aplana las sesiones del árbol conservando los números y el orden de fases,
  bloques y units, y mapea la fase `analisis` a `planeacion`;
- una unit que esperaba el cierre retirado (`AWAITING_ORCHESTRATOR`) va donde la
  dejaría 9.0.0 con la misma regla de `DONE`: a `DONE`; a `AWAITING_AUDIT` con su
  run de vuelta en auditoría si le falta un hallazgo resuelto o el auditor; o al
  planner;
- el runner pasa a `host` salvo que el proyecto ya declare `isolation`, y la
  imagen configurada se conserva para `isolation: docker`;
- las units del architect pasan al planner, y su prompt y el perfil de subagente
  que Nilo generó se retiran;
- las propuestas, aprobaciones, recibos de auditoría y de cierre, exenciones,
  leases de servicios de prueba, guías retiradas y la initiative
  `revisiones-flash` se copian byte a byte a `.Nilo/runtime/legacy-9/` y salen de
  su sitio; el preview nombra lo que vacía.

El `upgrade` a 12.1.0 (`src/install/release-12-1-migration.mjs`) pasa a `none` un
proyecto con `scm.provider: git` cuya raíz no está en ningún repositorio, con su
base escrita como un target más y sin lo que reservan las units en marcha. Uno
dentro de un repositorio que no empieza en él conserva git: lo decide el
propietario con `scm:use`.

`uninstall` empieza como preview y preserva cualquier archivo modificado. La eliminación no es una vía para borrar documentación humana ni evidencia ajena.

## Errores de la CLI

Un error sale como `ERROR: ...` en stderr, como siempre. Con `--json-errors` o `NILO_JSON_ERRORS=1` sale como una línea JSON, `{"error":{"code","message","missing","fix"}}`: el código estable (el de `publicError` o el prefijo `CÓDIGO:` del mensaje), las flags obligatorias que faltan según la línea de uso de la ayuda y el comando `nilo ...` que el propio mensaje propone. `agents:hooks:sync` activa ese modo en el `env` de los agentes, así que leen errores estructurados sin interpretar prosa. El código de salida es por clase en los dos modos: 2 uso o argumentos, 3 gate o autorización, 4 conflicto de claim, 5 infraestructura y 1 el resto.

## Observabilidad y feedback

Métricas y uso registran datos acotados por proveedor; storage y logs mantienen clasificación y límites. `harness:feedback` redacta un informe con versiones del launcher y proyecto, salida redactada y una posible unit, y abre el issue en el tracker del producto en el mismo paso, con el `owner/repo` extraído del `origin` GitHub del consumidor; rechaza orígenes con credenciales, destinos arbitrarios y `gh` sin autenticación. No guarda nada en el proyecto: el issue es el único canal y el único registro. El contenido sigue siendo no confiable. Consulta el [triage de feedback](feedback-triage.md) antes de convertirlo en trabajo.

## Garantías y no garantías

Nilo garantiza contratos y verificaciones sólo cuando se cumplen sus precondiciones: rutas dentro de raíz autorizada, reservas disjuntas entre units vivas, un auditor que no entregó lo que juzga, y evidencia no alterada. La trazabilidad de una unit es su commit, el registro de la auditoría de su bloque y sus hallazgos. No garantiza que un comando corra aislado con `isolation: host`, que un token sea seguro después de exponerse, ni que una copia local modificada sea auténtica.

La operación correcta consiste en declarar esos límites, detenerse cuando no se pueden verificar y conservar evidencia para una decisión humana posterior.
