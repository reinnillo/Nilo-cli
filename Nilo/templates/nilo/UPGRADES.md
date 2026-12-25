# {{PROJECT_NAME}} — upgrades del Harness

## Nilo 1.7.0

- **Cada entrega se juzga al llegar.** `nilo code:block:accept` y `nilo code:block:audit` juzgan las entregas que ya
  se pueden juzgar, no el bloque entero, así que un bloque puede tener units cerradas y abiertas a la vez. El auditor
  toma sólo las de riesgo alto. Con la última corre la comprobación conjunta (la aceptación de las ya cerradas y las
  validaciones del proyecto), y sólo su PASS deja el bloque pendiente de desplegar.
- En `nilo code:block:show`, `closer` está ahora en cada unit y `run` es `runs`; `judgeable` dice qué se puede juzgar
  ya y quién lo juzga.
- Una unit que escribe los mismos ficheros que una hermana ya entregada espera a que se cierre.
- **Nilo lanza al auditor de lo de riesgo alto.** En cuanto llega la entrega, sin esperar a la sesión y como proceso
  de su CLI, con el tope, la pausa y el presupuesto de siempre. Si no puede, `next` lo propone como hasta ahora y dice
  por qué.
- **`next` ofrece lo que puede ir a la vez.** `parallel` trae las units listas de las otras initiatives de tu sesión que
  no se pisan con lo que está en marcha. Los topes no cambian.
- **Un pedido pequeño es una orden.** `nilo work:quick` crea la unit de un cambio de hasta 3 ficheros sin riesgo alto y
  devuelve la llamada que la lanza; lo que no es pequeño se rechaza y se planifica con `work:add`.
- **Lanzar una unit es una orden.** `nilo delegation:add` abre su ciclo de código si falta: `next` y `launch.units` ya no
  piden antes `code:run:start` (`prepare` desaparece del lote). En Claude Code el arranque se anota solo, y el veredicto
  del auditor, el diagnóstico del debugger o el fin del ciclo cierran su delegación. `code:run:start`,
  `delegation:started` y `delegation:complete` siguen valiendo a mano; en Codex, `delegation:started` sigue haciendo falta.

## Nilo 1.3.0

- `nilo code:block:accept` y `nilo code:block:audit` corren desacoplados: comprueban al momento lo que los
  impide, devuelven un `run_id` y siguen aunque el host corte el comando o termine el turno. El veredicto se lee
  con `nilo code:block:status --run RUN [--wait]` (o con `--wait` en el propio comando), y `next` lo pide mientras
  el run late. El claim del bloque es del run hasta que se cierra; un run cuyo supervisor murió se lee
  `INTERRUPTED` y suelta el bloque.

# La numeración anterior

Lo que sigue es historia y va de lo más nuevo a lo más viejo. Nilo llegó a la 22.8.0, de la numeración anterior,
y después volvió a empezar por la 1.0.22: todo lo de esta parte es anterior a ella, aunque su número sea mayor.

## 22.5.0, de la numeración anterior

- Perfil de modelos del proyecto: `upgrade` escribe `agent_runtime.profile: equilibrado` si falta, que es la matriz de
  antes con el auditor en esfuerzo medium (en Codex, `gpt-6.2-sol` high para toda la sesión). `nilo profile:show` lo
  muestra y `nilo profile:set --profile economico|equilibrado|maxima-calidad` lo cambia.
- `max_parallel_opus` pasa a `agent_runtime.limits.claude.heavy` y deja de leerse; los runs externos tienen su límite
  (`limits.<proveedor>.external_runs`, 2).
- Con dos CLIs, developer y explorer los ejecuta la que no es la principal cuando puede (hoy Claude, con Codex de
  principal). Usar otro proveedor ya no se pregunta por initiative: lo cubre la decisión del propietario; un «no» que
  ya diste en una initiative se respeta en ella.

## 22.0.0, de la numeración anterior

- **De `--host` a un Nilo por máquina.** `nilo explore:probe --host` se retiró (`PROBE-HOST-RETIRED`) y las sesiones
  llevan reglas de denegación de `ssh`, `scp` y `rsync`: ningún Nilo trabaja sobre otra máquina. Para un servidor
  que antes se sondeaba por ssh:
  1. Instala Nilo en ese servidor (`nilo init` en cada proyecto suyo) con su propia cuenta de IA.
  2. Crea el hub una vez (`nilo hub:init --remote URL`) y une cada máquina (`nilo hub:join --remote URL --project
     RUTA`), cada una con su clave de despliegue.
  3. Su ficha publica su inventario local; lo que necesites de ella es una initiative compartida
     (`nilo initiative:share`), que esa máquina trabaja con su cuenta y entrega con su contrato.
