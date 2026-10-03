# Nilo 8.1.0

![Símbolo de Nilo: garza geométrica en vuelo](assets/nilo-heron.svg)

Gobernanza portable para proyectos `standalone` y raíces `ecosystem`. Este
repositorio construye el producto; el paquete instalado lo consume.

## Trabaja solo: Human-Gate, sin permisos y modo flash

Nilo no ata al propietario a la terminal. Lo único que le pregunta es el **Human-Gate** de cada initiative: las
decisiones que sólo él puede tomar, declaradas por el planner al planificar y preguntadas en lote, por
adelantado, con la herramienta de opción múltiple (`nilo human-gate:list`, `human-gate:answer`). Una pregunta
sin responder sólo retiene las units que afecta; el resto del trabajo sigue.

No hay permisos ni firmas. La integración autoriza `Bash(nilo:*)` con una sola regla, y cada comando vuelve a
comprobar claim, delegación, alcance y aislamiento. El gate de escritura no pregunta: deja escribir dentro del
write-set y fuera de él deniega con el comando que lo arregla. Las decisiones del flujo son de sus roles. El
architect propone la validación que falta, el planner o el architect deciden una escalación y el auditor
independiente exime una categoría que no aplica. La calidad la garantizan los agentes, las pruebas, el runner
y la auditoría, no una passphrase.

Nilo instala lo que necesita cuando lo necesita: `nilo tools:ensure docker|runner --apply` instala Docker si falta y
construye la imagen del runner desde la toolchain del proyecto. Lo que exija privilegios del sistema entra en el
Human-Gate y sólo retiene la certificación.

Una urgencia de última hora abre un **flash** (`nilo flash:start`): Nilo investiga, el developer codea con una
prueba concreta y el orchestrator despliega sin commit ni push, dejándolo documentado. Después el architect
verifica y abre una unit de revisión que va directa al auditor. Con PASS se commitea y se pushea; si no, vuelve
al developer.

## Units en paralelo y auditoría por bloque

Varias units de un bloque se desarrollan a la vez en el mismo árbol. Lo que una hermana escribe en curso no es
del candidato de otra, tampoco en una ronda registrada con 8.0.0 que se audita después de actualizar: se atribuye
con quien escribía al registrarla. Una ronda que gastó un falso positivo de alcance del arnés se devuelve con
`nilo code:run:reopen --round N --reason HARNESS-SCOPE-FALSE-POSITIVE`, sin superseded, y Nilo comprueba antes
que lo es.

El planner puede declarar un bloque `audit: "block"`. Cuando todas sus units entregan, un solo auditor lo toma
entero (`claim --block`) y lo juzga con `nilo code:block:audit`, con hallazgos que nombran la unit culpable. Un
FAIL devuelve al developer sólo esa unit. Con el bloque en PASS, Nilo lo commitea en un commit y lo certifica
entero, ejecutando cada validación una vez para todo el bloque.

## Runner Docker que certifica proyectos reales

El runner aislado ejecuta exactamente el executable que declara la unit (`--entrypoint`), da a las cachés de
herramientas un tmpfs escribible dentro de `/workspace` (`.vite-temp`, `.vite`, `.vitest`, `.cache` y lo que se
declare con `--scratch RUTA`) y, con `--extra-mount RUTA:ephemeral`, una copia escribible de un directorio que se
borra al terminar. El proyecto del host nunca es escribible. Un executable ausente en la imagen o un EROFS se
clasifican como infraestructura sin gastar rondas, con el comando que lo arregla. Una prueba que necesita el
host (p. ej. Docker real) la declara el planner en el contrato de la unit (`code_unit.acceptance.runner: host`
con `host_reason`): corre fuera del runner y su recibo queda no aislado.

El feedback va sólo por issue: `nilo harness:feedback` lo abre en un paso y no guarda nada en el proyecto, y lo
que sigue se comenta en el mismo issue con `harness:feedback:comment`, `:show` y `:list`.

## Contexto justo a tiempo e índice del proyecto

Cada agente recibe sólo lo que necesita cuando lo necesita. El hook de contexto reinyecta el estado sólo si
cambió; el adaptador ocupa 1,6 KB y los prompts de rol son su núcleo, con el procedimiento en guías que `next`
nombra y `nilo guide TEMA` imprime. Con `NILO_AGENT=1` la salida de los comandos del ciclo es compacta, y
`nilo brief --role ROL --id UNIT` da a cada rol su contexto acotado.

