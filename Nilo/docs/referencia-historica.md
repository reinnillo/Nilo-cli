# Referencia histórica del README hasta 1.0.27

Esta copia conserva la documentación anterior. Para el comportamiento vigente, consulta la documentación enlazada desde el README y la ayuda del comando.

# Nilo 1.0.27

![Nilo, un ajolote rosado con pañuelo morado](../assets/nilo-ajolote.png)

Gobernanza portable para cualquier proyecto: una instalación por raíz de trabajo,
con los repos que hay bajo ella. Este repositorio construye el producto; el
paquete instalado lo consume.

## Trabaja solo: un solo flujo, Human-Gate y sin permisos

Nilo no ata al propietario a la terminal. Lo único que le pregunta es el **Human-Gate** de cada initiative: las
decisiones que sólo él puede tomar. El Human-Gate es de la planificación: sólo la sesión del orchestrator escribe
las preguntas, y las pregunta en lote, por adelantado, con la herramienta de opción múltiple de su proveedor
(AskUserQuestion en Claude Code, request_user_input en Codex; `nilo human-gate:list`, `human-gate:answer`).
Developer, explorer, auditor y debugger no preguntan: escalan a la sesión, que decide con motivo
(`nilo decision:record`) o pregunta. Una pregunta
sin responder sólo retiene las units que afecta; el resto sigue. Todo lo que se le pide al propietario va en
palabras de todos los días: una pregunta con comandos, rutas o códigos se rechaza al escribirla.

No hay permisos, firmas, propuestas ni aprobaciones. La integración autoriza `Bash(nilo:*)` con una sola regla, y
cada comando vuelve a comprobar claim, delegación y alcance. Las pruebas corren en el host. La calidad la
garantizan el contrato de la unit, las pruebas, un juez que no codeó (el auditor con riesgo alto; si no, la
aceptación que corre Nilo) y los hallazgos.

Hay **un solo flujo**, también para una urgencia, y es rápido porque no tiene saltos de más, no porque se salte al
juez. Planifica la sesión del orchestrator, la conversación principal, con su sesión como autoridad: una unit
(`nilo work:add --from PATH`) o un árbol entero (`nilo work:plan:write`), con la guía `planning`. No hay planner.
Un bloque de una unit se lanza y se juzga en cuanto entrega. Con el PASS, Nilo commitea y, si el proyecto
declara cómo se despliega (`nilo deploy:config --command TEXT`, autorizado una vez por el propietario en el gate del
proyecto), `next` propone `nilo deploy`: nunca se despliega antes del juicio, y un despliegue que falla deja lo
aprobado pendiente con su salida en el registro del bloque.

## Despierta solo con las initiatives autorizadas

Nilo puede trabajar sin nadie delante. En una máquina sin autonomía y con trabajo pendiente, la sesión se la propone al
propietario una vez (`autonomy_offer` de `next`): él responde sí o no y elige sus initiatives en orden, y la sesión
lo deja todo listo con `nilo autonomy:setup` (tipo de máquina detectado, la cuenta ya iniciada de su CLI, el timer con
su PATH, su linger y su prueba, y la lista). Después sólo le quedan `nilo autonomy:status` y `nilo autonomy:off`.

Nilo ya no depende de que alguien abra una sesión. En cada máquina (un servidor siempre encendido o una PC), un timer
del sistema corre `nilo wake` cada pocos minutos: sin llamar a ningún modelo decide si hay trabajo y, si lo hay, abre
una sesión desatendida del orchestrator con la cuenta de IA de ese proyecto (`claude -p`, `codex exec`), supervisada
como un run externo. `nilo autonomy:install --type server|pc --account claude:cuenta-a` registra el proyecto en
`NILO_HOME/machine.json` y escribe el timer (systemd con `Persistent=true`, el Programador de tareas, launchd); los
tokens los pone el propietario en el fichero de cada cuenta y Nilo no los guarda.

El propietario autoriza una lista ordenada con `nilo autonomy:on --initiatives ID[,ID…]`; al terminarla, la autonomía se apaga.
Con todo lo ejecutable en manos de otra sesión viva (un lease por initiative desde 1.3.0; el chat del propietario ya
no la detiene), con la cuenta agotada o, en una PC, en uso o con batería, `wake` no lanza, y cada despertar queda registrado con su motivo (`nilo wake:runs`). Entre proyectos va primero el
trabajo de más prioridad (`nilo initiative:priority`, la misma regla que sigue `next`), una sesión por cuenta.

Lo desatendido es reversible: trabaja en `nilo/auto/<initiative>`, no publica (push, despliegue, servicios y
migraciones se niegan en Nilo y en las reglas del proveedor) y cede en cuanto el propietario escribe. Al volver,
`nilo report` dice qué despertó, qué hizo cada sesión y si sigue activa; lo urgente (un build roto, una
cuenta sin sesión, todo esperando al Human-Gate) abre un issue en el repo. Guía `autonomy`.

Puede vigilar el proyecto una vez al día, si el propietario lo enciende para ese proyecto (`nilo autonomy:inspect:on`;
apagado por defecto, y activar la autonomía no lo enciende), con la autonomía de initiatives encendida o no. Primero sin modelo,
`nilo inspect`: las validaciones del proyecto, la compilación, las pruebas, la auditoría de dependencias, las
contraseñas versionadas y la salud de sus servicios locales, sin gastar tokens. Después, sólo sobre lo que cambió
desde la última inspección y lo que falló, los exploradores. No escribe código ni crea trabajo: deja un resumen de lo
encontrado, Nilo se lo plantea al propietario en su siguiente conversación y él decide qué se vuelve trabajo
(`nilo inspect:decide`); lo crítico abre además un issue.

## Un solo Nilo en muchas máquinas

Cada máquina tiene su Nilo, su cuenta y sus proyectos, y todas comparten un hub: un repo Git privado
(`nilo hub:init --remote URL` en la primera, `nilo hub:join --remote URL` en las demás, cada una con su clave de
despliegue). Cada máquina publica su ficha y la de sus proyectos, sin modelo y sin secretos: qué corre, sus cuentas
por nombre, propósito, stack, contratos que expone, initiatives y hallazgos graves. Al abrir sesión, un índice
compacto del hub entra en el contexto: un proyecto nuevo en otra máquina ya sabe del principal sin que nadie se lo
explique (`nilo hub:show` trae el detalle).

Ningún Nilo trabaja sobre otra máquina por ssh. Lo que cruza máquinas es una initiative compartida: el coordinador
deja el encargo de cada parte en el hub (`nilo initiative:share`), el `wake` de la otra máquina lo toma y lo trabaja
con su propia cuenta, y al terminar publica su contrato y su entrega (`nilo hub:part:deliver`). Las units del
coordinador que la esperaban quedan listas sólo entonces, y mientras tanto `next` dice en qué está la otra parte.
`nilo hub:report` junta las preguntas y el parte de todas las máquinas. Guía `hub`.

