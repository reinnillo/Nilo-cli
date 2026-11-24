# Guía: autonomía de la máquina

Nilo puede despertar solo, sin que nadie abra una sesión: un timer del sistema corre `nilo wake`, que decide sin
gastar tokens si hay trabajo y, si lo hay, abre una **sesión desatendida** del orchestrator con la cuenta de IA de
ese proyecto. Sólo trabaja en el horario del propietario, en una rama propia y sin publicar nada. El propietario no
escribe comandos: Nilo se la propone, él responde, y después sólo mira el estado y la apaga.

## Lo que vive el propietario

1. **Nilo se la propone.** En una máquina sin autonomía y con trabajo pendiente, `next` trae `autonomy_offer` una vez:
   lo que hace y lo que no, el tipo de máquina que detectó y la cuenta que usaría. La sesión se lo pregunta con su
   herramienta de preguntas: sí o no, de qué hora a qué hora cada día, en qué zona horaria vive y si el tipo es
   correcto.
2. **Responde, y nada más.** Con un sí, la sesión corre `nilo autonomy:setup` y le cuenta el resumen: cuándo trabaja
   en su hora y en la del servidor. Con un no, no se vuelve a proponer en ese proyecto; con «más tarde», a los 7
   días. Él no escribe ningún comando.
3. **Después sólo mira y apaga.** `nilo autonomy:status` dice qué hace (el horario en su zona y en la de la
   máquina, cada proyecto, la última sesión desatendida con su final, la prueba del timer). `nilo autonomy:off` la
   apaga: el horario queda suspendido hasta que pida reactivarla, y entonces la sesión corre `nilo autonomy:on`.

## El horario

- Un horario diario en la zona del propietario: `nilo autonomy:on --daily 01:00 09:00 --zone America/Panama`. La
  máquina puede vivir en UTC: no hay que convertir ni reactivarlo cada noche. Uno que cruza la medianoche (de 22:00 a
  07:00) es del día en que empieza. Una hora que un cambio de horario se salta se corre lo que dura el salto; una que
  se repite cuenta una vez.
- O una sola vez: `nilo autonomy:on 2026-11-22 22:00 2026-11-23 07:00 [--zone ZONA]`. Siempre con final: olvidar el
  `off` no gasta el cupo.
- La zona es la que se pasa, la del propietario guardada en la máquina (`owner_zone` en `NILO_HOME/machine.json`) o
  la de la máquina, y la respuesta dice cuál tomó. Un `on` nuevo reemplaza al anterior y reactiva uno suspendido.
- `off` cierra la ocurrencia en curso; la sesión desatendida termina en el siguiente latido de su supervisor.
- Ni `on`, ni `off`, ni `setup` se ejecutan desde una sesión desatendida.
- `NILO_WAKE_DISABLED=1` en el entorno del timer o en `NILO_HOME/autonomy.env` es el apagado de administrador: manda
  sobre todo lo demás.

## Para el agente: setup e install

- `nilo autonomy:setup --daily HH:MM HH:MM --zone ZONA [--type server|pc] [--account PROVEEDOR:CUENTA]` hace todo lo
  de la máquina en un paso, idempotente:
  - el tipo, el dado o el detectado (Windows y macOS son `pc`; un Linux con batería o sesión gráfica es `pc`, si no
    `server`). Una `pc` sólo trabaja inactiva (15 minutos sin uso, `idle_minutes`) y enchufada;
  - la cuenta, la dada o `<proveedor de la sesión>:default` (la sesión ya iniciada de su CLI). Antes de instalar
    nada comprueba que su CLI se encuentra con el PATH de la terminal y, si la CLI lo dice sin gastar modelo, que
    tiene sesión; si no, se detiene;
  - el registro y el timer (`autonomy:install`), con su PATH, su linger y su prueba; si la prueba falla, se detiene
    sin activar el horario;
  - el horario, con la zona del propietario.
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

- Nilo no guarda tokens. El de una cuenta va en `NILO_HOME/accounts/PROVEEDOR@CUENTA.env`, que escribe el propietario:
  para una suscripción de Claude, `CLAUDE_CODE_OAUTH_TOKEN=…` con el token de `claude setup-token` (dura un año). Nilo
  sólo lo lee al abrir la sesión de esa cuenta.
- Con una API key (`ANTHROPIC_API_KEY` en ese fichero), `max_budget_usd` en el registro de la máquina pone un tope de
  gasto por sesión. Con suscripción el tope es el tiempo: Claude Code no expone el uso del plan a un proceso, así que
  la reserva del propietario es el periodo que activa.
- `nilo doctor` y el parte avisan desde 30 días antes de que caduque el token.
- Una sesión que termina por cupo agotado pausa esa cuenta hasta su reinicio; una con la sesión caída, hasta que el
  propietario la inicie o ponga un token nuevo. Mientras tanto nadie la relanza; otra cuenta de la máquina sigue.

## Qué decide `wake`

En cada tick, del más barato al más caro: el apagado de administrador, el periodo activo, en una PC la inactividad y
la corriente, y por proyecto quién tiene el mando (el lease de la sesión que lo tiene), la presencia del propietario,
la pausa de la cuenta y si `next` tiene algo ejecutable sin el propietario. Entre proyectos, primero el trabajo de
más prioridad (`nilo initiative:priority`, la misma regla que sigue `next`), y una sesión a la vez por cuenta. Sin
nada ejecutable, la inspección diaria (abajo). Cada tick queda registrado con su motivo: `nilo wake:runs`.

