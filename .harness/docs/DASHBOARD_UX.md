# Dashboard localhost — especificación UX

```text
DOC-ID: DOC-DASHBOARD-UX
STATUS: APPROVED-FOR-HANDOFF
OWNER: product-designer
LAST-VERIFIED: 2026-09-14
SOURCE-UNIT: HUPGRADE-DASHBOARD-UX
```

## Propósito y límite

El dashboard local permite que una persona vea el progreso del Harness sin preguntarle estado al
orchestrator. Su única fuente es la salida v1 de `buildConsumerStatus()` / `status:consumer`; no lee
archivos `.harness` por su cuenta ni construye estado alterno.

Es una vista de consulta. No crea, edita, reclama, aprueba, ejecuta, publica ni libera trabajo. Una
operación gobernada sigue ocurriendo en la terminal y conserva sus gates, claims y aprobaciones.

## Información y jerarquía

La ruta inicial `/` muestra, en este orden:

1. Identidad: `project.name`, `project.adoption_mode` y la hora `generated_at` presentada en la zona
   horaria local. El texto accesible conserva la hora ISO completa.
2. Resumen: `units_done / units_total`, `units_remaining`, y `blocked_units`. La barra de avance usa
   exclusivamente `completion.numerator / completion.denominator`; si el denominador es cero muestra
   “Aún no hay units” y ninguna barra porcentual.
3. Trabajo actual: `current.work_item_id` y `current.status`; cuando `IDLE`, “No hay trabajo activo”.
4. Iniciativas expandibles, con sus fases y sus units. Cada fila de unit presenta sólo `id`, `status`
   y el número/lista de `depends_on` disponible en el contrato.
5. Dependencias: vista de lista, no un grafo obligatorio. Cada relación se expresa como
   “`from` espera `to`”. Un filtro de unit resalta sus relaciones entrantes y salientes.

Los estados se escriben tal como vienen del contrato, con etiqueta legible adicional. La interfaz no
deduce causas, responsables, tiempos estimados, objetivos, rutas, hallazgos ni permisos: no existen
en el contrato público.

## Flujos

### Consulta inicial y actualización

Al abrir localhost, la página solicita el único endpoint que entregue la misma proyección de
`buildConsumerStatus()`. Mientras carga, usa esqueletos con texto anunciable “Cargando estado local”.
Al responder, sustituye el contenido completo de forma atómica; no mezcla una cabecera nueva con
units de una respuesta anterior.

Hay un botón `Actualizar estado`, accionado por usuario, y una indicación de la última hora recibida.
No se requiere sondeo automático. Si frontend agrega recarga automática posteriormente, debe ser
visible, desactivable y no cambiar el significado de los datos.

### Explorar trabajo

Las iniciativas y fases inician contraídas salvo la iniciativa/fase que contiene `current.work_item_id`.
El usuario puede expandirlas con teclado o puntero. Buscar por id filtra unidades, fases e iniciativas
sin hacer llamadas adicionales; limpiar filtro restaura el árbol.

Seleccionar una unit no es una acción de Harness: abre un panel de detalle de sólo lectura con su id,
estado y dependencias. Desde allí se puede volver a la lista sin perder el filtro.

### Ir a la terminal

La única acción operativa permitida es `Ver comandos de Harness`, una ayuda no ejecutable que explica
que las acciones requieren el CLI y sus gates. No muestra comandos que concedan push, commit, release,
claim, aprobación o ejecución. No hay botones “aprobar”, “reanudar”, “arreglar”, “publicar” o
equivalentes.

## Estados de la interfaz

| Situación de contrato/transporte | UI | Acción disponible |
| --- | --- | --- |
| Datos válidos con units | Resumen, árbol y dependencias. `BLOCKED` usa etiqueta de advertencia, no de error. | Actualizar, filtrar, expandir, consultar detalle. |
| `units_total = 0` y `current.status = IDLE` | Estado vacío: “Aún no hay units que mostrar”. Sin progreso porcentual ni aviso de fallo. | Actualizar, ver ayuda de terminal. |
| `HARNESS_NOT_INSTALLED` | Estado de configuración: “Harness no está instalado en este proyecto”. | Reintentar; ver instrucción de instalación sin ejecutarla. |
| `STATUS_SOURCE_INVALID` o `STATUS_SOURCE_INCONSISTENT` | Error de datos: “No se puede mostrar un estado confiable”. No renderizar datos parciales ni el mensaje interno. | Reintentar; ver instrucción para ejecutar diagnóstico en terminal. |
| Fallo de red, servidor no disponible o puerto ocupado | Error de conexión: “No se pudo conectar al dashboard local”. Distinguirlo del error de datos. | Reintentar; volver a la terminal. |
| Respuesta con `schema_version` no compatible | Error de compatibilidad: “Esta versión del dashboard no entiende el estado recibido”. | Actualizar Harness desde el flujo de instalación; no sugerir editar archivos. |

Las causas internas, paths y trazas sólo van al log local de desarrollo, nunca al texto visible ni a
atributos expuestos del DOM.

## Accesibilidad y responsive

- Objetivo mínimo: WCAG 2.1 AA. Contraste de texto/estado >= 4.5:1; el color nunca es la única señal de
  `BLOCKED`, `DONE` o estado actual.
- Cada resumen se presenta como texto además de cifra/gráfico. La barra tiene nombre accesible y
  `aria-valuenow` sólo cuando el denominador es mayor que cero.
- Los expandibles son botones reales con `aria-expanded` y relación con su región. Foco visible,
  orden de tabulación lógico y operación completa con Enter/Espacio/Escape donde aplique.
- Los cambios de carga, actualización y error se anuncian con una región `aria-live="polite"`; errores
  persistentes reciben foco programático una sola vez.
- No usar un grafo dependiente de arrastre, hover o color. La lista textual de dependencias es el
  equivalente funcional obligatorio.
- En ancho reducido, el resumen pasa a una columna y las filas de unit conservan id y estado visibles;
  dependencias se apilan. No ocultar información para caber.

## Contrato de handoff para frontend

El developer puede iniciar `HUPGRADE-DASHBOARD-FRONTEND` sólo cuando consuma un endpoint loopback que
devuelva exactamente el schema `consumer-status` v1 y cuando se cumpla lo siguiente:

- El frontend no importa ni lee `.harness`, `CURRENT.json`, storage, logs, claims, documentación ni
  work items directamente.
- La superficie escucha sólo loopback y no incluye endpoints de escritura.
- La vista funciona con el fixture de estado vacío, un fixture con cada estado de unit y fixtures de los
  tres códigos públicos de error. Las pruebas verifican que no aparecen claves fuera del contrato ni
  datos parciales tras un error.
- Las pruebas de interacción cubren teclado en expandibles, foco del error, actualización manual y la
  alternativa textual para dependencias.
- El launcher posterior puede abrir la URL, pero no puede abrir un navegador antes de que el proceso
  local esté listo ni convertir el dashboard en autoridad de ejecución.

## Fuera de alcance

Autenticación, usuarios, acceso remoto, telemetría, edición de units, acciones de Git/GitHub, ejecución
de comandos, aprobación humana, explicación de bloqueos y estimaciones. Cada uno requeriría un contrato
de datos y una unit propia; no se presume desde esta UX.
