# Guía: el hub y las initiatives compartidas

Nilo se instala una vez en cada máquina (un servidor, una PC), y ahí trabaja en todos sus proyectos con la cuenta de IA
de esa máquina; el hub es la memoria común que todas leen. Nilo no trabaja sobre otra máquina por ssh: lo que cruza
máquinas es una initiative compartida que cada una hace con su propia cuenta.

## Crear el hub y unir cada máquina

1. Crea un repo Git **privado y vacío** (p. ej. `nilo-hub` en GitHub).
2. En cada máquina, una **clave de despliegue propia** con escritura en ese repo (revocable sola si la máquina se
   pierde). Nunca la misma clave en dos máquinas.
3. En la primera: `nilo hub:init --remote URL --project RUTA`. En las demás: `nilo hub:join --remote URL --project RUTA`.
4. `nilo hub:sync --project RUTA` añade otro proyecto de la máquina. Los proyectos que despierta su autonomía se
   publican solos.

El clon vive en `NILO_HOME/hub` y la configuración en `NILO_HOME/hub.json`, que el agente no escribe.

## Qué se publica y qué no

- `nodes/<máquina>/card.json`: qué es la máquina, sus proyectos, sus cuentas **por nombre**, su último despertar
  (a la hora), su inventario local (las sondas que corrió sobre sí misma, redactadas), las preguntas del Human-Gate
  que esperan al propietario y su parte.
- `projects/<proyecto>/card.json`: propósito (el primer párrafo del README), stack, contratos que expone,
  initiatives con prioridad y hallazgos abiertos de severidad alta. Lo escribe sólo su máquina casa.
- `projects/<proyecto>/contracts/<ID>.json`: los contratos que publica (`nilo hub:contract:publish`).
- `initiatives/<proyecto>.<initiative>/request/<parte>.json` y `.../parts/<máquina>/status.json`: los encargos y el
  estado de cada parte.

Nunca: tokens, claves, contraseñas, cadenas de conexión ni nada con su forma. Cada escritura pasa el detector de
material sensible antes de commitear (`HUB-SENSITIVE`), y una máquina no puede escribir las rutas de otra
(`HUB-PATH-FOREIGN`, `HUB-SYNC-REFUSED`).

## Leer el hub

- Al abrir sesión, SessionStart inyecta un índice compacto (una línea por máquina, proyecto y contrato) dentro de un
  presupuesto fijo; lo que no cabe se nombra como «N más».
- `nilo hub:show` da el índice entero; `nilo hub:show --project-id ID`, `--machine ID` o `--contract PROYECTO/ID`, el
  detalle.
- `nilo hub:report` junta el Human-Gate y el parte de todas las máquinas: una pregunta pendiente en otra máquina se
  responde allí.

## Contratos entre proyectos

El proyecto que expone algo publica su contrato con la revisión de su código y su huella:
`nilo hub:contract:publish --id ID --from FILE`. El que consume lo lee y lo ancla:
`nilo hub:contract:read --project-id ID --id ID --pin`. Uno alterado no valida; uno anclado que cambió en el hub no
se pisa: se revisa el cambio.

## Initiatives compartidas

1. **Coordinador (máquina A).** Con una initiative local, deja el encargo de cada parte:
   `nilo initiative:share --initiative ID --part PROYECTO --objective TEXT --contract ID --session-id ID`. Devuelve la
   dependencia `part:<compartida>/<parte>`: la unit que necesita esa parte la pone en su `depends_on`
   (`nilo work:update`).
2. **Parte (máquina B).** Su `wake` toma el encargo del buzón, crea la initiative local `parte-<initiative>` ligada a
   la compartida y su orchestrator la planifica y la trabaja con la cuenta de B. Al terminar publica el contrato
   esperado y marca la entrega: `nilo hub:part:deliver --share ID --session-id ID`.
3. **Entrega.** En A, las units que esperaban la parte quedan listas sólo con la parte entregada (y el contrato con la
   huella que se entregó). Mientras tanto, `next` dice en qué está B según lo que publicó: trabajando, en pausa hasta
   X, esperando al propietario o sin despertar.

A no lanza nada para la parte de B ni gasta sus tokens en ella. Si el contrato no le sirve, deja otro encargo
(`nilo initiative:share` con otro objetivo o contrato): nunca toca B.

## Sin red

Cada máquina trabaja con lo último que bajó. `wake` sincroniza en cada tick con la autonomía activa; un fallo (sin
red, clave revocada) queda en el registro del despertar y no detiene nada.
