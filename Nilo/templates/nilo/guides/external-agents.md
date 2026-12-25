# Guía: agentes de otro proveedor

Tus subagentes son de tu proveedor (`delegation:add`). Si en la máquina hay instalada la CLI de otro (Claude,
Codex, Gemini), puede hacer para una unit lo que tu proveedor no hace: imágenes y trabajo visual (Codex), contexto
muy largo para leer muchos documentos a la vez (Gemini). Usa la cuenta del propietario en ese proveedor: desde 22.5.0
lo cubre su decisión permanente, así que no se pregunta por initiative; un «no» que ya dio en una initiative se
respeta en ella. Con varias cuentas, es la de este proyecto o la principal (`nilo account:list`); conectarlas y cambiar de
una a otra es del propietario (guía `autonomy`).

## Roles en la otra CLI (22.5.0; Codex desde 22.8.0)

Qué roles ejecuta cada CLI lo decide el propietario por rol (`ROLES.md`, `nilo profile:set --role ROL --executor`);
por defecto, el developer y el explorer los ejecuta la que no es la tuya, cuando puede. No lo decides tú: `next` y `delegation:add` traen `executor`. Con `external-cli`, `delegation:add`
lanza el run del rol y la delegación queda `DISPATCHED`: no llames a ninguna herramienta; el run reclama, trabaja y
entrega como un subagente, y lo sigues con su `status_command`. Con `subagent`, lánzalo tú; `executor.why` dice por
qué la otra CLI no puede ahora (pausa, sesión caída, sin instalar, aislamiento caído, protección sin contrastar o
hooks sin confianza).

- **Se reparte entre cuentas, no sólo entre CLIs (1.7.3).** El ejecutor de un rol puede ser una cuenta del
  propietario (`claude:trabajo`) o una lista por orden de preferencia (`claude:trabajo,codex,principal`): se usa la
  primera que pueda, y `executor.account` dice cuál. Otra cuenta de tu mismo proveedor corre como run aparte, sin tu
  conversación. Cada cuenta tiene sus propios huecos (`external_runs`).
- **Nilo puede repartirlos solo (1.7.4).** Si el propietario dijo qué cuentas entran (`nilo account:share`), cada rol que
  no fijó va a la que tiene más margen: lo que le queda de cupo, cuánto falta para que vuelva y los agentes que ya
  tiene. Una unit sigue en su cuenta mientras pueda. `executor.why` da los números. No fijes tú un rol para cambiarlo.
- **Si la elegida agota su cupo, decide el propietario** (`nilo profile:set --on-exhausted`): `wait` la espera, y
  `next` dice hasta cuándo; `other-provider` sigue con otro proveedor; `any-account`, sólo en Claude, con otra cuenta
  suya. No cambies tú de cuenta ni de ajuste para seguir.
- **El auditor de riesgo alto lo lanza Nilo (1.7.0).** Al llegar la entrega, lo corre como proceso de la CLI que el
  propietario eligió para auditar; si es la principal, la tuya, con tu misma cuenta. Respeta `external_runs`, la pausa
  y `agent_runtime.budget`, también con la sesión atendida. No lo relances: espera su run.
- **La misma protección que un subagente.** El run del rol tiene el gate de escritura (su reserva, la de otra unit,
  lo que sólo cambia la CLI) y la guarda de Git (en un run de rol, `git add`, `commit`, `push` y lo que muta se
  deniegan: el commit es del bloque) con una sola política para todos los proveedores. En Codex va en su
  `PreToolUse` (`apply_patch` y `Bash`), que sólo deniega. Su agente, claim y delegación salen del entorno del run,
  no de un hook.
- **La confianza es del propietario.** Codex sólo corre los hooks de Nilo en un proyecto de confianza y con ellos
  aprobados en su `/hooks`. Nilo lo observa sin escribirlo (`external:list` en `role_runs.hooks`, `nilo doctor` en
  `codex-hooks`); sin `trusted`, el rol va a tu subagente con `hooks-untrusted` y el remedio, que da el propietario
  una vez.