`nilo index` construye un índice derivado del proyecto —definiciones, imports, encabezados y pruebas por
lenguaje, sin contenido ni ficheros sensibles— y `nilo find|outline|related|where` responden `ruta:línea` en
torno a 100 ms sobre 10.000 ficheros. `nilo mcp` sirve esas lecturas como herramientas MCP de sólo lectura,
con el índice en memoria y texto compacto, más `symbol`, `read`, `changes`, `write_check` y `context`.

## Perfil del propietario, cuenta Git por repo y certificación sin papeleo

El propietario tiene un perfil: `~/.nilo/OWNER.md` con su identidad y sus cuentas Git, y `.Nilo/OWNER.md`, que
se commitea sin datos personales. Sólo `nilo owner:set` lo escribe: el write-gate de Claude deniega editarlo y
una edición a mano lo deja en deriva hasta reconfirmarlo. Una aprobación queda a nombre del agente que actúa
(`approver.source: agent`) o de quien nombre `--approved-by`, nunca del perfil.

Con el runner aislado, `code:run:audit` ejecuta la aceptación sin proposal ni aprobación y, con el PASS,
certifica en el mismo comando: plan de calidad, ejecución reutilizando la aceptación y audit receipt. Sin
runner, `next` lo aprovisiona (`nilo tools:ensure runner --apply`); nadie firma nada.

`nilo git:identity:apply --apply` ata cada repo a su cuenta de GitHub con configuración local, sin
`gh auth switch`; `git:hooks:install`, el hook de Claude y `next` avisan antes de que salga un commit o un
push con la cuenta equivocada, y `git:identity:check` corrige los commits sin publicar.

`work:add --from FILE` valida una unit entera de una vez, y los errores salen estructurados con
`--json-errors` o `NILO_JSON_ERRORS=1`.

## Feedback de instalaciones consumidoras

El issue es el único canal de feedback. `nilo harness:feedback` redacta el
informe, marcado como evidencia no confiable, y abre el issue en el tracker fijo
del producto en el mismo paso, después de validar el remoto `origin` GitHub del
consumidor y la autenticación de GitHub CLI. No guarda nada en el proyecto: si la
publicación falla, no queda nada a medias y se repite el comando. El issue se crea
aun si el label opcional `nilo-feedback` no existe; el etiquetado se intenta
después y no invalida una publicación ya confirmada.

## PostgreSQL efímero para integración

Nilo no entrega el socket Docker al runner. El host crea un lease temporal y una red Docker interna; el contenedor de calidad sólo entra a esa red y sólo resuelve `postgres:5432`.

```sh
nilo test:postgres:provision --id UNIT --claim-id UUID --owner OWNER --ttl 900 --apply
nilo execution:plan --work-item-id UNIT --command "npm test" --claim-id UUID --owner OWNER --test-service-lease LEASE_UUID --network allowlist --network-allowlist postgres:5432
```

El lease vence y se elimina con `nilo test:postgres:release --lease-id LEASE_UUID --apply`. Si un claim de developer se liberó antes de registrar una ronda, use `nilo code:run:recover --id UNIT --agent-id ID --claim-id UUID --delegation-id UUID --reason TEXT`.

## Auditoría con repositorios hermanos y rotación de claim

El runner Docker sólo monta la raíz del proyecto y los repositorios hermanos declarados en `execution.runners.docker.extra_mounts`. `nilo quality:runner:configure` valida esa declaración; no descubre ni monta repositorios automáticamente. Cada mount es relativo, canónico y con el mínimo modo necesario: una ruta externa ausente o un `write_set` bajo un mount de sólo lectura se detiene en `quality:doctor`/`execution:doctor` con el comando que monta lo que falta.

Si la imagen pineada desaparece del host (p. ej. tras un `docker image prune`), la auditoría falla con `DOCKER-LOCAL-PINNED-IMAGE-UNAVAILABLE` y nombra la imagen. Nilo la recupera solo con `nilo tools:ensure runner --apply`: descarga la referencia `REPO@sha256:DIGEST` ya registrada, o reconstruye desde la toolchain la que se construyó en local.

