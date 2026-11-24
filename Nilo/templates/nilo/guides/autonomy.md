# Guía: autonomía de la máquina

Nilo puede despertar solo, sin que nadie abra una sesión: un timer del sistema corre `nilo wake`, que decide sin
gastar tokens si hay trabajo y, si lo hay, abre una **sesión desatendida** del orchestrator con la cuenta de IA de
ese proyecto. Sólo trabaja en el periodo que el propietario activa, en una rama propia y sin publicar nada.

## Instalar el timer en cada máquina

Una vez por proyecto, desde el proyecto:

- `nilo autonomy:install --type server --account claude:cuenta-a --token-created 2026-11-20`
  - `--type`: `server` (siempre encendido) o `pc` (sólo trabaja inactiva y enchufada; inactiva es sin uso desde hace
    15 minutos, `idle_minutes` en el registro).
  - `--account PROVEEDOR:CUENTA`: la cuenta con que se abre la sesión de ese proyecto (`claude:…` o `codex:…`).
    `codex:default` o `claude:default` es la que la CLI tenga iniciada en la máquina.
  - `--token-created`: el día en que generaste el token de la cuenta, para avisarte antes de que caduque.
- Escribe el timer del sistema: un timer de usuario de systemd con `Persistent=true` en Linux (un tick perdido con la
  máquina apagada corre al encenderla), una tarea del Programador de tareas en Windows y un agente de launchd en
  macOS. Corre cada 15 minutos (`interval_minutes`). Reinstalar no duplica nada.
- El timer corre con el entorno mínimo del sistema, así que lleva el `PATH` con que instalaste: instala desde una
  terminal donde la CLI de la cuenta (`claude`, `codex`), `nilo` y `git` funcionen. Reinstalar lo actualiza; sólo se
  copia el `PATH`, nunca otras variables. `NILO_HOME/autonomy.env` sigue mandando por encima si quieres otro.
- En Linux, Nilo deja activo el linger de tu usuario (sin él, el timer de usuario no corre sin una sesión iniciada).
  Si el sistema no le deja activarlo, `install` falla con `AUTONOMY-LINGER` y el único comando que lo arregla:
  `sudo loginctl enable-linger <usuario>`.
- **Install prueba la instalación a través del propio timer.** Arranca su unidad hermana (`nilo wake --probe`, con
  el mismo entorno y el mismo ejecutable): comprueba que la CLI de cada cuenta registrada y `nilo` se encuentran y
  que lo que lanza sobrevive al final de `wake`. Si algo falla, `install` termina en `probe-failed` con cada
  comprobación y su motivo, y el timer queda instalado para que lo corrijas. `autonomy:status` y `nilo doctor`
  muestran la última prueba; `nilo doctor --probe` la repite.
- El registro vive en `NILO_HOME/machine.json` (por defecto `~/.nilo`): el tipo de máquina, los proyectos y la cuenta
  de cada uno, por nombre. El agente no puede escribir ahí.
- `nilo autonomy:status` dice qué hay: proyectos, cuentas, timer (con el linger en Linux), la última prueba, el
  periodo, la caducidad de cada token y, por proyecto, la sesión desatendida en curso o la última con su final y su
  duración. `nilo autonomy:uninstall` quita el proyecto; sin proyectos, quita el timer y el registro.

**Instalar no activa nada.** Hasta que el propietario activa un periodo, `wake` no lanza.

## Activar por un periodo y apagar

- `nilo autonomy:on 2026-11-22 22:00 2026-11-23 07:00`: día y hora de inicio y de final, en hora local de la
  máquina. Los cuatro son obligatorios: sin final no se activa, para que olvidar apagarla no gaste el cupo. Responde
  con el periodo que entendió, su zona y su duración (un servidor suele estar en UTC: míralo). Un inicio pasado activa
  ya; un `on` nuevo reemplaza al anterior.
- `nilo autonomy:off`: la apaga en el acto. La sesión desatendida en curso termina en el siguiente latido de su
  supervisor.
- Ni `on` ni `off` se pueden ejecutar desde una sesión desatendida: lo desatendido no alarga su propio periodo.
- `NILO_WAKE_DISABLED=1` en el entorno del timer o en `NILO_HOME/autonomy.env` es el apagado de administrador: manda
  sobre todo lo demás.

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