## Exploración: la verdad es lo que corre

Una instalación nueva se explora antes de cualquier otro trabajo: `next` sólo ofrece `nilo explore` hasta que
haya informe, y en una instalación anterior la propone sin parar lo que está en curso. La exploración es de sólo
lectura: detecta, prueba y propone, y nada se declara muerto por su nombre o su fecha.

- **Inventario.** `init` registra cada repo bajo la raíz, con su estado y su último commit, y los restos que se
  prueban por fichero: un `.Nilo` anidado, `.env.bak` por su huella, copias `dist.prev-*`, salidas sueltas de
  agentes y configuración local sin ignorar.
- **Sondas.** `nilo explore:probe --type TIPO` corre una consulta fija de sólo lectura (contenedores, procesos,
  puertos, tareas, proxy, tráfico, esquema, almacenamiento, comparación por sha256, uso, definiciones, http), en
  esta máquina (otra se inspecciona con su propio Nilo). Queda como evidencia con su huella, y ningún secreto se
  guarda en claro.
- **Hallazgos.** Un `explorer` por grupo de dimensiones, todos en paralelo y en Sonnet: infraestructura
  (topología, despliegue y operación), datos y seguridad, y código (arquitectura, pruebas, metodología, prácticas
  e interfaz). Cada conclusión es un hallazgo
  (`nilo explore:finding`) con la prueba que exige su clase; lo que no se pudo probar queda como no verificado.
- **Decisión.** `nilo explore:classify` lleva al Human-Gate, en un solo lote y en palabras de todos los días, lo
  que borra datos, apaga algo vivo, toca producción o cambia un repo, y cada mejora. Para cada uno dice qué es, la
  prueba y qué pasa si se hace.
- **Limpieza.** Con las respuestas, `nilo explore:apply` planifica sólo lo autorizado. Lo que cambia un repo va
  en units de código por tema, con commits por repo. Lo que necesita root, en un programa auditado con respaldo,
  prueba, recarga y vuelta atrás. Al final, una verificación hace humo de lo afectado.
- **Salidas.** La memoria por dimensión, el mapa del ecosistema, las validaciones, el despliegue y las rutas de
  interfaz que se probaron, y `EXPLORACION.md`, generado de los hallazgos, con lo urgente primero. Repetir la
  exploración marca lo resuelto.

`project:explore`, `docs:ensure` y las plantillas de documentos se retiraron en 18.0.0.

## Nilo a la vista

![El Observatorio de nilo view: tokens por proveedor en el tiempo, por modelo, caché aprovechada y la matriz rol × modelo](img/nilo-view.png)

`nilo view` abre en el navegador una página local y en vivo para seguir el trabajo sin leer ficheros: qué hace
Nilo ahora y qué viene, el flujo de seis fases con la actual marcada, el árbol de trabajo con su avance y el ciclo
de cada unit, cada delegación en carriles por rol, el Observatorio con el consumo de cada proveedor, modelo y rol,
la actividad agrupada por momento, las preguntas del
Human-Gate con el comando que responde cada opción, los hallazgos de la exploración por gravedad, la memoria y los
ficheros de Nilo (Markdown renderizado y JSON como árbol). Se actualiza sola con cada cambio de `.Nilo/`, y una
banda dice qué unit, run, delegación o pregunta cambió de estado.

`nilo view` la deja sirviendo en su propio proceso y te devuelve la terminal con la URL; `nilo view --stop` la
cierra.

Es de sólo lectura y sólo escucha en loopback. Lo que dice sale de los mismos lectores que `next`, `work:list`,
`delegation:list` y `human-gate:list` (`nilo view --json` imprime ese modelo). `nilo view --export FILE` deja un
solo HTML para compartir sin el repo. El orchestrator la ofrece una vez por sesión, y `next` trae su URL si hay una
abierta. Sustituye a `dashboard`, retirado en 13.0.0. El consumo que muestra sale del registro de consumo, el mismo
para todos los proveedores: el Observatorio lo reparte por proveedor, modelo y rol en el tiempo, dice cómo terminó
cada ejecución, lo cruza con rondas y auditorías, y lleva de cada cifra a su fuente.

La página se mueve sólo con lo que cambia (y nada con «reducir movimiento»): transiciones entre secciones,
contadores que suben desde su valor anterior, barras con inercia y una pregunta pendiente que late hasta que se
responde. Ctrl+K abre una paleta para saltar a cualquier unit, delegación, run o fichero, y la máquina del tiempo
pinta el trabajo como estaba en cualquier momento de la actividad. Las animaciones usan GSAP, que viaja dentro del
paquete con su versión, licencia y sha256 comprobados (`assets/view/vendor/`); la página no carga nada de fuera.

![La constelación del trabajo en nilo view: initiatives, fases, bloques y units en 3D, cada unit con el color de su estado](img/nilo-view-3d.jpg)

Las secciones Trabajo y Agentes ganan profundidad en 3D con Three.js, también dentro del paquete: la constelación
del trabajo, el río del flujo con el punto activo iluminado, las órbitas de los agentes de cada proveedor y, en el
detalle de una unit, su ciclo de código recorrido transición a transición. Cada escena se usa con teclado, enlaza su
equivalente 2D y un botón 3D/2D que se recuerda vuelve al plano; sin WebGL, con «reducir movimiento» o en la copia
exportada la vista va en 2D y lo dice.

## Units en paralelo, reservas y juicio por bloque

Lanzar varios agentes a la vez es el proceso normal. `next` da el lote lanzable (`launch`): las units listas de
la fase abierta, sin dependencias abiertas ni preguntas pendientes, y con write-sets disjuntos entre sí y con lo
que está en curso. Y describe todo lo que está en curso (`in_flight`, `blocks`), no una unit.

El write-set es una reserva, no una jaula. El developer que necesita un fichero fuera de él lo escribe si nadie
más lo tiene reservado: la ruta se suma a su reserva y su entrega dice por qué. En la reserva de otra unit el
gate deniega y nombra la unit y su agente, así que dos developers en paralelo no se pisan. Lo que cambió una unit
es lo que cubre su reserva. Un claim vive lo que vive su subagente.

Cada entrega de código se juzga en cuanto llega, sin esperar a las demás de su bloque. Si es de riesgo alto (`high`,
`critical` o `l5`), un auditor la toma (`claim --block`) y la juzga con `nilo code:block:audit`, con hallazgos
que nombran la unit culpable. Si no, Nilo corre su aceptación (a mano, `nilo code:block:accept --block REF`) y la salida
real de cada comando decide, sin lanzar un auditor. Con la última, el bloque se comprueba junto: la aceptación de las ya
cerradas y las validaciones del proyecto. Un FAIL devuelve al developer sólo esa unit; cada una tiene 3, después entra el debugger y, si sigue, la
sesión decide. Dentro del bloque, una unit de código empieza con la entrega de la hermana de la que depende; si escriben el mismo
fichero, espera a que se cierre. Con cada PASS, Nilo hace un commit por unit y por repo con lo de su reserva, y la unit queda en `DONE`. El debugger se
pide cuando hace falta, desde desarrollo o auditoría, sin gastar ronda. El bloque se juzga en un árbol aparte con HEAD y
lo de sus units, sin lo que otras llevan a medias; una falla de la suite que ya estaba (`preexisting`) se cita desde
otro bloque mientras su seguimiento siga abierto, sin otro debugger. Ampliar el alcance de una unit con `work:update`
no cierra su run: la entrega reprobada por el alcance vuelve a juzgarse.