Un proyecto con units en dos toolchains (p. ej. `web/` en Node y `service/` en Python) registra una imagen por directorio: `nilo quality:runner:configure --image python:3.12-slim --path service --apply` la guarda en `execution.runners.docker.scoped_images` y conserva la del proyecto. Una unit cuyo `write_set` cae entero bajo un ámbito corre en su imagen (gana el más largo); las demás, en la del proyecto. El recibo nombra imagen y ámbito (`image_scope`), y `tools:ensure runner` recupera también las de cada ámbito. El perfil endurecido, los mounts y los scratch son los mismos para todas.

Una propuesta aprobada queda ligada al claim del auditor. Si ese claim vence, reclama y planifica de nuevo. Si sigue vigente pero cambió por una identidad de auditor equivalente, `execution:rebind` la reata al claim nuevo: si aprobó un agente, lo hace el titular del claim; si aprobó alguien con nombre, sólo él. Conserva exactamente unit, rol, candidato, operación y vencimiento, y no crea otra aprobación.

## Distribución de una sola vía

El producto fluye del productor al consumidor mediante un artefacto publicado y
verificado. La instalación no incluye identidad del productor, credenciales,
remotos configurados, automatizaciones de desarrollo ni una ruta integrada para
alterar el origen del producto.

Una copia local siempre puede ser editada por quien controla su disco. Eso no la
convierte en el producto ni le concede una vía para cambiar su origen. Para
actualizar, el consumidor reemplaza su instalación por un artefacto posterior
entregado por el productor.

## Cambio incompatible

Esta es una migración major: el paquete es `nilo-cli` y el único comando
distribuido es `nilo`. No hay alias, wrapper ni ruta de transición para la
identidad anterior.

5.0.0 añade un segundo corte. Toda unit nace en una posición del árbol
—Initiative → Phase → Session → Block → Unit— y `work:add` rechaza la que no la
declare. No hay flag de bypass ni modo permisivo. Las units creadas antes
siguen legibles, pero `close` las bloquea hasta que `work:place` las reubique;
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

## Distribución privada y actualizaciones

La organización entrega un tarball y su checksum por un canal privado. No se
asume un registro, remoto o proveedor de identidad concreto. La guía de
[actualización privada](docs/private-organization-updates.md) cubre la
instalación inicial, verificación, reemplazo y recuperación; el
[recorrido de release](docs/private-release-updates.md) define qué prepara quien
mantiene el producto y cómo usa un token de sólo lectura sin exponerlo.

Cada release construye su tarball en `../artifacts/` desde la raíz del paquete:

```text
npm run pack:artifact
```

Antes de publicar, `prepublishOnly` verifica el payload y guarda el artefacto
local. La distribución sigue requiriendo una decisión y un canal privado de la
organización.

## Instalación del artefacto recibido

```text
npm install -g /ruta/al/nilo-cli-X.Y.Z.tgz --prefix ~/.local
~/.local/bin/nilo --version
```

Comprueba el checksum suministrado junto al artefacto antes de instalarlo.

## Tres flujos distintos

No confundas instalar el CLI, preparar el entorno y montar Nilo en un proyecto:

| Objetivo | Comando | Interacción |
|---|---|---|
| Instalar el CLI recibido | `npm install -g ...` | npm instala el tarball; Nilo no muestra un asistente. |
| Preparar el entorno | `nilo setup --project PATH` | Interactivo: pregunta alcance, muestra cada acción y permite aplicar, saltar o salir. |
| Montar Nilo en el proyecto | `nilo init --project PATH ...` | No interactivo: primero usa `--dry-run`; luego informa qué creó, preservó o reemplazó. |

`nilo setup` se ejecuta después de instalar el CLI. No instala ni publica un
release; prepara únicamente las acciones que el plan local permite y cada una
requiere una decisión explícita.

Para montar o actualizar el estado de un proyecto, revisa primero su árbol de
trabajo y no descartes cambios locales:

```text
nilo init --project /path/to/project --name Example --dry-run
nilo init --project /path/to/project --name Example
nilo validate --project /path/to/project --scope integrity
git diff --check
```

Para actualizar un `.Nilo/` ya montado, usa `nilo upgrade` y revisa su preview;
`init` no sustituye esa migración.

## Capacidades actuales

