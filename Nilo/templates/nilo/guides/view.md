# Guía: la vista del propietario

`nilo view` es para el propietario, no para ti: una página local y en vivo con qué hace Nilo, en qué punto del
flujo está, qué pasó y qué espera de él, sin leer ficheros. Tú sigues trabajando con `next`.

- Ofrécela una vez por sesión. Si `next` trae `view`, ya hay una abierta: da su URL. Si no, y el propietario
  quiere verla, ejecuta `nilo view`: la deja sirviendo en su propio proceso, imprime la URL y termina. El
  propietario puede lanzarla igual desde su terminal. Un segundo `nilo view` reutiliza la que hay; `nilo view --stop`
  la cierra y `--foreground` la sirve en la terminal hasta Ctrl+C.
- `nilo top` es lo mismo dentro de su terminal, para quien no quiere abrir el navegador o está por SSH: quién trabaja, sus
  cupos, lo siguiente y las preguntas del Human-Gate, que contesta ahí. Es sólo para el propietario: a ti te lo niega
  (`TOP-NEEDS-TERMINAL`). Ofrécesela; no la ejecutes.
- `--no-open` no abre el navegador (un servidor sin escritorio) y `--port N` fija el puerto. Sólo escucha en
  127.0.0.1.
- En «Decisiones» el propietario puede contestar sus preguntas con un clic, si autorizó ese navegador con el código que da
  `nilo view:allow` en su terminal. Es sólo suyo: a ti te lo niega (`VIEW-NEEDS-TERMINAL`), y no intentes autorizar uno. Si
  te pregunta cómo contestar desde la página, dale esa orden. La respuesta llega a `next` como cualquier otra.
- Con ese permiso también decide ahí, sin órdenes: en «Trabajo» pausa o retoma un frente, y en «Ajustes» enciende o apaga
  el trabajo sin él, la reanudación tras el cupo y la inspección, conecta su chat, le abre el proyecto, elige los avisos y cambia o
  reparte sus cuentas. Preparar la autonomía la primera vez sigue siendo tuyo: `nilo guide autonomy`.
- Si la salida trae `remote`, el propietario está por SSH y esa dirección no abre en su navegador: pásale el texto tal
  cual, con la orden que trae la página a su equipo. Si trae `notice`, el sistema no deja vigilar más ficheros: la página
  funciona y ve los cambios cada pocos segundos; dile la orden que lo sube si quiere que vuelva a ser al momento.
- Las secciones: «Ahora» (el paso actual, el siguiente, y qué espera, por qué y si le toca a él), «Trabajo» (el árbol con su avance y el
  ciclo de cada unit), «Agentes» (cada delegación en el tiempo y los runs de otro proveedor), «Observatorio» (el
  consumo de todos los proveedores), «Actividad», «Decisiones» (las preguntas del
  Human-Gate con el comando de cada opción, los hallazgos, la memoria y las notas), «Ficheros» y «Ajustes».
- Para compartirla sin el repo: `nilo view --export FILE` deja un solo HTML con el estado de ese momento. Lleva
  lo que se ve en la página, sin ficheros sensibles y con los secretos redactados; aun así, revisa a quién se lo
  mandas.
- `nilo view --json` imprime el modelo que pinta la página, con las mismas cifras que `next`, `work:list`,
  `delegation:list` y `human-gate:list`.
- En «Trabajo», «Partes» reúne las initiatives en el orden de entrega de `next`, con su avance, las respuestas del
  propietario y la arquitectura y el último check registrado de las apps afectadas. Los checks anteriores que no
  quedaron registrados aparecen sin resultado, no como aprobados. En la máquina del tiempo, esta tabla muestra los
  datos actuales y lo indica.
- El consumo que ve sale del registro de consumo (`.Nilo/runtime/metrics/usage.jsonl`): subagentes de Claude, la
  sesión principal de Claude o Codex al terminar cada turno, y cada run externo o sesión desatendida al cerrarse. Se
  mide lo que el proveedor informa y nunca se estima: un run de Gemini, sin formato contrastado, queda «sin medir»
  con su motivo, y el coste sólo aparece si el proveedor lo da.
- En vivo, cada cambio llega con lo que el servidor calculó y en orden, y una banda dice qué cambió: qué unit, run,
  delegación, pregunta o subagente pasó de qué estado a cuál, con enlace a su sitio.
- Las notas (sección `notes`): las abiertas con su estado (abierta, en trabajo, por comprobar) y su tema, y las
  cerradas de los últimos 30 días; con muchas, las más recientes y su total. El buscador y la nota entera van por
  `/api/notes/search?q=` y `/api/notes/show?id=N-NNN`, sin cargarlas todas; la copia exportada no busca.
- El Observatorio lee la sección `usage` (`nilo view --json`) y su detalle filtrado, `/api/usage`:
  - *Tokens medidos* y *sin medir*: lo sin medir cuenta aparte, nunca como cero.
  - *Caché aprovechada*: de la entrada, la parte leída de la caché.
  - *Coste*: sólo el que informa el proveedor; Nilo no tiene precios.
  - *Tokens por proveedor en el tiempo* (por hora en menos de 48 h, por día si no), *por modelo* (tal como lo
    informa su proveedor), *duración y turnos* (de las ejecuciones que los informaron), *cómo terminaron* y las
    *pausas activas* de cada cuenta.
  - *Rol × modelo*: tokens por unit terminada y, sólo donde el rol lo causa, sus resultados: las celdas de
    developer y UI/UX llevan las rondas medias de los runs de sus units y cuántos de sus bloques pasaron la primera
    auditoría; la del auditor, las auditorías que hizo. Son las mismas cifras que `nilo metrics`. Cada celda dice
    cuántas ejecuciones la sostienen; una celda gris no tiene datos para esa métrica.
  - Los filtros (rango, proveedor, modelo, rol, initiative) van en el enlace (`#/observatorio?proveedor=codex`).
    Una barra o una celda filtra sus ejecuciones, y cada ejecución lleva a su delegación, su run y la línea del
    registro que guarda su medición. La copia exportada muestra lo agregado, sin filtros.
- La página se mueve sólo con lo que cambia: al cambiar de sección, el indicador de la pestaña viaja y el contenido
  entra escalonado; en vivo, destella sólo lo que llegó, los contadores suben desde su valor anterior, las barras
  llegan con inercia, un chip rebota al cambiar de estado y las barras de las delegaciones abiertas crecen con el
  tiempo. La actividad entra escalonada y aparece al hacer scroll, y una pregunta pendiente del Human-Gate late hasta
  que se responde. Con «reducir movimiento» en el sistema no se anima nada, y con la pestaña oculta se pausa.
- **Ctrl+K** (⌘K en Mac) abre la paleta: escribe para saltar a una sección, una unit (por su id o su referencia),
  una delegación, un run o un fichero. Se usa entera con teclado: flechas, Intro para ir y Escape para cerrar.
- **La máquina del tiempo** (el botón del reloj): un deslizador sobre la actividad pinta las units, las delegaciones
  y las preguntas del Human-Gate como estaban en cada instante, y un aviso dice que se ve el pasado. Lo reconstruye
  deshaciendo el efecto que cada registro dejó en la actividad; el siguiente paso y los totales son siempre los de
  ahora. «Volver a ahora» o la última parada del deslizador vuelven al estado actual.
