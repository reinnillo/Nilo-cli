# Guía: autonomía de la máquina

Nilo puede despertar solo, sin que nadie abra una sesión: un timer del sistema corre `nilo wake`, que decide sin
gastar tokens si hay trabajo y, si lo hay, abre una **sesión desatendida** del orchestrator con la cuenta de IA de
ese proyecto. Sólo trabaja las initiatives autorizadas, en una rama propia y sin publicar nada. El propietario no
escribe comandos: Nilo se la propone, él responde, y después sólo mira el estado y la apaga.

## Lo que vive el propietario

1. **Nilo se la propone.** En una máquina sin autonomía y con trabajo pendiente, `next` trae `autonomy_offer` una vez:
   lo que hace y lo que no, el tipo de máquina que detectó y la cuenta que usaría. La sesión se lo pregunta con su
   herramienta de preguntas: sí o no, qué initiatives y en qué orden, y si el tipo es correcto.
2. **Responde, y nada más.** Con un sí, la sesión corre `nilo autonomy:setup` y le cuenta la lista autorizada.
   Con un no, no se vuelve a proponer en ese proyecto; con «más tarde», a los 7
   días. Él no escribe ningún comando.
3. **Después sólo mira y apaga.** `nilo autonomy:status` muestra cada proyecto, su lista y la última sesión.
   `nilo autonomy:off` apaga el proyecto; para reactivarlo se corre `nilo autonomy:on` con una lista nueva.

## La lista autorizada

- `nilo autonomy:on --initiatives segunda,primera [--project PATH]` autoriza esas initiatives en ese orden.
  Si una espera al propietario en el Human-Gate, pasa a la siguiente y vuelve cuando la respuesta llegue.
- Al terminar toda la lista, la autonomía se apaga. `off` la apaga antes y termina la sesión en el siguiente latido.
- Una initiative de un frente en pausa (`nilo stream:pause`) no se trabaja aunque esté en la lista: pasa a la siguiente
  y vuelve cuando el propietario la retome con `nilo stream:resume`.
- Sin un final de hora, puede gastar el cupo disponible: cada sesión tiene el límite `max_session_minutes` y el cupo
  agotado pausa la cuenta. El registro anterior se lee apagado y hay que encenderla con la lista.
- Ni `on`, ni `off`, ni `setup` se ejecutan desde una sesión desatendida.
- `NILO_WAKE_DISABLED=1` en el entorno del timer o en `NILO_HOME/autonomy.env` es el apagado de administrador: manda
  sobre todo lo demás.

## Para el agente: setup e install

- `nilo autonomy:setup --initiatives ID[,ID…] [--type server|pc] [--account PROVEEDOR:CUENTA]` hace todo lo
  de la máquina en un paso, idempotente:
  - el tipo, el dado o el detectado (Windows y macOS son `pc`; un Linux con batería o sesión gráfica es `pc`, si no
    `server`). Una `pc` sólo trabaja inactiva (15 minutos sin uso, `idle_minutes`) y enchufada;
  - la cuenta: la dada, la principal que eligió el propietario o `<proveedor de la sesión>:default` (la sesión ya iniciada de su CLI). Antes de instalar
    nada comprueba que su CLI se encuentra con el PATH de la terminal y, si la CLI lo dice sin gastar modelo, que
    tiene sesión; si no, se detiene;
  - el registro y el timer (`autonomy:install`), con su PATH, su linger y su prueba; si la prueba falla, se detiene
    sin activar la autonomía;
  - la lista ordenada de initiatives autorizadas.
- `nilo autonomy:install --type server --account claude:cuenta-a --token-created 2026-11-20` es la pieza que `setup`
  compone, para casos avanzados (otra cuenta con su token, `--token-created` para avisar antes de que caduque). Escribe
  el timer del sistema: un timer de usuario de systemd con `Persistent=true` en Linux, una tarea del Programador de
  tareas en Windows y un agente de launchd en macOS, cada 15 minutos (`interval_minutes`). Reinstalar no duplica nada.
- El timer corre con el entorno mínimo del sistema, así que lleva el `PATH` con que se instaló: instala desde una
  terminal donde la CLI de la cuenta (`claude`, `codex`), `nilo` y `git` funcionen. Sólo se copia el `PATH`, nunca
  otras variables. `NILO_HOME/autonomy.env` sigue mandando por encima si quieres otro.