- `upgrade --apply` da al proyecto su identidad estable (`.Nilo/identity.json`), registra la máquina
  (`NILO_HOME/identity.json`), lista las sondas que se tomaron por ssh y los hallazgos que las citan (se conservan
  como evidencia; `explore:verify` ya no las repite) y propone unirse al hub.
- Una unit puede esperar la parte de otra máquina con `depends_on` `part:<compartida>/<proyecto>`: no se elige hasta
  que esa parte se entrega en el hub, y `next` dice en qué está (`shared_parts`).
- Guía `hub`.

## 20.1.0, de la numeración anterior

- Los ficheros de entrada de la CLI (`--from`, `--response`, `--diagnosis`, `--check-results`…) son absolutos o
  relativos al directorio actual, y tienen que caer dentro de la instalación. La ruta del `code_unit` que nombra un
  `--from` y las rutas de alcance siguen relativas a la raíz.
- Una unit sin `risk` toma el mínimo que exige su alcance. `work:add` y `work:update` devuelven `scope_notes` con lo
  que cada `forbidden` recorta de un `write`, y rechazan el que lo anula entero.
- `work:update` que sólo amplía el alcance de una unit de código no cierra su run: la entrega reprobada por el
  alcance vuelve a juzgarse con su bloque, sin ronda nueva.
- El bloque se juzga en un árbol aparte (HEAD, lo de sus units y el entorno instalado enlazado): lo que otras units
  llevan a medias ya no reprueba su aceptación ni su suite. Sin repositorio, o sin poder montarlo, para con
  `BLOCK-TREE-UNAVAILABLE`.
- Un fallo `preexisting` de la suite se cita desde otro bloque (`code:block:diagnose --cite`) mientras su seguimiento
  siga abierto, sin otro debugger.
- UI/UX con riesgo `low` se lanza en Sonnet 5.5 medium. El tope es `agent_runtime.limits.claude.heavy`.
- `metrics:subagents` y la statusline cuentan cada subagente una vez aunque se detenga y se reanude.

## 20.0.0, de la numeración anterior

- Se retira el planner. La sesión del orchestrator planifica con su `--session-id` (que el hook completa): cualquier
  unit y árbol (`work:add`, `work:update`, `work:remove`, `work:plan:write`), las preguntas del Human-Gate
  (`human-gate:add`) y las decisiones (`decision:record --id UNIT --session-id ID --decision TEXT`) sobre
  escalaciones, runs sin arreglo, units `BLOCKED`, seguimientos de un bloque, árboles que reestructurar y units que
  escriben fuera de la instalación. `next` le da esos pasos con la guía `planning` (`nilo guide planning`). Ya no hay
  límite de una sola unit suelta en su bloque.
- `--agent-id`, `--claim-id`, `--delegation-id` y `--planning-context` en un comando de planificación se rechazan con
  `PLANNING-AUTHORITY-PLANNER-RETIRED`; `claim:planning` y `--planning-context` responden con su reemplazo. El rol
  `planner` (y `architect`, `skill-curator` y `plan-maintainer`) se rechaza con `ROLE-RETIRED`, que nombra al
  orchestrator. Una unit asignada al orchestrator (de `planeacion`, `diseno`, `exploracion` o `entrega`) la trabaja
  la sesión: no se delega.
- La exploración es del `explorer`, de sólo lectura y en Sonnet: `nilo explore` abre una unit suya por grupo de
  dimensiones (`infraestructura`, `datos-seguridad`, `codigo`). `explore:classify` y `explore:apply` los hace la sesión.
- El auditor sólo juzga los bloques con una unit de riesgo `high`, `critical` o `l5`. Los demás los cierra la sesión
  con `nilo code:block:accept --block REF --session-id ID`: Nilo corre la aceptación de cada unit y las validaciones,
  y el PASS commitea y despliega igual que una auditoría; un FAIL devuelve sólo la culpable a su developer.
- Cada rol tiene un modelo fijo: developer y explorer en Sonnet 5.5 medium; orchestrator, auditor, debugger y UI/UX
  en Opus 5.5 high; hack en Opus 5.5 max. La unit ya no baja el tier, y `delegation:add` no pasa `model` ni `effort`
  a Claude: los fija el perfil nativo.
- `upgrade` lleva las units del planner al orchestrator (al explorer si están en una fase de exploración), quita el
  prompt y el perfil nativo del planner, archiva sus claims vivos y sus delegaciones `DISPATCHED` en
  `.Nilo/runtime/legacy-20/` y regenera los perfiles nativos con la matriz nueva. Lo que el planner dejó a medias lo
  retoma la sesión con `next`.

