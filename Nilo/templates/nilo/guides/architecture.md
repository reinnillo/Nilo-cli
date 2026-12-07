# Guía: la arquitectura que elige el propietario

Cada app del proyecto (cada directorio con su manifiesto) puede tener una arquitectura elegida por el propietario, y el
ecosistema entero también. Lo que él elige queda en un contrato (`.Nilo/architecture/`) que manda sobre cualquier
unit, prompt o decisión de un agente.

## Qué es el contrato

Uno por app y uno del ecosistema (`architecture-contract.schema.json`): la `architecture` elegida, sus `units` (las
partes: funcionalidades, capas, paquetes), las `rules` (qué puede importar qué), el `placement` (dónde va cada tipo
de código), la `public_api` de cada parte, el `check` (el comando de la herramienta que hace cumplir las reglas en esa
app) y el `baseline` (lo que ya existía y no cumplía al adoptarla).

Las alternativas que se le ofrecen al propietario salen del catálogo de Nilo: las arquitecturas disponibles y la
herramienta que exige cada una para comprobar sus reglas.

## Cómo se pregunta

1. `next` trae `architecture_question` mientras haya apps sin contrato y el propietario esté en la sesión.
2. La sesión corre `nilo architecture:propose --session-id ID`. Nilo detecta, sin modelo, cómo está organizada hoy
   cada app y escribe su pregunta en el Human-Gate del proyecto. La recomendada va primero y «Fijar la actual» está
   siempre. Cada opción dice qué cambia, qué herramienta la exigirá y qué queda registrado como existente. Lo que
   escriben las units abiertas cuenta como las carpetas que la app va a tener, así que una app aún sin código también
   recibe recomendación; lo planificado fuera de toda app sale aparte (`planned_without_app`).
3. La sesión se lo pregunta en el lote del Human-Gate (`nilo human-gate:list`). La pregunta no retiene nada: sin
   contrato la app trabaja como hoy, pero un archivo nuevo que no cae donde lo pondría la opción propuesta da
   `ARCHITECTURE-PLACEMENT-ADVISORY` en `work:add`, `work:update` y el veredicto del bloque. Avisa sin reprobar; con
   «Fijar la actual» no avisa.
4. Con la respuesta, la sesión corre `nilo architecture:apply --session-id ID`. Sin respuesta del propietario, o
   en una sesión desatendida, se niega (`ARCHITECTURE-OWNER-REQUIRED`). Una respuesta con texto propio no se aplica:
   `next` vuelve a traer `architecture_question` para esa app, y la pregunta nueva recoge lo que dijo.

`nilo architecture:show [--app DIR]` dice qué contrato tiene cada app.

## Lo que el proyecto ya declaró

La detección no sólo mira carpetas e importaciones. También lee lo que el proyecto ya dejó escrito sobre su
arquitectura, de la app y de la raíz. El resultado queda en `detections[].declared` de `architecture:propose`, y cada
cosa lleva su `ruta:línea`:

- `documents`: `ARCHITECTURE.md`, `docs/architecture*`, los ADRs (`docs/adr/`, `doc/adr/`, `adr/`) y las secciones de
  estructura del README y de `CONTRIBUTING.md`.
  - Registra cada arquitectura del catálogo que nombran, por su título o sus nombres conocidos (FSD, puertos y
    adaptadores…), y las ubicaciones de código que describen.
  - Un documento de estructura que no nombra ninguna es organización propia (`own`).
- `enforcement`: las configuraciones que ya hacen cumplir fronteras: Steiger, dependency-cruiser, ESLint con
  `import/no-restricted-paths` o reglas `boundaries/`, Nx y Turborepo.

Es evidencia que ve el propietario, no una decisión:

- **La propuesta:** lo que documenta el proyecto va primero, y la opción dice qué documento lo describe y en qué
  línea. Si el documento describe una organización propia, va primero «Fijar la actual». «Fijar la actual» sigue
  siempre entre las opciones.