- En Linux, Nilo deja activo el linger del usuario (sin él, el timer de usuario no corre sin una sesión iniciada). Si
  el sistema no le deja, falla con `AUTONOMY-LINGER` y el único comando que lo arregla: `sudo loginctl enable-linger
  <usuario>`.
- **La instalación se prueba a través del propio timer.** Su unidad hermana (`nilo wake --probe`, mismo entorno y
  ejecutable) comprueba que la CLI de cada cuenta y `nilo` se encuentran y que lo que lanza sobrevive al final de
  `wake`. Si algo falla, `install` termina en `probe-failed` con cada comprobación y su motivo. `autonomy:status` y
  `nilo doctor` muestran la última prueba; `nilo doctor --probe` la repite.
- El registro vive en `NILO_HOME/machine.json` (por defecto `~/.nilo`). El agente no puede escribir ahí más que por
  estos comandos. `nilo autonomy:uninstall` quita el proyecto; sin proyectos, quita el timer y el registro.

## Cuentas y tokens

- **Conectar una cuenta es del propietario, en su terminal:** `nilo account:connect` lo guía paso a paso, también para dar
  un año de acceso a la que ya tiene iniciada (1.7.4); `nilo account:connect NOMBRE` va directo. En Claude abre el inicio de
  sesión que dura un año (`claude setup-token`) y un fichero para que pegue el token; Nilo comprueba que funciona, anota
  cuándo caduca y nunca lo enseña. Con `--folder`, y en Codex siempre (`--provider codex`), la cuenta tiene su propia
  carpeta e inicio de sesión. Tú no lo corres por él: dale la orden. Repetirla renueva la cuenta.
- **Nilo lo propone una vez (1.7.4),** al abrir la sesión: conectar otra cuenta si sólo hay una, o repartir los agentes si hay
  varias sin repartir. Díselo al propietario en una frase y registra su respuesta con `nilo account:offer --decline` o
  `--later DIAS`; si quiere repartir, `nilo account:share --all`. No insistas.
- `nilo account:use NOMBRE` cambia la principal y los proyectos que usaban la anterior, sin iniciar sesión otra vez; con
  `--project`, sólo ese. No toca el timer, y lo que está abierto termina con su cuenta. `nilo account:list` dice cuál es
  la principal, quién usa cada una y cuándo caduca. `nilo account:remove NOMBRE` olvida una que nadie usa.
- El token vive en `NILO_HOME/accounts/PROVEEDOR@CUENTA.env`, sólo legible por su dueño. Uno escrito a mano
  (`CLAUDE_CODE_OAUTH_TOKEN=…`) vale igual; su fecha se anota con `nilo account:connect NOMBRE --token-created AAAA-MM-DD`.
- Con una API key (`ANTHROPIC_API_KEY` en ese fichero), `max_budget_usd` en el registro de la máquina pone un tope de
  gasto por sesión. Con suscripción el tope es el tiempo: Claude Code no expone el uso del plan a un proceso, así que
  el límite es el tiempo de cada sesión y puede agotarse el cupo disponible.
- `nilo doctor` y el parte avisan desde 30 días antes de que caduque el token.
- Una sesión que termina por cupo agotado pausa esa cuenta hasta su reinicio; una con la sesión caída, hasta que el
  propietario la inicie o ponga un token nuevo. Mientras tanto nadie la relanza; otra cuenta de la máquina sigue.

## Qué decide `wake`

En cada tick, del más barato al más caro: el apagado de administrador, la lista activa, en una PC la inactividad y
la corriente, y por proyecto la pausa de la cuenta y si `next` tiene algo ejecutable sin el propietario que no
trabaje ya otra sesión viva. Entre proyectos, primero el trabajo de
más prioridad (`nilo initiative:priority`, la misma regla que sigue `next`), y una sesión a la vez por cuenta. Sin
nada ejecutable, la inspección diaria (abajo). Cada tick queda registrado con su motivo: `nilo wake:runs`.

- Si no lanza nada, el motivo del despertar sale de sus proyectos (`reasons` los cuenta): uno solo se nombra con su
  porqué (`held-elsewhere: ID la trabaja la sesión … hasta …`); varios se resumen (`held-elsewhere (1), account-paused (1)`).
- La sesión que lanzó lleva su final, leído de su registro en el proyecto: `session_ended: INTERRUPTED (SIGTERM), a
  los 9 s`, `COMPLETED, a los 2400 s` o `sin supervisor` si dejó de latir.