- **El aislamiento es el suyo.** El run del rol corre en la raíz con el aislamiento que el propietario configuró en
  su CLI, y su límite son los hooks de Nilo (`confinement: "nilo-hooks"`): puede correr la suite y levantar un
  servidor local. `external.confinement: "restricted"` en `.Nilo/config.json` vuelve al sandbox de la CLI con la
  red local (`cli-sandbox`). La delegación y `doctor` (`role-run-confinement`) dicen cuál tiene y de dónde sale.
- **Una unit de código no va a `out/`.** `external:run --write --id UNIT` de una unit `kind: code` se niega
  (`EXTERNAL-RUN-NOT-FOR-CODE`): una propuesta en `out/` que otro aplica después choca con lo que cambió mientras
  tanto y hace el trabajo dos veces. Su código lo escribe su rol en su reserva: `delegation:add`, y el ejecutor
  elige la otra CLI o tu subagente. El insumo de una capacidad declarada (`needs_external`, una imagen) sí va por
  un run.

## Cuándo: lo dice la unit

- Al planificar, la unit declara lo que necesita: `needs_external { capability, required, purpose }`. Las
  capacidades son `image-generation`, `long-context`, `long-reasoning` y `code-review`; `nilo external:list` dice cuál
  tiene cada proveedor, cuáles están instaladas (se observa, no se supone) y cuál es la tuya. `required: true` es
  que sin ese insumo la unit no puede entregarse; `false`, que puede seguir sin él. `purpose` es la tarea, en una
  frase que se baste sola: el agente externo no conoce Nilo ni tu conversación.
- Si tu proveedor tiene la capacidad, la hacen tus subagentes y no se pide nada. Si no, `work:add` (o `work:update`)
  elige el primer proveedor instalado que la tiene; su permiso ya lo cubre la decisión del propietario.
- `next` propone el run antes de delegar el rol de la unit: `nilo external:run --session-id ID --id UNIT --provider
  PROVEEDOR`. Con `--id` el run queda ligado a la unit; sin `--task`, la tarea es su `purpose` y el acceso el de la
  capacidad (una imagen deja ficheros en el `out/` del run). Cuenta en la admisión de runs externos de su proveedor.
- Hecho el run, `next` delega el rol con `external_input` (lo producido) y el brief del rol trae los runs de la unit.
  Lo producido es un insumo: llevarlo al proyecto es trabajo de la unit, con su claim, su reserva y su auditoría.
- Un encargo suelto, sin unit: `nilo external:run --session-id ID --initiative ID --provider PROVEEDOR
  (--task TEXTO | --task-file FICHERO) [--write]`.

## Lanzar sin bloquearte y seguir el run

- Cada run corre con su propio supervisor, desacoplado de quien lo lanzó: si tu herramienta de segundo plano se
  cierra o mata a `external:run`, el run sigue y su final queda en su registro.
- Sin `--background`, `external:run` espera ese final leyendo el registro y devuelve el informe. Para no
  bloquear la sesión, añade `--background`: devuelve `run_id` y `status_command` al instante. No hace falta
  lanzarlo con la herramienta de segundo plano del host.
- En qué está un run lo dice `nilo external:status --run RUN`: estado, latido, tiempo corrido, límite y lo
  producido hasta ahora; `--wait` espera su final sin ser el run. `--id UNIT` o `--initiative ID` listan sus runs.
- **No compruebes un run por la tabla de procesos** (`pgrep`, `ps`, `tasklist`): un pid se reutiliza y un
  `pgrep -f` coincide con su propia línea de comandos, y un run terminado parecería vivo durante horas. La verdad
  es el registro.
- `next` lee los runs del registro, declare o no la unit `needs_external`: `external_runs` lista los vivos y los
  terminados sin leer, una unit con un run vivo espera en vez de delegarse, y un run terminado cuyo informe no te
  llegó da el paso de leerlo (`nilo external:status --run RUN`) antes de delegar el rol. El contexto de la sesión
  te avisa una vez de cada run que termina (`external_finished`).
- Leer el informe (`external:status --run` sobre un run terminado, o `external:run` sin `--background`) lo deja
  entregado: deja de pedirse.

## Cómo terminó: lee siempre el run

- `last_message` es su informe. `COMPLETED` dice que la CLI terminó, no que la tarea saliera: el mensaje puede decir
  que no pudo. Un `--write` que termina sin dejar nada en `out/` es `EMPTY`.