## Agentes y modelos

El modelo y el esfuerzo de cada rol salen del perfil del proyecto (22.5.0): `economico`, `equilibrado` (por defecto:
developer y explorer en Sonnet 5.5 medium; orchestrator, debugger y UI/UX en Opus 5.5 high; auditor en Opus medium; hack
en Opus max) o `maxima-calidad`. `nilo profile:show` da la matriz efectiva y `nilo profile:set` la cambia o ajusta un
rol. La UI/UX con riesgo `low` baja a Sonnet medium. En Codex el perfil es el modelo de toda la sesión: sus subagentes
lo heredan, así que en la sesión interactiva Nilo lo recomienda y en los runs que lanza lo fija.
Delegar exige que el orchestrator declare, con evidencia, que el host y sus instrucciones lo permiten
(`nilo session:capability`); si no, informa `DELEGATION-BLOCKED`. Una sola admisión (`agent_runtime.limits`) deja como mucho 4 subagentes pesados
por proveedor y 2 runs externos, y respeta las pausas y la máquina. Todos corren sus
comandos largos en primer plano y sólo detienen sus propios procesos. Cada subagente arranca sin la conversación y relee el código,
así que lo caro es lanzar: por eso planifica la sesión, una tarea sin riesgo alto se cierra con su aceptación y
el Opus queda para juzgar, diagnosticar y diseñar.

- **Agente UI/UX** (`ui-ux`): dueño de todo lo que ve el usuario, lo diseña y lo implementa con creatividad
  desbordante. Las rutas de interfaz (`nilo ui:paths`) sólo las escribe él.
- **Agente hack** (`hack`): el adversario L5. Su prueba activa la autoriza el propietario en el Human-Gate.
- **Explorer** (`explorer`): explora el proyecto con sondas de sólo lectura y registra hallazgos; no cambia nada.
- **Agentes de otro proveedor** (21.2.0): si en la máquina está la CLI de otro proveedor (Claude, Codex, Gemini),
  el orchestrator le encarga una tarea concreta en la que es mejor, como imágenes y trabajo visual a Codex
  (`nilo external:list`, `nilo external:run`). Usa la cuenta del propietario en ese proveedor: desde 22.5.0 lo
  cubre su decisión permanente y no se pregunta por initiative (un «no» ya dado se respeta en su initiative). La tarea va por stdin, el proceso externo no hace de orchestrator y lo que produce
  queda en su run para que una unit lo integre. Desde 21.2.1, Nilo comprueba que el sandbox de Codex arranca en la
  máquina antes de usarlo, y un run `--write` que no deja nada sale `EMPTY`, no `COMPLETED`. Desde 21.3.0 la unit
  declara lo que necesita de otro proveedor (`needs_external`), el permiso se pide al planificarla y `next` propone
  el run antes de delegar su rol. Si ese proveedor se corta a medio trabajo (cupo agotado, sesión cerrada, proceso
  muerto), el run dice por qué, el proveedor queda en pausa y `next` reanuda su sesión, pasa a otro proveedor,
  hace esperar sólo esa unit o sigue sin el insumo, siempre con tope. Desde 21.5.0 cada run vive con su propio
  supervisor, desacoplado de quien lo lanzó: `--background` no bloquea la sesión, `nilo external:status` dice en
  qué está, `next` lo ve aunque la unit no lo declare y su final llega a la sesión. Desde 22.5.0, con dos CLIs, el
  developer y el explorer los ejecuta la que no es la principal cuando puede (hoy Claude, con Codex de principal):
  un run de rol que trabaja la unit como un subagente, con su claim, su reserva y su auditoría.
- **Sin rituales**: el hook de SessionStart abre la sesión del orchestrator, `init` y `upgrade` instalan los
  perfiles nativos `nilo-<rol>` de Claude Code, y en Claude Code un hook completa las credenciales (`--agent-id`,
  `--claim-id`, `--delegation-id`) de cada comando de Nilo desde el claim de quien llama, y el `--session-id` de la
  sesión. Ningún hook de Nilo concede permisos: la autorización sigue siendo del host.

## Contexto justo a tiempo, una sola fuente y una sola memoria

Cada agente recibe sólo lo que necesita cuando lo necesita. El hook de contexto reinyecta el estado sólo si
cambió; el adaptador es uno solo, `AGENTS.md`, que Codex lee y `CLAUDE.md` importa con `@AGENTS.md`, y los
prompts de rol son su núcleo, con el procedimiento en guías que `next` nombra y `nilo guide TEMA` imprime. Con
`NILO_AGENT=1` la salida de los comandos del ciclo es compacta, y `nilo brief --role ROL --id UNIT` da a cada rol
su contexto acotado.

La memoria del proyecto es la memoria automática del proveedor, llevada a `.Nilo/memory/`: su índice
`MEMORY.md` entra solo en cada sesión de Claude Code, y `AGENTS.md` lleva a Codex a él. Nilo la cura:
`nilo memory:add` escribe un hecho por fichero con las fuentes que cita y su sha256, y una línea por entrada en
un índice que cabe en lo que el proveedor carga (200 líneas, 25 KB). El PASS de un bloque marca obsoletas las
entradas que citan lo que commitea si su contenido cambió, y `next` propone ponerlas al día; `nilo memory:list`
dice además las duplicadas y lo que cambió fuera del flujo. Los briefs citan las entradas que hablan de lo que la
unit toca. El índice propio de Nilo (`index`, `find`, `outline`, `related`, `where`) y `nilo mcp` se
retiraron en 17.0.0.

## Perfil del propietario y cuenta Git por repo

El propietario tiene un perfil: `~/.nilo/OWNER.md` con su identidad y sus cuentas Git, y el perfil privado del
proyecto `.Nilo/OWNER.md`, con su nombre, contacto, organización, ubicación, zona horaria y redes. El perfil del
proyecto prevalece sobre el de usuario; Nilo comprueba que Git ignore el archivo y que no esté rastreado antes de
escribir datos personales. Sin repositorio Git no hay archivo que publicar. `nilo owner:show` agrupa la identidad,
el contacto y las redes. Para actualizar varios campos, guarda un objeto JSON en un archivo privado dentro de la
instalación y ejecuta `nilo owner:set --scope project --from RUTA --apply`; sin `--apply` muestra la vista previa.
El contexto de agentes sólo lleva nombre y alias; el feedback no adjunta el perfil. Sus preferencias de trabajo van en la memoria del proyecto
(`nilo memory:add --type feedback`). Sólo `nilo owner:set` lo escribe: el write-gate de Claude deniega editarlo y
una edición a mano lo deja en deriva hasta reconfirmarlo. Una decisión queda a nombre del agente que actúa
(`approver.source: agent`) o de quien nombre `--approved-by`, nunca del perfil.