- **La adopción no instala una segunda comprobación.** Si la app ya tiene la configuración de la herramienta de la
  arquitectura, o una que ya comprueba fronteras y sirve para cualquiera (ESLint con sus reglas,
  dependency-cruiser), el `check` del contrato la usa:
  - `check.config` apunta a ella;
  - la orden es el script del proyecto que ya la corre, o la de la herramienta con esa configuración;
  - el registro de lo existente es el suyo, si lo tiene.

  La unit de adopción la extiende en su sitio, y queda protegida como si la hubiera instalado Nilo.

## Cómo se adopta

`architecture:apply` escribe el contrato y, si la arquitectura tiene herramienta, abre su unit de adopción en la
initiative `arquitectura-<app>`: una reorganización (`code_unit.intent: "refactor"`) que instala la herramienta del
`check` con las reglas del contrato y registra lo existente que no cumple como `baseline`. El contrato rige desde
antes de que nazca esa unit. Lo existente no bloquea: es deuda que sólo encoge, en otras units de refactor. Lo nuevo
cumple desde el primer día. Sin herramienta (o el ecosistema sin ella) no hay nada que adoptar: rige sólo la
colocación.

## Qué rechaza al planificar

`work:add` y `work:update` lo comprueban con rutas, sin depender del lenguaje:

- `WORK-ARCHITECTURE-PLACEMENT`: un archivo nuevo de la unit no cae en ningún lugar del `placement` de su app. Se
  recoloca en el lugar de su tipo de código; si la tarea de verdad no cabe, se pide al propietario un cambio.
- `WORK-ARCHITECTURE-PROTECTED`: la unit escribe lo que el contrato protege (la configuración de su herramienta, su
  registro). Sólo lo cambia la unit de su adopción o de su migración.

El brief del agente lleva el contrato de cada app que la unit escribe: partes, reglas, lugares y lo protegido.

## Qué rechaza al entregar

- El `check` de cada app que toca un bloque corre en la aceptación de ese bloque, una vez y en su árbol aislado. Una
  violación nueva reprueba (`ARCHITECTURE-CHECK-FAILED`) sea cual sea el riesgo del bloque.
- El gate de escritura deniega lo protegido a cualquier unit que no sea la de su cambio aprobado, y
  `.Nilo/architecture/` a todos.

## La documentación que contradice el contrato

Con un contrato vigente, `nilo inspect` compara con él los documentos de cada app (los ADRs no: registran una
decisión pasada). Un documento que nombra otra arquitectura, o que describe un sitio para el código que el
`placement` no tiene, abre un hallazgo `documentacion-que-engana` con las dos evidencias. Se abre uno por documento y
no se duplica.

- Es de riesgo alto: la documentación humana es del propietario, y su arreglo espera su autorización.
- Nilo nunca edita ese documento por su cuenta. El contrato manda, y el documento lo corrige una unit.
- Cuando el documento vuelve a cuadrar con el contrato, el hallazgo se resuelve.

## Lo que no hace nadie más que el propietario

Ningún agente escribe ni cambia el contrato. `decision:record` y `work:update` no lo tocan, y el gate de escritura
deniega `.Nilo/architecture/`. Una tarea que contradice el contrato se escala; no se resuelve rompiéndolo.

Cambiarlo es otra respuesta suya: `nilo architecture:propose --change --app DIR --session-id ID` le pregunta con las
alternativas y «Mantener la elegida». Si elige otra, `architecture:apply` abre una initiative de migración propia,
separada de las features; el contrato anterior queda en su historial y lo nuevo sigue el contrato nuevo desde ya.

## Tamaño de archivo

Aparte del contrato, `nilo structure:check` es un límite de tamaño con trinquete, sin modelo: falla si un archivo por
encima de `quality.structure.max_file_lines` (400 por defecto) crece o nace por encima. `architecture:propose` añade
al mismo lote la pregunta «Tamaño»; con «Que no crezcan», `architecture:apply` lo registra como validación `lint` del
proyecto. Con `adoption.enforce_existing_debt: true`, también bloquean los que ya
estaban por encima.