- Si se cortó, el run dice por qué, desde la salida estructurada de la CLI: `EXHAUSTED` (agotó el cupo de la
  cuenta; con `resets_at` si lo dijo), `AUTH` (su sesión en la máquina no está iniciada o caducó), `UNAVAILABLE` (no
  arrancó o el servicio no respondió), `TIMED_OUT` (`--timeout-min`, 30 por defecto) o `INTERRUPTED` (murió su
  supervisor, por ejemplo con un reinicio de la máquina). `FAILED` es cualquier otro error. Lo que dejó un run que no terminó bien sale `partial`: es un borrador.
- `EXHAUSTED` y `AUTH` dejan al proveedor en pausa: nadie lo lanza hasta que vuelva su cupo (o, sin hora, durante
  `external.pause_minutes`) o hasta que el propietario inicie su sesión (`codex login`, `claude auth login`); Nilo lo
  comprueba solo. `external:run` lo rechaza con `EXTERNAL-PROVIDER-PAUSED` y `next` lo dice en `external_paused`.
- Un run cuyo supervisor murió sin poder registrarlo (deja de latir) lo marca `INTERRUPTED` el primer lector, que cierra a
  su agente si quien lo llevaba ya no existe: `interrupted.agent` dice `closed`, `gone` (ya había terminado) o `supervised`
  (sigue vivo y no se toca). Si no consta quién era, su pid sale como `orphan_pid` y no se mata a ciegas: míralo en `nilo processes:list`.

## Qué hace `next` con un corte

Sigue `external_needs` y su paso; no relances a mano ni en bucle:

1. Con la sesión del proveedor guardada y el proveedor disponible, reanuda: `nilo external:run --session-id ID
   --resume RUN` continúa esa sesión y escribe en el mismo `out/`. Sin sesión, o tras un `FAILED`, lanza otro run,
   que nombra los borradores de los anteriores.
2. Con ese proveedor en pausa, con un «no» en la initiative o sin la CLI, propone otro que tenga la capacidad.
3. Sin nadie y `required`: sólo esa unit espera, con la hora a la que vuelve el proveedor; al vencer, propone reanudar.
   Si es lo único que queda, decides tú con `work:update` (quitar la necesidad o dejarla `required: false`).
4. Sin nadie y no `required`: el rol sigue sin el insumo y Nilo deja la decisión en la unit, para la auditoría.
5. Con `external.max_attempts` intentos (3 por defecto, reanudaciones incluidas) se trata como sin nadie.

## Aislamiento

Codex confina con su sandbox, y Nilo comprueba que arranca en la máquina (`confinement` y `confinement_check` de
`external:list`). Si no arranca, Nilo mira por qué en la máquina y no en el texto del error:
`confinement_check.cause` es `apparmor-userns-restricted` (Ubuntu 23.10 en adelante, sin perfil para bubblewrap),
`userns-disabled` (espacios de usuario cerrados para todos) o `null` (no se sabe). Con causa conocida,
`confinement_check.remedy` trae el arreglo: el perfil de AppArmor, que Nilo deja escrito en
`.Nilo/runtime/external/host/`, los pasos, cómo deshacerlo y el riesgo de cada salida. Nilo no ejecuta nada de eso.

Las salidas, en este orden:

1. Que quien administra la máquina aplique el arreglo. Pásale los pasos de `remedy` tal cual. Después,
   `nilo external:list` lo vuelve a observar y Codex corre aislado, sin preguntas nuevas.
2. Otro proveedor con la capacidad, o tus subagentes.
3. Trabajar sin aislamiento. `external:run` no lo lanza sin autorización (`EXTERNAL-CONFINEMENT-UNAVAILABLE`): Nilo
   pide al propietario si autoriza en esa initiative que trabaje sin él (esto sí es por initiative). La
   pregunta recomienda el arreglo cuando lo hay. Concedido, el run corre sin aislamiento y lo declara
   (`confinement: "none"`). Denegado, Codex no se usa sin aislamiento y espera al arreglo. Nunca se deduce de la
   configuración del usuario.

Claude y Gemini sólo reciben la instrucción: con `--write`, revisa que no cambiaron nada fuera de `out/`.