`nilo git:identity:apply --apply` ata cada repo de la instalación a su cuenta de GitHub con configuración local, sin
`gh auth switch`; `git:hooks:install`, el hook de Claude y `next` avisan antes de que salga un commit o un
push con la cuenta equivocada, y `git:identity:check` corrige los commits sin publicar.

`work:add --from FILE` valida una unit entera de una vez, y los errores salen estructurados con
`--json-errors` o `NILO_JSON_ERRORS=1`.

## Feedback de instalaciones consumidoras

El canal remoto de feedback está cerrado desde 1.0.22. `nilo harness:feedback` compone el mismo informe: secretos y
datos del perfil redactados, las versiones del launcher y del `.Nilo`, y la cabecera de contenido no confiable. Lo
guarda en `NILO_HOME/feedback/`, fuera del proyecto, y dice que se envíe a quien te entregó Nilo.
`harness:feedback:list` enseña los informes guardados en la máquina. No lanza `gh` ni nada que salga de ella.

## Servicios de prueba

La aceptación y las validaciones corren sin propuesta ni aprobación. Una prueba que necesita un servicio (p. ej. PostgreSQL) lo levanta y lo para en su propio comando (p. ej. con `docker compose`). Si un claim de developer se liberó antes de registrar una ronda, use `nilo code:run:recover --id UNIT --agent-id ID --claim-id UUID --delegation-id UUID --reason TEXT`.

## Varios repos bajo una instalación

Hay un solo modo: se instala Nilo una vez en la raíz de trabajo y cubre todos los repos que hay bajo ella (lo que
distingue a cada proyecto lo descubre la exploración). Una unit lee y escribe en cualquiera de ellos; Nilo mide cada
ruta en el repo git más cercano que la contiene (o con instantáneas en la raíz, si no es un repo), y con el PASS hace un
commit por unit en cada repo que tocó, con la cuenta Git de ese repo. Fuera de la instalación, o dentro de otra
instalación anidada, no se escribe. Las pruebas corren en el host.

## Lo que la CLI escribe en .Nilo

Una tabla dice quién escribe cada área de `.Nilo/`. Un agente redacta los borradores de los comandos
(`.Nilo/runtime/planning/`), la evidencia, los hallazgos de la exploración, la memoria, `docs` y lo que produce
un agente de otro proveedor en el `out/` de su run; lo demás
(instantáneas, claims, runs, hooks, configuración, el perfil del propietario) sólo cambia con la CLI, y el gate de
escritura lo deniega con el comando que lo cambia. Lo que se cambia por fuera, por Bash u otro proceso, se detecta al
leerlo: el almacén de trabajo y el de instantáneas llevan su diario (`WORK-STORE-OUT-OF-BAND`,
`SCM-STORE-OUT-OF-BAND`), y `doctor` y `next` comparan los hooks con los que genera Nilo (`AGENT-HOOKS-DRIFT`,
`nilo agents:hooks:sync --apply`). Eso hace visible el atajo; no resiste a quien falsifica a propósito con el mismo
usuario del sistema, porque la CLI corre como el agente. La barrera dura (otro usuario, sandbox, permisos) es del host.

## Distribución de una sola vía

El producto fluye del productor al consumidor mediante un artefacto publicado y
verificado. La instalación no incluye identidad del productor, credenciales,
remotos configurados, automatizaciones de desarrollo ni una ruta integrada para
alterar el origen del producto.

Una copia local siempre puede ser editada por quien controla su disco. Eso no la
convierte en el producto ni le concede una vía para cambiar su origen. Para
actualizar, el consumidor instala la versión posterior que el productor publica en npm (`nilo update --apply`).

## Cambio incompatible

Esta es una migración major: el paquete es `nilo-cli` y el único comando
distribuido es `nilo`. No hay alias, wrapper ni ruta de transición para la
identidad anterior.

5.0.0 añade un segundo corte. Toda unit nace en una posición del árbol
—Initiative → Phase → Session → Block → Unit— y `work:add` rechaza la que no la
declare. No hay flag de bypass ni modo permisivo. Las units creadas antes
siguen legibles, pero `close` las bloquea hasta reubicarlas (hoy, `work:update`);
`work:placement` lista lo que falta.

7.0.0 hace estándar el árbol. Sólo la initiative lleva nombre, un slug que dice
qué es; Nilo numera lo demás por initiative desde `000`
(`P-000/S-001/B-009/U-000`) y la referencia de una unit es `<initiative>/U-000`.
Cada fase admite un solo tipo de trabajo (`analisis`, `diseno`, `desarrollo`,
`verificacion`, `entrega`), cada nivel declara lo que lo define y tiene tope, y
un solo validador lo hace cumplir en toda escritura del plan. `upgrade` renumera
los árboles anteriores sin tocar ninguna evidencia y los marca para
reestructurar. La statusline pinta en dos líneas quién tiene el trabajo, dónde
está en el árbol y cuánto consume la sesión.

7.1.0 corre la suite del proyecto una vez por bloque, no una vez por unit: cada
unit certifica con su aceptación y la última del bloque corre la regresión. El
runner ve un repositorio hermano en su ruta del host, y una dependencia enlazada
que no ve bloquea como infraestructura sin gastar rondas. `code:run:try` deja al
developer correr la aceptación donde se audita. La sesión trabaja una initiative
y `next` la sigue, el gate de escritura mira todos los claims vivos y el claim
del planner sólo escribe su initiative.

8.0.0 quita la burocracia que ataba al propietario a la terminal. Las firmas
(`owner:key:init`, `owner:sign`, `owner:revoke`, `owner:waive`,
`owner:attest-evidence`), las esperas (`await:owner`) y los permisos por comando
se retiran. Lo que sólo él decide es una pregunta del Human-Gate de la
initiative, y el resto lo deciden los roles del flujo. `upgrade` convierte los
gates, esperas, decisiones y registros firmados de 7.x sin perder ninguno.

9.0.0 hace rápido el trabajo en paralelo. Se retiran la certificación y sus
recibos, las propuestas y aprobaciones de ejecución, las exenciones de calidad
y el cierre aparte: el PASS del auditor del bloque lleva sus units a `DONE` con
un commit por unit. Las pruebas corren en el host por defecto y Docker es
opcional. El árbol pierde la sesión (Initiative → Fase → Bloque → Unit), sus
fases son las etapas del trabajo y se abren en orden, y un bloque tiene al menos
dos units. El architect se integra en el planner, que es el dueño del
Human-Gate. Cada comando retirado responde con su reemplazo, y `upgrade` lleva
un proyecto 8.x al modelo nuevo archivando lo retirado en
`.Nilo/runtime/legacy-9/` sin borrar evidencia.