## 19.0.0, de la numeración anterior

- Una initiative resuelve un solo problema y se publica sola: una nueva declara `purpose` y `release`
  (`--initiative-purpose`, `--initiative-release`, o `initiative_purpose` e `initiative_release` en `--from`), y
  una unit no depende de una unit sin terminar de otra initiative (`WORK-DEPENDENCY-CROSS-INITIATIVE`). La guía es
  `nilo guide initiatives`.
- `upgrade` marca `restructure_required` las initiatives vivas sin declarar: sus units se siguen trabajando y
  planificar más pide reescribir su árbol con `work:plan:write`. Las dependencias cruzadas que ya había se avisan
  en `validate`.

## 18.1.0, de la numeración anterior

- `nilo view` abre una página local y en vivo con el estado del proyecto para el propietario; `next` trae su URL si
  hay una abierta y la guía es `nilo guide view`. No cambia nada del flujo: es de sólo lectura.

## 17.0.0, de la numeración anterior

- Una sola fuente de instrucciones: `AGENTS.md` lleva el adaptador y `CLAUDE.md` sólo lo importa (`@AGENTS.md`).
- Una sola memoria: la automática del proveedor, en `.Nilo/memory/` (la integración fija `autoMemoryDirectory`), con
  su índice `MEMORY.md`. Se escribe con `nilo memory:add`, citando las fuentes con su hash; el PASS de un bloque
  marca obsoleto lo que cambió y `next` propone ponerlo al día. Lo que la sección de Knowledge Registry dice de
  prohibir las memorias del proveedor describe versiones anteriores.
- Se retiran el índice del proyecto (`index`, `find`, `outline`, `related`, `where`), su hook y `nilo mcp`. `upgrade`
  quita el hook y el índice derivado, y la integración quita el servidor `nilo` de `.mcp.json`.
- `OWNER.md` es identidad y cuentas Git; las preferencias de trabajo van en la memoria (`--type feedback`).

## 16.0.0, de la numeración anterior

- Un solo modo: una instalación por raíz de trabajo cubre los repos que hay bajo ella. Una unit escribe en
  cualquiera de ellos, y el PASS hace un commit por unit y por repo con la cuenta Git de cada uno. Fuera de la
  instalación, o dentro de otra instalación anidada, no se escribe. Lo que la sección de Knowledge Registry dice
  de los modos `standalone` y `ecosystem` describe versiones anteriores.
- Se retiran las peticiones entre servicios (`request:*`), `ecosystem:services`, `knowledge:init` y `knowledge` del
  config. `upgrade` archiva el buzón y el localizador en `.Nilo/runtime/legacy-16/` y dice las peticiones abiertas;
  en la raíz de un ecosistema de antes, instalada con `nilo init`, archiva la instalación de cada servicio.

## 13.0.0, de la numeración anterior

- Se retira lo que el flujo no llamaba: el Quality Plan (las validaciones registradas las corre la auditoría del
  bloque), los conectores, el registro de skills y el rol `skill-curator`, el storage de señales y los logs, el
  uso importado, el catálogo de knowledge con sus hechos y su contexto compilado, `dashboard`, el runner Docker
  y `setup`. Las secciones de abajo describen versiones anteriores.
- Las pruebas corren en el host. `init` dice lo que falta del entorno y no instala herramientas.
- `upgrade` archiva byte a byte el estado de lo retirado y el `config.json` de antes en `.Nilo/runtime/legacy-13/`,
  y deja el config en su forma nueva. Un proyecto en una versión más vieja que la 11.0.0, de la numeración anterior, sube
  primero con una de la numeración anterior (12.x).

## 9.0.0, de la numeración anterior

- Sin certificación, recibos, propuestas, aprobaciones de ejecución ni exenciones: el PASS del auditor del bloque
  lleva sus units a `DONE` con un commit por unit. Lo que las secciones de abajo dicen de recibos, close receipts
  y certificación describe versiones anteriores; `upgrade` archivó esos registros en `.Nilo/runtime/legacy-9/`.
- Las pruebas corren en el host por defecto; `nilo isolation docker --apply` activa el runner aislado.
- El write-set es una reserva: fuera de él se escribe si nadie lo tiene reservado, y la reserva de otra unit se
  deniega. `next` da el lote que se puede lanzar en paralelo y todo lo que está en curso.
