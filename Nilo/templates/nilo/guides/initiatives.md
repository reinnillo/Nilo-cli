# Initiatives: una por problema, y cada una se publica sola

Léela al convertir en trabajo una investigación, un pedido grande o las mejoras de una exploración.

## Partir el trabajo

- Un pedido nuevo abre un frente nuevo: declara `placement.stream` con `{ "id": "slug", "title": "Nombre del pedido" }` en su primera initiative y el mismo id en las demás. No reutilices un frente de otro pedido. `nilo stream:list` muestra los frentes y su avance.
- Para initiatives anteriores, propón las agrupaciones al propietario y, sólo cuando las confirme, aplica `nilo stream:assign --stream ID --title TITULO --initiatives A,B`.
- Pausar un frente es del propietario: cuando diga «pausa X», corre `nilo stream:pause --stream ID [--reason TEXTO]`; «retoma X»
  es `nilo stream:resume --stream ID`. En pausa, sus units no salen en `next` para ninguna sesión ni para la autonomía, y
  vuelven como quedaron. Lo que una unit tenía reclamado termina su paso y suelta; no abras nada nuevo del frente.
- Si el propietario quiere que **esta sesión** trabaje sólo unas initiatives, sin parar las demás para nadie, no pauses:
  `nilo session:purpose work --session-id ID --initiatives A,B`. `next` y el fin de turno no salen de ellas.
  Sin fijar nada, el fin de turno sigue sólo con las que tu sesión reclamó, delegó o planificó: otra la pide el propietario.
- Una consulta que acaba en trabajo no se vuelve a investigar: `nilo session:purpose work --session-id ID` y el
  frente nuevo con lo investigado en `placement.stream`, `"summary"` (qué se encontró) y `"note": "N-NNN"` (la nota que lo
  guarda entero) o `"sources": ["ruta", …]` (lo que lo respalda). `stream:list` y la vista lo enseñan como su origen.
  Si el propietario dice que va primero, confirma con él y corre `nilo stream:pause --all --except FRENTE --reason
  TEXTO`: pausa los demás frentes activos, que se retoman uno a uno con `stream:resume`. Después, `nilo
  session:purpose work --session-id ID --stream FRENTE` para trabajarlo en esta misma sesión.
- Una initiative resuelve un solo problema o mejora y llega sola a producción. Si el trabajo trae varios (una
  columna de datos, un cálculo, una pantalla, un correo), son varias initiatives, cada una con su árbol.
- Antes de escribir el árbol, revisa cada parte con estos cuatro criterios. Basta uno para separarla en su propia
  initiative:
  1. Se publica sola: el propietario la vería útil en producción aunque las demás no existieran.
  2. Se prueba sola: se comprueba de punta a punta sin las demás.
  3. Depende de un servicio externo o de otra aprobación: manda datos fuera (a un proveedor de IA, a otra API) o
     necesita un permiso que las demás no.
  4. Usa otros datos o permisos: otras tablas, otros roles de usuario, otros secretos.
  Sólo van juntas si no pueden publicarse por separado (un cambio de esquema y su primer uso).
- Ejemplo: «subir facturas y leerlas con IA». Subir sin leer quizá no parezca útil a nadie (criterio 1), pero leerlas
  manda la factura a un proveedor externo y pide otra aprobación (criterio 3): son dos initiatives, y la subida
  se publica primero.
- Si el pedido da más de una parte, enséñale al propietario la lista antes de escribir el árbol: cada parte con su
  número de orden de entrega, lo que resuelve y el criterio que la separa. Es para informar, no para aprobar:
  sigue con el árbol y corrige si él te lo pide. Después, `nilo work:plan:write` o `nilo work:add`.
- Las fases y los bloques ordenan el trabajo dentro de una initiative; no sirven para meter otro propósito.

## Qué declarar

- `purpose` (`--initiative-purpose`, o `initiative_purpose` en `--from`): el problema en una frase, en palabras del
  propietario. Si necesitas una «y» para unir dos problemas, son dos initiatives.
- `release` (`--initiative-release`, o `initiative_release`): qué ve el propietario en producción cuando termina,
  sin las demás.
- `signals` (`--initiative-signals`, o `initiative_signals`), si se cumple alguna y aún no se ve en el código:
  `guarda-datos`, `tiene-usuarios`, `se-publica`, `varios-servicios`. Con ellas Nilo sugiere al propietario lo que ese
  proyecto va a necesitar (guía `suggestions`). Declara lo que se va a construir, no lo que podría llegar a ser.
- Nilo exige las dos primeras al abrir la initiative (`nilo work:add`, `nilo work:plan:write`) y las muestra en
  `nilo work:review` y en `nilo view`, para que el propietario vea de un vistazo si una mezcla cosas.

## Dependencias entre initiatives

- Una unit no depende de una unit sin terminar de otra initiative: `nilo work:add` y `nilo work:update` lo
  rechazan (`WORK-DEPENDENCY-CROSS-INITIATIVE`).
- Si una initiative aprovecha algo de otra, funciona sin ello (degradación elegante): muestra lo que hay, oculta
  lo que falta o usa un valor por defecto, y lo aprovecha cuando la otra se publique.
- Depender de una unit ya `DONE` se admite: esa parte ya está publicada y no hace esperar a nadie.
- Si dos partes no se pueden publicar por separado, van en la misma initiative.

## Árboles anteriores

- Una initiative marcada `restructure_required` (motivo «declarar propósito y publicación») sigue trabajando sus
  units. Antes de planificar más en ella, reescribe su árbol con `nilo work:plan:write` declarando `purpose` y
  `release`.
- Si ya mezcla propósitos, parte lo pendiente con `nilo work:split --initiative ID --units U-000,U-001 --title TEXT
  --initiative-purpose TEXT --initiative-release TEXT`: lo que aún no empezó pasa a una initiative nueva con su fase y
  su bloque, y lo cerrado o en curso se termina donde está. Enséñale antes al propietario qué pasa y por qué criterio.
- Las dependencias cruzadas que ya había no se rompen: `nilo validate` y `nilo work:review` las avisan con su
  remedio.