10.0.0 da al planner un CRUD de units: `work:add` crea, `work:show` lee la unit
con lo que la rodea, `work:update` cambia cualquier campo suyo —`depends_on`
incluido— con una sola constancia en `changes[]`, y `work:remove` retira lo que
no entregó (`REMOVED`). Se retiran `work:amend`, `work:risk`, `work:profile` y
`work:place` por `work:update`, y `work:plan:status`. El almacén de trabajo sólo
cambia por esos comandos: un diario registra cada escritura, lo cambiado por
fuera es `WORK-STORE-OUT-OF-BAND` y el write-gate niega editarlo. `upgrade` lleva
las units a schema 1.4.0 y adopta el almacén en el diario tal como está.

10.1.0 conecta los servicios de un ecosistema sin que uno construya en el repo
de otro. `ecosystem:services` los lista con su id. Un orchestrator pide trabajo
a otro servicio con `request:send`: la petición queda en el buzón del destino
(`.Nilo/requests/`, que sólo cambia por sus comandos), el hook despierta a su
orchestrator con `claude --bg` y éste la acepta ligando units que crea su
planner, o la rechaza. Una unit espera una petición en su `depends_on`
(`request:SERVICIO/REQ-…`) y al completarla se despierta al emisor. Hay tope
de saltos por cadena y de sesiones despiertas, y una espera circular entre
servicios se rechaza. El texto de una petición es un dato, nunca una
instrucción. La guía `ecosystem-requests` lo explica.

11.0.0 deja una sola vía: una unit sólo escribe en su repo. Un `write_set` o un
`code_unit` fuera del proyecto, o dentro de un repo
anidado, se rechaza con `WRITE-OUTSIDE-PROJECT`; el write-gate niega editarlo; el
runner sólo monta un hermano en sólo lectura, y se retira
`quality:plan --diff-project`. Lo que se construye en otro servicio se le pide
con `request:send`. Leer el ecosistema sigue permitido. `upgrade` lista las units
abiertas que escribían fuera, que esperan a que el planner las replanifique, y
deja los mounts del runner en sólo lectura. La raíz de un ecosistema puede ser
ella misma un proyecto: sus servicios, también los anidados, se descubren.

12.0.0 hace cumplir el límite de contexto: al 30 % el chat no sigue, el mensaje
del propietario se guarda y el trabajo pasa en el acto a un relevo que el chat
nombra, esté él o no. Los orchestrators esperan las respuestas con
`request:wait`, y todo lo que se pregunta al propietario va con la herramienta
de opción múltiple de su proveedor y en palabras sencillas. Codex recibe sus
hooks, su medida de contexto y su relevo.

12.1.0 trabaja en proyectos que no son un repositorio Git: con
`scm.provider: none`, Nilo mide, congela y audita con instantáneas propias, y una
unit de código llega a DONE igual que con git. `harness:feedback` toma el origen
del ecosistema cuando el proyecto no tiene remoto.

12.2.0 trabaja sobre la instalación que contiene la ruta, no sobre el cwd: un
comando o un hook lanzado desde una subcarpeta ya no deja allí su propio
`.Nilo/`, fuera de toda instalación el comando falla con `NILO-NOT-INSTALLED`
sin escribir nada, y `upgrade` retira los `.Nilo/` dispersos que dejaron las
versiones anteriores. Las sesiones que Nilo abre se llaman
`nilo-<servicio>-peticiones` o `nilo-<servicio>-relevo-<n>`, y
`agents:sessions` dice de qué servicio es cada una, dónde trabaja y qué
peticiones atiende. La sesión despertada recibe su petición con su primer
mensaje.

13.0.0 retira lo que el flujo no llamaba: el Quality Plan (`quality:plan|run`; las validaciones registradas las corre
la auditoría del bloque), los conectores, el registro de skills y el rol `skill-curator` (las skills son del
proveedor), el storage de señales y `logs:*`, `usage:*`, el catálogo de knowledge, sus hechos y `context:build`
(queda `knowledge:init`, el localizador del ecosistema), `dashboard` y `status:consumer`, el runner Docker con su
aprovisionamiento (las pruebas corren en el host) y `setup` (lo informa `init`). Cada comando retirado responde con
la versión y su reemplazo. `upgrade` archiva byte a byte su estado y el `config.json` de antes en
`.Nilo/runtime/legacy-13/` y deja el config en su forma 3.0.0; un proyecto anterior a 11.0.0 sube primero con 12.x.

15.0.0 deja un solo flujo. El orchestrator escribe la unit de un pedido suelto sin planner, un bloque de una unit se
lanza y se audita, y lo aprobado se despliega después del PASS con el comando del proyecto, autorizado una vez en el
gate del proyecto (`@proyecto`). Se retiran flash (`flash:*`), el límite del 30 % de contexto con la retención de
mensajes del propietario, y el relevo (`relay:status|stop`, `agents:sessions`): la sesión sigue con la compactación
del proveedor y `next` se reinyecta al compactar. Quedan la autonomía por Stop (`nilo autonomy:hook`) y el parte de
ausencia, ahora `nilo report`; `HANDOFF.md` se escribe sólo al pedirlo (`nilo generate --handoff`). `upgrade` archiva
los flashes, los mensajes retenidos y la cadena de relevos en `.Nilo/runtime/legacy-15/` y dice lo que quedó abierto.

16.0.0 deja un solo modo para cualquier proyecto: sin `standalone` ni `ecosystem`, una instalación por raíz de
trabajo y units que escriben en los repos que hay bajo ella, con un commit por unit y por repo y la cuenta de cada uno.
Se retiran las peticiones entre servicios (`request:*`, el buzón, el despertar y `request:` en `depends_on`),
`ecosystem:services`, `knowledge:init` y `knowledge` del config. `upgrade` archiva el buzón y el localizador en
`.Nilo/runtime/legacy-16/` y dice las peticiones abiertas; en la raíz de un ecosistema de antes (instalada con
`nilo init`) archiva la instalación de cada servicio y dice lo que cada uno tenía abierto.

19.0.0 hace de la initiative lo que llega sola a producción. Una initiative nueva declara el único problema que
resuelve y qué ve el propietario cuando termina (`--initiative-purpose` y `--initiative-release`, o
`initiative_purpose` e `initiative_release` en `--from`), y `work:add` y `work:plan:write` la rechazan sin ellas.
Una unit ya no depende de una unit sin terminar de otra initiative (`WORK-DEPENDENCY-CROSS-INITIATIVE`): van en la
misma initiative o la que aprovecha a la otra funciona sin ella. `upgrade` marca para reestructurar las initiatives
vivas que no lo declaran, que siguen trabajando sus units, y `validate` avisa las dependencias cruzadas que ya había.
`work:review` y `nilo view` muestran qué resuelve y qué publica cada initiative (guía `initiatives`).