- Tu chat abierto no detiene la autonomía. Lo que se reparte es cada initiative: la sesión que trabaja una la tiene
  en exclusiva (un lease por initiative), y `next` se la deja fuera a las demás, que siguen con otra; si `next` no
  te da nada porque todo lo trabaja otra, `held_elsewhere` dice quién y hasta cuándo.
- Para tomar tú lo que hace la sesión desatendida: `nilo autonomy:takeover --session-id ID` (el tuyo). La detiene,
  suelta sus claims y sus delegaciones y te pasa sus initiatives; `next` te da el paso por el que iba.
- Quien tiene una initiative la suelta al cerrar su sesión (SessionEnd, en Claude y en Codex): el siguiente tick no
  espera a que caduque. Los 30 minutos del lease quedan para la sesión que muere sin cerrarse.

## Seguir cuando vuelve el cupo

Sin instalar la autonomía, el propietario puede pedir que lo que se corte por el cupo siga solo (1.7.3):

- `nilo resume:on` lo enciende en un proyecto y `nilo resume:off` lo apaga; viene apagado. Es decisión del
  propietario: ofréceselo cuando una sesión suya se corte, y no lo enciendas sin su sí.
- Al cortarse una conversación que trabaja una initiative, queda una cita a la hora que dio el proveedor. A esa hora,
  o al encender el equipo si estaba apagado, Nilo reanuda esa misma conversación, sólo con esa initiative y con los
  límites de una sesión desatendida.
- No reanuda si el propietario ya volvió a esa conversación, si otra sesión trabaja la initiative, si no queda trabajo
  abierto o si lo apagó. Si el cupo se vuelve a agotar, deja otra cita, hasta cinco seguidas.
- La sesión siguiente y `nilo autonomy:status` dicen qué se reanudará y a qué hora.

## La inspección diaria

La inspección es un vigilante aparte del trabajo de initiatives: una vez al día revisa el proyecto (bugs, errores
ocultos, builds rotos, dependencias y fugas), **no escribe código ni crea trabajo** y te deja un resumen para decidir.
**Está apagada por defecto**, también al instalar, y activar la autonomía no la enciende: es otra decisión, proyecto a
proyecto.

- `nilo autonomy:inspect:on [--project PATH]` la enciende y `nilo autonomy:inspect:off` la apaga. Se guarda en el
  registro de la máquina, que el agente no escribe; reinstalar conserva lo elegido. Corre con su propio interruptor,
  aunque la autonomía de initiatives esté apagada. `autonomy:status` y el parte dicen en qué proyectos está
  encendida, la última y la próxima.
- `wake` la lanza vencida (24 horas después de la última) y sin trabajo ejecutable de la lista autorizada: el trabajo
  de initiatives va siempre antes. Días con la máquina apagada dan una sola al volver. En el registro del despertar:
  `inspect-off`, `inspect-not-due` o `launched` con motivo `inspect`. Si lo que podría avanzar espera respuestas del
  propietario, el motivo es `owner-waiting`, con sus initiatives y preguntas. Una initiative de la lista cuyo trabajo
  ejecutable espera una respuesta no detiene a las demás: el automático pasa a la siguiente que tenga trabajo.
- Presupuesto de consumo: `agent_runtime.budget.<proveedor>: { tokens_per_window, window_hours (5), stop_at_pct (70) }`
  en `.Nilo/config.json`. Al llegar al corte, ni el despertar ni la sesión desatendida lanzan otro agente de ese
  proveedor hasta que lo gastado sale de la ventana (motivo `budget`, con lo gastado y cuándo vuelve); `nilo report`
  da lo gastado por ventana. Es de Nilo, no de la cuenta: lo que se gasta fuera de Nilo no cuenta. Sin presupuesto no
  se corta nada, y `autonomy:on` recomienda declararlo.
- La sesión de inspección no cambia de rama y se lanza sin poder editar ni commitear (`INSPECT_DENY`): lo que
  registra lo escriben los comandos de Nilo. Apagar la inspección la termina en el siguiente latido de su
  supervisor; una sesión de trabajo de initiatives no se ve afectada.

Tiene dos capas, de la más barata a la más cara:

