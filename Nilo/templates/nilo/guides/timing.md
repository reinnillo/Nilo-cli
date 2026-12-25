# Guía: tiempos, esperas y qué cambió

Para cuando el propietario pregunta por qué algo tarda o por qué está parado, y para no releer lo que sigue igual.
Contéstale con lo que está medido. Si no se midió, dilo así: «no se sabe» es una respuesta.

## Por qué está parado: `cause` y `waits`

Todo paso de `next` que sólo espera lleva `cause`: el código, desde cuándo y con qué se decidió. `nilo next --detail waits`
da la de cada unit abierta. En la página, «Ahora» enseña lo mismo y separa lo que le toca a él.

- **Le toca al propietario:** `human-gate`, `budget`, `stream-paused`, o una cuenta sin sesión. Díselo una vez, con lo que
  puede hacer. No lo resuelvas por él.
- **Te toca a ti o a otro rol:** `unit-blocked`, `suite-failed`, `block-audit`, `plan-audit`, `deploy-failed`,
  `live-failed`. `next` da el paso.
- **Se pasa solo:** `agent-working`, `external-running`, `capacity`, `memory`, `provider-paused` con hora. No sondees ni
  relances: haz lo que `next` dé mientras tanto.

Una causa dice qué retiene la unit ahora. No dice de quién es la culpa ni cuánto tiempo se ha perdido.

## En qué se fue el tiempo: `nilo diagnose`

`nilo diagnose --id UNIT`, `--initiative ID`, o `--since ISO` y `--until ISO` para un periodo. En la página sale al abrir una tarea.

1. **Mira primero `coverage`.** Es la parte del tiempo de reloj que explica alguna etapa registrada. Con menos del 60 % no
   saques una causa de lo que hay.
2. **No sumes `kinds`.** Dos agentes a la vez, o una herramienta dentro de un agente, cuentan en los dos tipos;
   `overlap_ms` dice cuánto. El tiempo de la unit es `wall_ms`.
3. **`unknown` es tiempo que nadie midió,** no tiempo perdido. `gaps` da sus huecos más largos y si alguien tenía la unit
   reservada entonces. Un equipo apagado, una sesión cerrada o un agente que no registra se ven igual.
4. **`queued_ms` es lo que esperó antes de empezar.** `open` son etapas que no dijeron cuándo acabaron: no cuentan.
   `account_pauses_ms` es de la cuenta entera, no de esa unit.
5. **`summarized_until`** avisa de que lo anterior a esa fecha ya sólo se guarda resumido por meses.

De dónde sale cada tipo: el modelo y las herramientas, del registro de tu propia aplicación (`provider+tool`, sin separar,
cuando corre en otra CLI); las pruebas, de los comandos que corre Nilo; `wait-owner`, de sus preguntas; `wait-capacity`, de
los agentes que no cupieron; `wait-provider`, de las pausas de la cuenta.

## Qué releer: `since_previous`

Un encargo se calcula al pedirlo, así que nunca está viejo. Si ya hubo otro del mismo rol en la misma unit en los últimos
siete días, trae `since_previous`: rutas en `changed`, `gone` y `new`, `decisions` que cambiaron, y cuántas siguen igual.

- Si leíste el anterior, relee sólo eso. Si es tu primera vez en la unit, no lo tengas en cuenta: léelo todo.
- Sólo habla de lo que el encargo cita. Lo que abriste por tu cuenta no está ahí.
- Que un fichero siga igual no prueba que tu conclusión de antes siga valiendo: un auditor vuelve a comprobar.

## Qué se lee y se relee

`nilo metrics:subagents` da `reads` por rol: lo que volvió a leer el mismo agente y lo que ya había abierto otro de su
unit o la sesión. Lo segundo no es un gasto evitable por sí solo: un agente nuevo empieza sin nada leído. No se ve lo que lee
un programa por dentro. Compara dos periodos del mismo proyecto, nunca dos proyectos distintos.