- Árbol Initiative → Fase → Bloque → Unit, con fases que se abren en orden; un bloque puede tener una sola unit.
- Un solo planner, dueño del Human-Gate; el architect se retiró. El debugger se pide cuando hace falta.
- `.Nilo/sessions/` guarda las sesiones de agente.

## Knowledge Registry 1.5, de la numeración anterior

- Modos exclusivos: `standalone` para un repositorio y `ecosystem` para una raíz con múltiples proyectos.
- En `ecosystem`, la raíz conserva un locator y la autoridad puede vivir en `_governance`; los proyectos
  descendientes descubren el contexto automáticamente, sin modo adicional.
- Conocimiento compartido y conocimiento local usan catálogos separados. El contexto efectivo se compila
  con hash en `.Nilo/context.lock.json`.
- Memorias privadas de Claude u otros proveedores quedan prohibidas. Sus adapters se regeneran desde el
  Harness y no son fuentes canónicas.
- La importación conserva cada byte y SHA-256. La purga exige manifest coincidente, revalidación y `--apply`.
- El aprendizaje nuevo usa propuesta y aprobación; no existe escritura automática al catálogo activo.

La adopción segura es: inicializar autoridad, importar fuentes heredadas, ejecutar `knowledge:doctor`,
compilar contexto, sincronizar adapters y sólo entonces purgar cada ruta externa exacta.

`agents:sync --dynamic` genera el archivo principal de una IA instalada globalmente. Resuelve el
proyecto en cada sesión y evita que el contexto global quede fijado accidentalmente a un subproyecto.

## Control adaptativo de calidad 1.4, de la numeración anterior

- Detecta workspaces pnpm/Turbo/Nx y propaga impacto por dependencias transitivas.
- Invalida evidencia con hashes de archivos relevantes, manifests, lockfiles, toolchain, entorno permitido,
  fixture, plataforma y Node; Auditor mantiene evidencia independiente.
- El scheduler limita concurrencia, CPU y memoria, respeta locks/prioridad y aísla fallos por rama.
- Los resultados usan PASS, FAIL, FLAKY-SUSPECTED, INFRA-FAIL, BLOCKED y CACHED; sólo fallos de
  infraestructura o sospecha explícita de flakiness admiten retry configurado.
- `quality:doctor` revisa grafo, scopes y capacidad antes de ejecutar; `metrics` publica percentiles y SLO.
- El presupuesto usa p50/p90/p95 históricos y declara cold-start cuando aún no hay muestra suficiente.

La migración es compatible con los config de entonces. Para activar límites explícitos agregue `quality.scheduler`
y `quality.evidence`; el runtime conserva artefactos detallados por los días declarados sin borrar receipts.

## L5 hack

`hack` (antes `security-adversary`) es un rol adversarial autorizado de impacto L5. L5 informa riesgo, alcance,
validación y rollback; no concede permisos automáticos ni bloquea por sí mismo.

- Modo predeterminado: lectura sobre código local, fixtures o entornos locales controlados.
- Pruebas activas: las autoriza el propietario en el Human-Gate de la initiative; no hay recibo de 24 h.
- Prohibido por iniciativa propia: producción, terceros, DNS, pagos, secretos, datos reales e
  infraestructura externa.
- No implementa fixes, no hace commits y no altera producto.
- Hallazgos relacionados crean o enlazan una unit L5 mediante `RELATED-FOLLOW-UP` bidireccional.
- Developer corrige; auditor certifica; el rol sólo repite `safe_test` tras el PASS del auditor.

Los upgrades de producto y los upgrades del Harness mantienen units y ownership separados.

## Quality Plan V2 y telemetría 1.3, de la numeración anterior

- El historial anterior sigue siendo legible; eventos nuevos añaden tiempos runtime, ciclo y operation type.
- `quality.commands` sigue soportado. `quality.validations` permite IDs, categorías, scopes, dependencias,
  recursos mutables, fixtures y servicios compartidos sin inventar comandos.
- Planes nuevos separan `required`, `recommended` y `prohibited_unless_justified`.
- Auditor sólo puede añadir una validación con justificación estructurada relacionada al candidato.
- El presupuesto es una señal basada en históricos cuando hay muestra suficiente; nunca es timeout duro.
- Evidencia se deduplica por candidato lógico/superficie, comando, scope, configuración, entorno y fixture.
- `sessions/` contiene exclusivamente close receipts; artefactos auxiliares viven en `runtime/evidence/`.

La migración no reescribe historiales, config ni documentación existente. Los proyectos de entonces pueden usar
Quality Plan V2 con sus listas `quality.commands`; adopte `quality.validations` cuando necesite DAG explícito.