1. **Sin modelo** (`nilo inspect`): las validaciones que el proyecto declara y, de cada ecosistema detectado, la
   compilación, las pruebas y la auditoría de dependencias que no declare, cada una con su límite de tiempo; el
   detector de material sensible sobre lo versionado; y otra vez las sondas http que la exploración registró contra
   esta máquina. No gasta tokens: el propietario la puede correr cuando quiera. Cada fallo es un hallazgo con huella:
   repetido no se duplica, arreglado se resuelve.
2. **Con modelo** (`nilo inspect:explore`): los exploradores, sólo sobre lo commiteado desde la línea base (el HEAD de
   la última pasada terminada) y lo que marcó la primera capa. Sin cambios y con la primera capa limpia, no se lanza.

Al terminar, `nilo inspect:triage` cierra la pasada **sin decidir nada**: cada hallazgo abierto espera al propietario y
el resumen queda en `.Nilo/exploration/INSPECCION.md`, por gravedad, cada uno con qué pasa, la prueba, el impacto y la
propuesta. Lo crítico (una contraseña en el repositorio) abre además un issue en el repo, como lo urgente.

**Lo que decide el propietario.** En su siguiente conversación, el hook de su mensaje le plantea los pendientes una
vez, y otra sólo si cambian; `next` los trae en `inspection_pending`. La sesión se los cuenta en pocas palabras y
aplica lo que diga, uno por uno, con `nilo inspect:decide --finding H-NNN --authorize|--decline|--later
[--initiative ID] --session-id ID`: autorizado, se vuelve una unit del orchestrator que diagnostica y planifica el
arreglo en la initiative que él elija (`mantenimiento` si no dice otra; un archivo que acumula, su reorganización);
descartado, no vuelve mientras su detalle no cambie; «más adelante» (`--later`), queda en una nota con su prueba y su
impacto y sale de la pregunta con la misma regla. Es la única vía de un hallazgo al trabajo, y se niega en una sesión
desatendida.

Apagar la inspección no borra lo que ya creó: los hallazgos, y el trabajo que el propietario autorizó, se quedan.

## Qué hace y qué no hace una sesión desatendida

- Es una sesión de orchestrator normal, sin interfaz (`claude -p`, `codex exec`), con la prompt de seguir `next`
  hasta que no haya nada ejecutable. Termina sola: no se encadenan sesiones.
- Su supervisor vive aparte de `wake`: en Linux con systemd, en su propia unidad transitoria
  (`nilo-unattended-<id>`, la que nombra `autonomy:status`), así que terminar `wake` no la mata. Igual los runs
  externos que lance (`nilo-external-<run>`).
- Su tope de tiempo es el de la máquina (`max_session_minutes`, 120 por defecto).
- Trabaja en la rama `nilo/auto/<initiative>`: lo que haga es reversible y la rama principal espera al propietario.
- No publica: `nilo deploy` y un `git push` se niegan mientras haya una sesión desatendida viva en el proyecto, y la
  sesión se lanza con reglas de denegación del proveedor para push, servicios y migraciones (en Codex, su sandbox de
  escritura sin red).
- Lo que es del propietario va al Human-Gate y espera: no lo decide ella.
- Lo de riesgo alto lo juzga siempre un auditor en su propio proceso, nunca un subagente suyo. Si no se puede lanzar
  (cupo, tope, presupuesto), esa entrega espera (`auditor-unavailable`) y lo demás sigue; cada despertar lo reintenta
  sin abrir una sesión. No lo juzgues tú ni lo rodees.
- El propietario gana: en cuanto escribe en su sesión, toma el mando, la desatendida deja de empujar y su supervisor
  la termina.

## Al volver

- `nilo report` trae el parte: la lista y su estado, la inspección del proyecto, los
  despertares (los que lanzaron o fallaron, con su motivo, y los demás contados por motivo) y lo que hizo cada sesión
  desatendida, con su rama. `risky_approved` nombra cada unit de riesgo alto que se aprobó y quién la juzgó: díselo
  siempre, con sus palabras.
- En la sesión del propietario, `next` nombra una vez cada sesión desatendida que terminó (`unattended_finished`):
  cuéntaselo en pocas líneas, revisa su trabajo en su rama antes de integrarlo y deja que él decida qué publicar.
- Lo urgente no espera al parte: un build roto en la última auditoría de un bloque, una cuenta sin sesión o todo el
  trabajo esperando al Human-Gate abren un issue en el repo del proyecto, uno por incidente y como mucho uno al día;
  también un hallazgo crítico de la inspección que espera su autorización.