- Si no lanza nada, el motivo del despertar sale de sus proyectos (`reasons` los cuenta): uno solo se nombra con su
  porqué (`lease: la sesión … tiene el mando hasta …`); varios se resumen (`owner-present (1), account-paused (1)`).
- La sesión que lanzó lleva su final, leído de su registro en el proyecto: `session_ended: INTERRUPTED (SIGTERM), a
  los 9 s`, `COMPLETED, a los 2400 s` o `sin supervisor` si dejó de latir.
- Quien tiene el mando lo suelta al cerrar su sesión (SessionEnd, en Claude y en Codex): el siguiente tick no espera
  a que caduque. Los 30 minutos del lease quedan para la sesión que muere sin cerrarse.

## La inspección diaria

Sin initiatives que trabajar, Nilo puede revisar el proyecto una vez al día: bugs, errores ocultos, builds rotos y
fugas. **Está apagada por defecto**, también al instalar, y activar la autonomía no la enciende: el periodo dice
cuándo puede trabajar lo desatendido, y la inspección es otra decisión, proyecto a proyecto.

- `nilo autonomy:inspect:on [--project PATH]` la enciende y `nilo autonomy:inspect:off` la apaga. Se guarda en el
  registro de la máquina, que el agente no escribe; reinstalar conserva lo elegido. Si el periodo está cerrado, `on`
  lo dice: no corre hasta `autonomy:on`. `autonomy:status` y el parte dicen en qué proyectos está encendida, la
  última y la próxima.
- `wake` la lanza sin trabajo de initiatives, con el periodo activo y vencida: 24 horas después de la última. Sólo se
  mira dentro del periodo, así que días con la máquina apagada o el periodo cerrado dan una sola al volver. El
  trabajo de initiatives va siempre antes. En el registro del despertar: `inspect-off`, `inspect-not-due` o
  `launched` con motivo `inspect`.
- La sesión de inspección trabaja en `nilo/auto/mantenimiento`. Apagar la inspección la termina en el siguiente
  latido de su supervisor; una sesión de trabajo de initiatives no se ve afectada.

Tiene dos capas, de la más barata a la más cara:

1. **Sin modelo** (`nilo inspect`): las validaciones que el proyecto declara y, de cada ecosistema detectado, la
   compilación, las pruebas y la auditoría de dependencias que no declare, cada una con su límite de tiempo; el
   detector de material sensible sobre lo versionado; y otra vez las sondas http que la exploración registró contra
   esta máquina. No gasta tokens: el propietario la puede correr cuando quiera. Cada fallo es un hallazgo con huella:
   repetido no se duplica, arreglado se resuelve.
2. **Con modelo** (`nilo inspect:explore`): los exploradores, sólo sobre lo commiteado desde la línea base (el HEAD de
   la última pasada terminada) y lo que marcó la primera capa. Sin cambios y con la primera capa limpia, no se lanza.

Con lo encontrado, `nilo inspect:triage`:

- **riesgo bajo** (su arreglo sólo cambia el repositorio): una unit de la initiative `mantenimiento`, que la sesión
  desatendida diagnostica y arregla en su rama;
- **riesgo alto** (toca algo vivo, producción o datos, borra, es de seguridad o crítico): una autorización en el
  Human-Gate del proyecto, que no retiene nada mientras espera. Concedida, se vuelve trabajo de mantenimiento;
  negada, el hallazgo queda descartado y no vuelve mientras no cambie;
- **crítico** (una contraseña en el repositorio): además, un issue en el repo, como lo urgente.

Apagar la inspección no borra lo que ya creó: los hallazgos y la initiative de mantenimiento son trabajo como
cualquier otro, que el propietario prioriza o cancela.

## Qué hace y qué no hace una sesión desatendida

- Es una sesión de orchestrator normal, sin interfaz (`claude -p`, `codex exec`), con la prompt de seguir `next`
  hasta que no haya nada ejecutable. Termina sola: no se encadenan sesiones.
- Su supervisor vive aparte de `wake`: en Linux con systemd, en su propia unidad transitoria
  (`nilo-unattended-<id>`, la que nombra `autonomy:status`), así que terminar `wake` no la mata. Igual los runs
  externos que lance (`nilo-external-<run>`).
- Su tope de tiempo es el menor entre el de la máquina (`max_session_minutes`, 120) y el final del periodo.
- Trabaja en la rama `nilo/auto/<initiative>`: lo que haga es reversible y la rama principal espera al propietario.
- No publica: `nilo deploy` y un `git push` se niegan mientras haya una sesión desatendida viva en el proyecto, y la
  sesión se lanza con reglas de denegación del proveedor para push, servicios y migraciones (en Codex, su sandbox de
  escritura sin red).
- Lo que es del propietario va al Human-Gate y espera: no lo decide ella.
- El propietario gana: en cuanto escribe en su sesión, toma el mando, la desatendida deja de empujar y su supervisor
  la termina.

## Al volver

- `nilo report` trae el parte: el periodo (activo hasta cuándo, o apagado), la inspección del proyecto, los
  despertares (los que lanzaron o fallaron, con su motivo, y los demás contados por motivo) y lo que hizo cada sesión
  desatendida, con su rama.
- En la sesión del propietario, `next` nombra una vez cada sesión desatendida que terminó (`unattended_finished`):
  cuéntaselo en pocas líneas, revisa su trabajo en su rama antes de integrarlo y deja que él decida qué publicar.
- Lo urgente no espera al parte: un build roto en la última auditoría de un bloque, una cuenta sin sesión o todo el
  trabajo esperando al Human-Gate abren un issue en el repo del proyecto, uno por incidente y como mucho uno al día;
  también un hallazgo crítico de la inspección que espera su autorización.