20.0.0 paga menos por lanzar agentes. Medido en un proyecto real, el planner era cerca del 35 % de todo el consumo
y el auditor cerca del 23 %. Se retira el planner: la sesión del orchestrator planifica cualquier unit y árbol,
escribe el Human-Gate y decide escalaciones, runs sin arreglo y units bloqueadas (guía `planning`), y las
credenciales del planner se rechazan con `PLANNING-AUTHORITY-PLANNER-RETIRED`; se retiran `claim:planning` y
`--planning-context`. La exploración pasa al `explorer`, una unit por grupo de dimensiones. El auditor sólo juzga
los bloques con una unit de riesgo alto; los demás los cierra su aceptación con `nilo code:block:accept`. Cada rol
tiene un modelo fijo (developer y explorer en Sonnet medium) y la unit ya no lo baja. `upgrade` lleva las units
del planner a la sesión (al explorer en una fase de exploración), quita su prompt y su perfil nativo, archiva sus
claims y delegaciones vivos en `.Nilo/runtime/legacy-20/` y regenera los perfiles nativos.

20.1.0 quita lo que una sesión real pagó de más (#92). Un subagente que se detiene y se reanuda cuenta una vez en
`metrics:subagents` y en la statusline. Los patrones de ruta se comparan con la semántica del glob, así que
`src/x/*/y.css` sólo reserva lo que nombra, y `work:add` dice qué recorta cada `forbidden`. Lo que ya estaba sin
trackear al abrir el run no cuenta en la entrega si no cambió. Ampliar el alcance con `work:update` no cierra el
run. Los ficheros de entrada se nombran como en cualquier CLI y una unit sin `risk` toma el mínimo de su alcance. El
bloque se juzga en un árbol aparte, sin el trabajo a medias de otras units, y una falla `preexisting` se cita desde
otro bloque sin otro debugger. UI/UX con riesgo `low` va en Sonnet, como mucho 4 subagentes Opus viven a la vez y
todos esperan sus comandos en primer plano.

20.2.0 guarda la identidad privada del propietario en el perfil del proyecto, permite actualizarla por lote y
la muestra en la vista local. Git debe ignorar el perfil y no rastrearlo; los agentes reciben sólo nombre y alias,
y feedback protege los valores conocidos del perfil al publicar informes y comentarios.

21.0.0 hace verificable la integración con Codex y cambia el contrato de sesión y delegación. La capacidad de
delegar empieza desconocida y se declara con `nilo session:capability`; `delegation:add` devuelve una delegación
`PREPARED` con la llamada completa de su superficie y pasa a `DISPATCHED` con `delegation:started` (desde 1.7.0, en Claude Code lo anota el hook de `Agent`). `AGENTS.md`
lleva un bloque gestionado que conserva las instrucciones ajenas, los hooks de Codex funcionan en Windows y piden
otra aprobación en `/hooks`, y la identidad de cada sesión es un hash de su `session_id`. El write gate y el hook de
credenciales dejan de autoaprobar herramientas. La [matriz de compatibilidad](agent-delegation.md#compatibilidad-por-host)
separa lo verificado en un host real de lo simulado y lo pendiente.

21.1.0 cierra los issues abiertos. Dentro de un bloque, la reserva de una unit entregada no retiene a su hermana
(#90). Sin git, la instantánea se lee con el límite de repos de ahora y deja las credenciales como entorno, y
`scm:status` y `scm:commit` dicen el repo de cada ruta (#93). Y el gate deniega lo que en `.Nilo/` sólo cambia la
CLI, el almacén de instantáneas lleva su diario y los hooks se comparan con los que genera Nilo (#95): un agente
que escribía con Edit en `.Nilo/runtime` o `.Nilo/config.json` recibe el comando que lo cambia, y un proyecto
sin git necesita `upgrade --apply` para sembrar el diario de `.Nilo/scm`.

21.2.0 deja que el orchestrator encargue una tarea concreta a la CLI de otro proveedor instalada en la máquina
(Claude, Codex, Gemini) con `nilo external:run`, con el permiso del propietario pedido una vez por initiative en su
Human-Gate y sin retener units. `upgrade --apply` instala la guía `external-agents` y actualiza el adaptador y los
hooks: en Codex hay que volver a aprobarlos en `/hooks`.

21.2.1 arregla lo que reportó un proyecto real. Un repo anidado iniciado y sin commits ya no impide montar el árbol
del bloque: su carpeta queda vacía (#96). Antes de lanzar un run de Codex, Nilo comprueba que su sandbox arranca en
la máquina, y un run `--write` que no deja nada sale `EMPTY` (#97). Una unit de código se puede reasignar al agente
UI/UX con `nilo work:update` (`{"assigned_role": "ui-ux"}`). `upgrade --apply` instala el prompt del developer y
las guías nuevas.

21.3.0 hace predecible cuándo se usa otro proveedor y qué pasa si se corta. La unit declara lo que necesita
(`needs_external`), el permiso se pide al planificarla y `next` propone el run antes de delegar su rol. Un run dice
por qué terminó (cupo agotado, sesión cerrada, proceso muerto…), el proveedor agotado queda en pausa y `next`
reanuda su sesión, pasa a otro proveedor, hace esperar sólo esa unit o sigue sin el insumo, siempre con tope. En un
servidor donde el sandbox de Codex no arranca, el propietario puede autorizar que trabaje sin él (#97).
`upgrade --apply` lleva las units al schema 1.6.0 e instala el prompt del orchestrator y las guías nuevas.

21.4.0 dice por qué no arranca ese sandbox, con hechos de la máquina, y propone primero el arreglo seguro (#98). En
Ubuntu 23.10 en adelante es un perfil de AppArmor sólo para bubblewrap: Nilo lo deja escrito, con los pasos para
quien administra la máquina, cómo deshacerlo y el riesgo de cada salida. El rechazo del run, la pregunta del
Human-Gate y `next` lo recomiendan antes que trabajar sin aislamiento. No autorizar es esperar a ese arreglo, y
`nilo external:list` lo vuelve a observar. `upgrade --apply` instala las guías nuevas.

21.5.0 hace que un run de otro proveedor no dependa de quien lo lanzó (#99). Corre con su propio supervisor, así
que sigue aunque se cierre la herramienta que lo lanzó, y su final queda en su registro. `external:run
--background` devuelve el run al instante y `nilo external:status` dice en qué está, sin mirar la tabla de
procesos. `next` ve los runs aunque la unit no declare `needs_external`: la unit espera mientras su run vive y, al
terminar, propone leer su informe antes de delegar su rol. El contexto de la sesión avisa una vez de cada run que
termina, y `nilo view` los muestra junto a los subagentes. `upgrade --apply` instala el prompt del orchestrator y
la guía nueva.

22.0.0 junta todas las máquinas del propietario en un hub Git privado y retira el trabajo sobre otra máquina por
ssh. `nilo explore:probe --host` ya no existe (`PROBE-HOST-RETIRED`): cada máquina se inspecciona con su propio Nilo
y lo publica en su ficha, y lo que se necesita de otra es una initiative compartida (`nilo initiative:share`) que esa
máquina trabaja con su cuenta. Las sesiones llevan reglas de denegación de `ssh`, `scp` y `rsync`. `upgrade --apply`
da al proyecto su identidad estable, registra la máquina, lista las sondas que se tomaron por ssh (se conservan como
evidencia) y propone `nilo hub:join`. Guía `hub`.

22.1.0 junta en un solo registro de consumo lo que gasta cada agente de cualquier proveedor
(`.Nilo/runtime/metrics/usage.jsonl`). Los subagentes de Claude, la sesión principal de Claude o de Codex al
terminar cada turno, y cada run externo o sesión desatendida al cerrarse dejan su uso con proveedor, modelo, rol,
unit y final, en un vocabulario de tokens que no es el de un solo proveedor. Se mide lo que el proveedor informa y
nunca se estima: lo que no tiene un formato contrastado (Gemini) queda sin medir con su motivo, y el coste sólo
aparece si el proveedor lo da. `metrics:subagents`, `nilo metrics` y la statusline leen de ahí, y `upgrade --apply`
pasa al registro las métricas de `subagents.jsonl`.

22.2.0, 22.3.0 y 22.4.0 cambian sólo la vista, y se publican juntas en 22.4.0. `nilo view` gana el Observatorio
(el consumo de cada proveedor, modelo y rol en el tiempo, leído del registro de consumo), se lanza en su propio
proceso (`nilo view --stop` la cierra), anima sólo lo que cambia con GSAP, trae paleta de comandos (Ctrl+K) y
máquina del tiempo, y abre escenas 3D con Three.js en Trabajo y Agentes, con un botón 3D/2D que se recuerda. GSAP y
Three viajan dentro del paquete con su licencia y sha256 comprobados, así que el tarball crece de unos 0,9 MB a unos
1,6 MB. No hay nada que migrar: `upgrade --apply` sólo repone la guía `view`.

22.7.0 publica también 22.4.1 y 22.5.0. 22.4.1 hace que la autonomía trabaje en un servidor Linux (la sesión
desatendida vive en su propia unidad de systemd, el timer lleva su PATH y su linger, y la instalación se prueba por
el propio timer) y arregla de raíz la configuración, el lanzamiento, la admisión, las lecturas de `next` y las
métricas. 22.5.0 trae los perfiles de modelos (`nilo profile:show`, `nilo profile:set`), los roles developer y
explorer en la otra CLI, los resultados por perfil y ejecutor y una sola admisión (`agent_runtime.limits`). 22.7.0
propone la autonomía, la instala en un paso (`nilo autonomy:setup`) y la deja en un horario diario en la zona del
propietario. `upgrade --apply` deja el proyecto en el perfil `equilibrado`, lleva `max_parallel_opus` a
`agent_runtime.limits` y reescribe las hooks con SessionEnd.

22.8.0 hace que el código del flujo respete la arquitectura que elige el propietario y se reorganice en vez de
acumularse. Cada app (y el ecosistema) puede tener un contrato de arquitectura (`.Nilo/architecture/`) que sólo
escribe su respuesta: la exploración la detecta y la pregunta con alternativas reales (`nilo architecture:propose`),
adoptarla es una unit de refactor que instala su comprobación, `work:add` rechaza un archivo nuevo fuera de su lugar
y la aceptación de cada bloque corre su `check` sea cual sea el riesgo (guía `architecture`). La talla de una unit
cuenta lo que pesa lo que toca, `nilo inspect` abre los archivos que acumulan como hallazgo, una unit puede ser una
reorganización (`intent: "refactor"`, aceptación en base y candidato) y `nilo structure:check` es un límite de tamaño
con trinquete. Codex ejecuta el developer y el explorer con la misma protección que un subagente cuando el
propietario confió el proyecto y aprobó los hooks de Nilo (Nilo lo observa y nunca lo escribe), con el aislamiento
que él configuró en su CLI (`external.confinement: "restricted"` vuelve al sandbox); una unit de código ya no se
trabaja con un run de capacidad en `out/`. `upgrade --apply` instala el `PreToolUse` de protección en
`.codex/hooks.json`, que Codex vuelve a pedir aprobar en `/hooks`.

## Instalar y actualizar desde npm

Desde 1.0.22 Nilo se publica en npm como `nilo-cli`:

```text
npm install -g nilo-cli
nilo --version
```

Para actualizar, `nilo update` dice si hay una versión nueva y `nilo update --apply` la instala en el mismo prefijo
que el CLI. Después dice qué proyectos necesitan `nilo upgrade` (el actual y los del hub), con su preview; nunca
corre `upgrade` por su cuenta. No hace falta mirarlo a mano: al abrir sesión, el hook consulta el registro como
mucho una vez al día, y `next` avisa a la sesión del propietario con `update_available`. Instalar es del
propietario: una sesión desatendida no lo hace. Desde npx, `npx nilo-cli@latest` ya trae la última.

La [guía de actualización](private-organization-updates.md) cubre la instalación inicial, el reemplazo, el
paso desde un tarball privado y la recuperación. El [recorrido de release](private-release-updates.md) dice
cómo se publica: el mismo tarball verificado, con la integridad del registro comprobada.

## Numeración

1.0.22 sigue a 22.8.0: la numeración empezó una línea nueva en la que el número que más avanza es el último.

- **El último número** sube en cada release: arreglos y funcionalidades que añaden sin romper.
- **El del medio** sube cuando cambia un contrato público de forma que se nota: un comando quitado o renombrado,
  una migración incompatible o un flujo distinto.
- **El primero** sube sólo por decisión del propietario, como hito del producto.

El manifest de cada proyecto guarda la línea de su versión (`product.release_line`), y Nilo ordena por ella: un
proyecto en 22.x cuenta como anterior a 1.0.22 y `upgrade` lo sube. Los tags de release son `nilo@X.Y.Z`.


## Tres flujos distintos

No confundas instalar el CLI, preparar el entorno y montar Nilo en un proyecto:

| Objetivo | Comando | Interacción |
|---|---|---|
| Instalar el CLI | `npm install -g nilo-cli` | npm instala el paquete; Nilo no muestra un asistente. |
| Montar Nilo en el proyecto | `nilo init --project PATH ...` | No interactivo: primero usa `--dry-run`; luego informa qué creó, preservó o reemplazó, y lo que falta del entorno (Node 20, git, GitHub CLI) con cómo tenerlo. |

`init` no instala herramientas: dice lo que falta y para qué lo usa Nilo. Las instrucciones que reemplaza
(`CLAUDE.md`, `AGENTS.md`) las guarda antes, byte a byte, en `.Nilo/runtime/replaced-instructions/`; después
`AGENTS.md` lleva el adaptador y `CLAUDE.md` sólo lo importa.

Para montar o actualizar el estado de un proyecto, revisa primero su árbol de
trabajo y no descartes cambios locales:

```text
nilo init --project /path/to/project --name Example --dry-run
nilo init --project /path/to/project --name Example
nilo validate --project /path/to/project --scope integrity
git diff --check
```

Un proyecto que no es un repositorio Git (la raíz que agrupa varios repos, código
heredado que se retirará) se instala igual: `init` lo detecta y lo deja con
`scm.provider: none`, y Nilo mide, congela y audita con instantáneas propias en
`.Nilo/scm/`. `nilo scm:status` dice qué está sin congelar, por repo, `nilo scm:commit`
congela rutas (y dice qué commit hizo cada repo) y `nilo scm:use --provider git|none` cambia de proveedor.
Lo guardado se lee con el límite de repos de ahora: una carpeta que pasó a ser repo ya no es de la raíz. Los
ficheros de credenciales (`.env*`, claves privadas) son entorno, como lo que git ignora: no se miden ni se
congelan, y el árbol del bloque los copia.

Para actualizar un `.Nilo/` ya montado, usa `nilo upgrade` y revisa su preview;
`init` no sustituye esa migración.

## Capacidades actuales

- `validate --scope integrity` verifica el candidato atribuible; `--scope global-health` es diagnóstico global.
- El juicio (auditoría o aceptación) corre la aceptación de cada unit al entregarse y, una vez por bloque, las
  validaciones del proyecto que pide el riesgo (`unit` salvo en `docs`, `integration` desde `high`). Una categoría
  sin validación registrada no detiene nada: abre un seguimiento del bloque para la sesión. Si la suite falla con
  todas las units en PASS,
  el bloque espera el diagnóstico del debugger (`code:block:diagnose`) sin gastar rondas.
- Antes de probar, Nilo compara el lockfile con lo instalado; si difieren, el fallo no se carga al candidato y
  el resultado nombra el comando de instalación del proyecto. Nilo no instala.
- Con `isolation: host` la ejecución queda registrada como `unit-local-host`, sin aislamiento verificado.
- `code:*` valida units de código y registra el flujo developer → juicio del bloque → debugger con alcance y
  rondas persistidas. Lo que entrega una unit es lo que cubre su reserva y difiere de su base, commiteado o no, y
  devolver una ruta a la base deja de contar. Cada unit tiene 3 FAIL; después, el debugger (2 sesiones por run)
  y, si sigue, la sesión del orchestrator.
- `code:block:audit`, `code:block:accept` y `code:block:show`: un auditor para lo entregado de riesgo alto y la
  aceptación para lo demás (si sólo hay riesgo alto, `code:block:accept` responde `BLOCK-NEEDS-AUDITOR`);
  la culpable sola de vuelta al developer, las que dependen de ella esperando sin gastar ronda y, con cada PASS, un
  commit por unit y por repo.
- La evidencia que fijó un finding y ya no se puede recuperar (fijada antes de 5.20.1, sin copia) se restaura con
  el contenido que se fijó; una pérdida que un auditor atestó hasta 12.x queda como aviso que lo nombra, nunca como
  verificada.
- Una auditoría se sostiene en los dos sentidos: un check en PASS exige `observed` y `evidence`, no sólo el
  FAIL. Los `direct_tests` del implementador se guardan como lo que son —declaración que el arnés no
  ejecutó— y se contrastan con la única ejecución real cuando declaran el mismo comando.
- Una unit declara `deliverable: code|report`; una unit de código no entrega un informe, porque se juzga
  ejecutando su aceptación. El modelo no depende de la unit: es del rol.
- Una pregunta del Human-Gate retiene sólo las units que afecta y hasta el paso que declara; ninguna unit llega
  a `DONE` por encima de una pendiente. `next` sigue con el trabajo libre y, si todo espera, pide preguntar el
  lote.
- La integración de agente está activa por defecto: `init` la instala y `upgrade` la activa. Instala los hooks
  de reanclaje y autoriza los comandos de Nilo con una sola regla, `Bash(nilo:*)`, para que el flujo no pida
  permiso paso a paso. Reinyecta el estado sólo cuando cambia, lleva la memoria automática a `.Nilo/memory/`
  (`autoMemoryDirectory`), mide el contexto real con su statusline, guarda las métricas de cada subagente, fija la sesión principal en el modelo del orchestrator de su perfil e instala los perfiles nativos de cada rol. Va a `.claude/settings.local.json`; `nilo agents:integration --remove` la quita.
- Nilo sigue sin el propietario: mientras haya un paso que no es preguntarle el Human-Gate y el trabajo avance, la
  sesión continúa. El contexto no corta nada: la compactación es la del proveedor y `next` vuelve al compactar. A la
  vuelta, `nilo report` le dice qué pasó; `nilo agents:autonomy --off` lo desactiva.
- Con Codex también: `agents:integration` escribe `.codex/hooks.json` (autonomía y apertura de sesión) y
  `.codex/config.toml` (la herramienta de preguntas y el proveedor). Codex los carga en un proyecto de confianza
  y tras aprobarlos en `/hooks`, otra vez cuando un `upgrade` los cambia; su contexto se mide con su propio
  registro. Codex no tiene reanclaje por turno, registro de subagentes, credenciales, write gate ni identidad Git
  de Nilo: `nilo agents:doctor` lo declara por proveedor.

- `claim` reserva una unit de trabajo (o, con `--block`, un bloque entero); `nilo claims` los muestra.
  Planificar no toma claim: la autoridad es la sesión del orchestrator, y `claim:planning` se retiró en 20.0.0.
  Un claim no se renueva: vive lo que vive su subagente, y su TTL de 4 h es sólo una red. Si `release` rechaza la operación, el
  claim permanece activo: Nilo valida antes de mover o revocar el archivo.

El directorio `.Nilo/` es estado local del proyecto, no la identidad del
producto ni documentación distribuida por este paquete.

## Operación y arquitectura

- [Triage de feedback](feedback-triage.md): publica feedback redactado
  desde repositorios consumidores identificados y define cómo clasificarlo.
- [Arquitectura del producto](product-architecture.md): fronteras de
  dominios, estado, instalación, flujo de trabajo y garantías que Nilo sí y no
  ofrece.
- [Delegación de agentes](agent-delegation.md): matriz de modelos fija
  por rol, perfiles nativos, capacidad y protocolo de lanzamiento, credenciales
  resueltas, agentes UI/UX y hack, Codex y la matriz de compatibilidad por host.