- `validate --scope integrity` verifica el candidato atribuible; `--scope global-health` es diagnóstico global.
- Quality Plans y recibos ligan validaciones, candidato y auditoría al commit exacto. Si la unit vive en un repo hermano, `quality:plan --diff-project RUTA` fija ese repo de diff; Nilo no lo infiere ni mezcla diffs.
- Una categoría obligatoria que no aplica al candidato, o cuya validación no puede pasar en su entorno, la
  exime el auditor independiente con su motivo (`quality:waive`). El plan la declara en `waived_categories`,
  con quién la decidió y las validaciones que deja de exigir. Un finding aceptado no exime categorías.
- Sin runner verificable, el carril local sólo existe si el contrato de la unit declara el carril de host; el
  recibo declara `unit-local-host`, `network_enforced: false` y `UNVERIFIED`.
- `code:*` valida units de código y registra el flujo developer → auditor → debugger con alcance y rondas persistidas.
  El alcance se aplica al candidato: las rutas que la unit entregó y ya no están como en su base. Lo que ya
  estaba sin commitear al abrir la ronda se declara aparte y no se le imputa a la unit, y devolver una ruta a
  la base deja de contar. Un run nuevo sobre otro sin certificar hereda su base. Agotado el presupuesto, la
  unit queda donde sólo el debugger puede reclamarla. Una ronda que gastó un fallo del arnés comprobado se
  devuelve (`code:run:reopen --round N`).
- Un bloque `audit: "block"` se audita, certifica y commitea entero (`code:block:audit`, `code:block:show`):
  un auditor, checks por unit, la culpable sola de vuelta al developer y las demás esperando sin gastar ronda.
- La evidencia que fijó un finding y ya no se puede recuperar (fijada antes de 5.20.1, sin copia) la atesta el
  auditor independiente (`finding:attest-evidence`): queda como aviso que lo nombra, nunca como verificada.
- Una auditoría se sostiene en los dos sentidos: un check en PASS exige `observed` y `evidence`, no sólo el
  FAIL. Los `direct_tests` del implementador se guardan como lo que son —declaración que el arnés no
  ejecutó— y se contrastan con la única ejecución real cuando declaran el mismo comando.
- Una unit declara `deliverable: code|report`; un informe, o un riesgo alto, sube el tier de razonamiento de
  quien la trabaje en vez de resolverse siempre por el rol.
- Una pregunta del Human-Gate retiene sólo las units que afecta y hasta la fase que declara; `close` no cierra
  por encima de una pendiente. `next` sigue con el trabajo libre y, si todo espera, pide preguntar el lote.
- La integración de agente está activa por defecto: `init` la instala y `upgrade` la activa. Instala los hooks
  de reanclaje y autoriza los comandos de Nilo con una sola regla, `Bash(nilo:*)`, para que el flujo no pida
  permiso paso a paso. Reinyecta el estado sólo cuando cambia, refresca el índice tras cada
  edición, mide el contexto real con su statusline, registra y pre-aprueba `nilo mcp` y guarda las métricas de
  cada subagente. Va a `.claude/settings.local.json`; `nilo agents:integration --remove` la quita.
- Nilo sigue sin el propietario: mientras haya un paso que no es preguntarle el Human-Gate, la sesión continúa, y al 30 % de la
  ventana real se releva sola a una sesión nueva en segundo plano con contexto 0 (con él presente, le pide
  `/clear`). A la vuelta, `nilo relay:report` le dice qué pasó; `nilo agents:autonomy --off` lo desactiva.
- `claim` reserva una unit de trabajo; `claim:planning` reserva únicamente un
  contexto de planificación y no representa una unit. `nilo claims` muestra
  su `release_id`; usa ese `planning_context` con `heartbeat` o `release`, sin
  conocer nombres internos de archivos. Si `release` rechaza la operación, el
  claim permanece activo: Nilo valida antes de mover o revocar el archivo.

El directorio `.Nilo/` es estado local del proyecto, no la identidad del
producto ni documentación distribuida por este paquete.

## Operación y arquitectura

- [Triage de feedback](docs/feedback-triage.md): publica feedback redactado
  desde repositorios consumidores identificados y define cómo clasificarlo.
- [Arquitectura del producto](docs/product-architecture.md): fronteras de
  dominios, estado, instalación, flujo de trabajo y garantías que Nilo sí y no
  ofrece.
- [Delegación de agentes](docs/agent-delegation.md): matriz de modelos, tier
  efectivo por unit, perfiles Claude opt-in, límites de Codex y recuperación de
  `.claude`.
