# Guía: explorar el proyecto

La verdad es lo que corre, no lo que dicen los ficheros. Cada hallazgo se demuestra con una prueba contra el
sistema vivo antes de clasificarlo, y nada se declara muerto por su nombre o su fecha. La exploración es de sólo
lectura: detecta, prueba y propone. Lo que muta lo autoriza el propietario en el Human-Gate.

El explorer responde «qué hay y en qué estado»; el hack, «qué podría hacer un atacante».
Si lo observado requiere intención adversaria, registra `class: mejora` y en `action` pide evaluación por el hack;
usa `category: seguridad` sólo en la dimensión `seguridad`. Describe la evidencia observable, sin afirmar
una explotación no probada. La clasificación lleva la propuesta al propietario; aprobada, el orchestrator abre
su initiative y la unit del hack. Una prueba activa conserva su autorización en el Human-Gate.
El hack cita los hallazgos y sondas del explorer sin repetir el inventario; lo descriptivo pendiente vuelve al explorer.

## Cómo se abre

- `nilo explore` (el orchestrator, con su sesión) abre la initiative `exploracion-proyecto`: una unit del explorer
  por grupo de dimensiones (infraestructura, datos y seguridad, código) en un bloque, para lanzarlas en paralelo, y
  la unit de `planeacion` que clasificas tú.
- Se propone, no se impone: lo que el propietario pidió va antes. `next` trae `exploration_offer` una vez al terminar el
  primer trabajo, y otra antes de lanzar un plan grande. Díselo en una frase, con lo que se pierde sin ella, y no la
  empieces sin su sí. Con su respuesta corre tú el comando: `nilo explore` (ahora), `nilo explore:offer --later` (más
  adelante) o `nilo explore:offer --decline` (no; no se vuelve a preguntar). Si no contesta, sigue con lo suyo.
- En una carpeta sin código ni servicios declarados no se abre el grupo de infraestructura; el informe lo dice.
- Un ecosistema grande se acota: una corrida por host o por repo, citando en cada hallazgo de dónde sale.

## La inspección diaria: la exploración sobre lo que cambió

La exploración es la auditoría completa al planificar; la inspección (guía `autonomy`) es la revisión recurrente.
`nilo inspect:explore` abre la initiative `inspeccion-proyecto` con los mismos exploradores, pero su brief sólo lleva
lo commiteado desde la **línea base** (el HEAD de la última pasada con modelo terminada) y lo que marcó `nilo
inspect`. Si te toca uno, no salgas de ese alcance. La línea base avanza cuando el triage (`nilo inspect:triage`)
cierra la pasada; la primera vez, sin nada marcado, sólo se fija. Lo que registras durante una pasada es de ella, va
por su huella (repetido no se duplica) y, como puede llegar entero al propietario, title y proof van en palabras de
todos los días: si lo deja para más adelante, pasa tal cual a una nota. Exploración e inspección no corren a la vez.

## Explorador (un grupo de dimensiones)

1. Lee tu contrato: tus dimensiones, sus categorías de detección y sus sondas.
2. Inventario: `nilo explore:probe --type inventory` tiene los repos y los restos de la instalación. Lo que corre
   se pregunta con sondas: `nilo explore:probe` da el catálogo, y `nilo explore:probe --type TIPO --param
   NOMBRE=VALOR` corre una, en esta máquina: otra se inspecciona con el Nilo instalado en ella y la lees en el hub (`nilo hub:show`).
3. No corras otros comandos por tu cuenta: la evidencia sólo admite sondas registradas y `ruta:línea`, así que lo
   que corras fuera no prueba nada. El gate de escritura no te deja escribir fuera de `.Nilo/`.
4. Cada conclusión es un hallazgo. Redacta el fichero en `.Nilo/exploration/drafts/` y regístralo con
   `nilo explore:finding --from FILE`. Lleva `dimension`, `category`, `class`, `severity`, `subject` (qué cosa,
   estable entre corridas), `title`, `proof`, `consequence`, `impact`, `action`, `mutates`, `effect`, `deletes`,
   `paths` y `evidence`.
   Las sondas de puertos, procesos, contenedores, tareas y almacenamiento ven la máquina entera. Busca qué del proyecto usa
   lo que encuentras: una ruta suya, un puerto que declara, un contenedor de su compose, su proxy. Si nada lo relaciona,
   `belongs_to: "equipo"`, `class` `vigente` o `no-verificado`, y en `relation` qué miraste: va aparte en el informe,
   como un dato, sin `severity`, sin `mutates` y sin preguntas. En la duda es del proyecto, y dices qué falta por comprobar.
5. `title`, `proof` y `consequence` los lee el propietario: sin comandos, rutas ni jerga. El detalle técnico va en
   `impact` y `action`.
6. Cuando tus dimensiones están cubiertas, registra la entrega con `nilo history:record`.

## Sondas con datos permitidos

### Navegador del proyecto

Declara `exploration.browser: { "command": "node scripts/probe-browser.mjs", "domains": ["app.example"] }`.
`nilo explore:probe --type browser --url https://app.example/status` comprueba el dominio exacto antes de ejecutar;
no admite subdominios implícitos ni sufijos. Exige la misma autorización por huella de AC0 que las consultas:
sin ella da el comando para responder en el gate, y un comando cambiado pierde el permiso.

El programa recibe `NILO_PROBE_URL` y una carpeta temporal `NILO_PROBE_OUT`. Debe dejar `screenshot.png`,
`console.json`, `failed-requests.json` y `accessibility.json`. Si falta uno, no es regular o no es válido,
la sonda queda `unavailable`. Nilo conserva la captura local y los JSON redactados en
`.Nilo/exploration/probes/<id>/`, con huellas originales y de lo guardado; el registro lleva extractos redactados.
La carpeta temporal se elimina también si el programa falla. Las capturas pueden contener datos personales:
se quedan fuera de git y no se envían al hub.

Nilo no incluye navegador. Este ejemplo usa el Playwright que ya tenga el proyecto (ARIA snapshots desde 1.49):

```js
import { chromium } from "playwright";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const config = JSON.parse(await readFile(".Nilo/config.json", "utf8"));
const domains = new Set(config.exploration.browser.domains.map((domain) => domain.toLowerCase()));
const out = process.env.NILO_PROBE_OUT;
const browser = await chromium.launch();
try {
  const context = await browser.newContext({ serviceWorkers: "block" });
  // También las redirecciones y los recursos deben quedarse en los dominios declarados.
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    return ["http:", "https:"].includes(url.protocol) && domains.has(url.hostname.toLowerCase())
      ? route.continue() : route.abort();
  });
  const page = await context.newPage();
  const messages = []; const failed = [];
  page.on("console", (message) => messages.push({ type: message.type(), text: message.text() }));
  page.on("pageerror", (error) => messages.push({ type: "pageerror", text: error.message }));
  page.on("requestfailed", (request) => failed.push({ url: request.url(), error: request.failure()?.errorText }));
  page.on("response", (response) => {
    if (response.status() >= 400) failed.push({ url: response.url(), status: response.status() });
  });
  await page.goto(process.env.NILO_PROBE_URL, { waitUntil: "load" });
  await page.screenshot({ path: join(out, "screenshot.png"), fullPage: true });
  const accessibility = await page.locator("body").ariaSnapshot();
  for (const [name, value] of [["console.json", messages], ["failed-requests.json", failed], ["accessibility.json", accessibility]]) {
    await writeFile(join(out, name), JSON.stringify(value));
  }
} finally {
  await browser.close();
}
```

El [snapshot ARIA](https://playwright.dev/docs/api/class-locator#locator-aria-snapshot) se guarda como cadena JSON.
El bloqueo de Service Workers permite [interceptar peticiones](https://playwright.dev/docs/api/class-browsercontext#browser-context-route).
El propietario debe revisar que el programa sólo navega, sin clics ni formularios; Nilo no puede demostrarlo.
Abrir una página ejecuta su JavaScript: usa páginas preparadas para lectura y credenciales con permisos limitados.

### Consultas de datos con nombre

El propietario declara `exploration.queries`, por ejemplo:

```json
{ "exploration": { "queries": {
  "totals": { "command": "node scripts/read-totals.mjs", "description": "Totales de operaciones" }
} } }
```

`nilo explore:probe --type db-read --query totals` sólo elige ese nombre; no acepta SQL ni un comando del agente.
La primera vez se niega sin ejecutar y da el comando para responder la pregunta del gate del proyecto. El
propietario revisa el comando y lo autoriza allí; la respuesta se conserva por huella (AC0), separada de otras
consultas y del despliegue. Un comando cambiado exige otro permiso.

El comando corre desde la raíz del proyecto y obtiene credenciales de su propio entorno: nunca las declares en
config ni las imprimas. Usa un usuario de base de datos de sólo lectura y una consulta acotada. Nilo no puede
demostrar que un programa arbitrario no escribe: el permiso del propietario cubre exactamente ese programa.
El registro conserva huellas del comando y de la salida completa, y un extracto redactado de la salida. Un
fallo queda `unavailable` y no prueba nada.

### Campos HTTP y variables de PM2

El propietario declara en config las rutas JSON permitidas por URL exacta y los flags cuyo booleano puede verse:

```json
{ "exploration": {
  "http_fields": { "https://app.example/status": ["ready", "flags.enabled", "workers.0.active"] },
  "flags": ["FEATURE_ENABLED"]
} }
```

`nilo explore:probe --type http --param url=https://app.example/status --param fields=ready,flags.enabled`
consulta sólo esos campos; las rutas usan puntos e índices numéricos, sin comodines. Un campo no permitido se
rechaza antes de consultar. El resumen indica campos ausentes y descartados por material sensible. El cuerpo sólo
deja su huella, nunca un extracto. Sin `fields`, HTTP conserva estado, tipo y tamaño.

`nilo explore:probe --type pm2env --param process=api` consulta PM2 en esta máquina. Por variable da `set` o
`unset` (vacía o nula); sólo para nombres en `flags` devuelve `value` booleano cuando el original es `true`,
`false`, `0` o `1` (también sus cadenas). Cualquier otro valor sólo da presencia. Si el nombre del proceso es
ambiguo, usa su id. Ni el entorno ni un extracto se guardan: sólo el resumen y la huella de la respuesta.

## Lo que exige cada clase

| Clase | Prueba |
| --- | --- |
| `publicado-sin-registrar` | `compare` con huellas iguales: es producción sin commit, se propone commitear |
| `trabajo-ajeno` | `compare` con huellas distintas: es trabajo a medias de alguien, no se toca |
| `muerto` | una sonda de vida (`processes`, `ports` o `containers`) y `traffic` de 7 días o más sin personas |
| `duplicado` | la vida de las dos instancias y el `traffic` de cada una |
| `caida-o-exposicion` | la ruta en `proxy` y la sonda de su puerto (`ports`, o `http` para ver quién responde) |
| `falsa-alarma` | la sonda que lo desmiente |
| `vigente`, `mejora` | una evidencia, sonda o `ruta:línea` |
| `no-verificado` | `missing`: qué prueba faltó; en el informe va en «Lo no verificado», nunca como problema |

Una sonda `unavailable` no prueba nada. Si los logs no cubren 7 días, «muerto» y «duplicado» son no verificados.
Lo que se borra exige una sonda `usage` de la ruta o del volumen.

Antes de alarmar por un 200 a un nombre de credencial, mira con `http` el tipo de contenido y el tamaño: casi
siempre es el fallback HTML. Nunca imprimas el contenido. Los secretos se comparan por huella (la da el
inventario), nunca en claro.

## Categorías por dimensión

- **topologia:** rutas del proxy a puertos muertos o tomados por otro servicio; servicios duplicados vivos a la
  vez (tareas de fondo dobles, un nombre interno que resuelve a los dos).
- **despliegue:** lo publicado sin registrar, comparado fichero a fichero con lo que corre; las definiciones que
  mienten (compose contra los contenedores reales, `definitions` para su validador).
- **datos:** migraciones aplicadas a mano, comprobadas por su efecto en el esquema. Se registra el fichero y se anota
  «no correr con el migrador»; nunca se edita SQL ya aplicado.
- **practicas:** documentación e instrucciones viejas que engañan a personas e IA. Lo que un documento contradice
  del contrato de arquitectura elegido ya lo abre `nilo inspect`, sin modelo; no lo dupliques.
- **seguridad:** secretos en comentarios o en el historial; rutas con CSP relajada que ya no se usan.
- **operacion:** piezas sin uso, programas de una sola vez ya cumplidos, programas que nombran lo que no existe o
  harían daño si se corren hoy, y restos (contenedores `-prev`/`-old`, `dist.prev-*`, `.env.bak`, un `.Nilo`
  anidado, salidas sueltas de agentes, configuración local sin ignorar).
- **arquitectura:** además de servicios, repos y cómo se comunican, `arquitectura-del-codigo`: cómo se organiza
  cada app (por tipo, por funcionalidad, capas o ninguna), las carpetas que mezclan de todo y lo que cruza de una
  funcionalidad o de una app a otra, con `ruta:línea`. Lo que el proyecto ya declaró (sus documentos de
  arquitectura y las configuraciones que ya hacen cumplir fronteras) es evidencia de esa misma detección; no lo
  vuelvas a registrar como hallazgo. Su pregunta al propietario no la redactas tú: en la
  clasificación, `nilo architecture:propose` la deja en el mismo lote, con sus alternativas y la de tamaño
  (`structure:check`); guía `architecture`.
- **arquitectura, pruebas, metodologia, interfaz:** lo vigente y las mejoras, por gravedad. Lo que descubras que
  el flujo debe saber va en `discovered` de un hallazgo vigente: la validación que el proyecto corre, su comando de
  despliegue o las rutas de su interfaz.

## Clasificación (la unit de planeacion)

1. Revisa los hallazgos (`nilo explore:findings`) y reescribe con `nilo explore:finding --id H-NNN --from FILE` los
   que no se sostengan.
2. `nilo explore:classify` y `nilo architecture:propose`: Nilo compone el lote del Human-Gate. Pregunta una autorización por cada hallazgo que
   muta y una decisión por cada mejora, en palabras de todos los días (qué es, la prueba y qué pasa si se quita).
   También escribe `EXPLORACION.md` y las salidas: la memoria por dimensión, las validaciones, el despliegue y las
   rutas de interfaz.
3. Suelta el claim. La unit queda retenida hasta que el propietario responda; el resto del flujo sigue.
4. Con las respuestas, reclámala otra vez y corre `nilo explore:apply`. Crea una unit de limpieza por tema y por
   autorización concedida, y la verificación. Una denegada no crea nada.
5. Cada mejora aprobada es un pedido aparte, no trabajo de `exploracion-proyecto`: abre su propia initiative, con
   lo que resuelve y lo que publica sola (guía `initiatives`), y anótala con
   `nilo explore:finding --id H-NNN --request SLUG`.

## Limpieza y verificación

- Lo que cambia un repo es una unit de código: sólo las rutas del hallazgo, y el PASS commitea por repo. Su
  aceptación es `nilo explore:verify --finding H-NNN`.
- Lo que necesita root se entrega como un programa idempotente en `.Nilo/exploration/programs/`. Respalda,
  prueba (`nginx -t` o equivalente), recarga y vuelve atrás solo si falla. Antes de él va el diff de lo que
  cambiaría frente a lo vivo, sin comentarios. El auditor lo exige.

```sh
#!/bin/sh
set -eu
BACKUP="/var/backups/nilo-$(date +%Y%m%d%H%M%S)"
mkdir -p "$BACKUP" && cp -a /etc/nginx "$BACKUP/"           # respaldo
# … el cambio, idempotente: no falla ni duplica si ya está hecho …
if nginx -t; then systemctl reload nginx                    # prueba y recarga
else rm -rf /etc/nginx && cp -a "$BACKUP/nginx" /etc/nginx; exit 1; fi   # vuelta atrás
```

- La verificación hace el humo de cada sitio y API afectados con `http`, y comprueba con `ports` y `http` que las
  rutas y los puertos que debían cerrarse ya no llegan. Lo durable va a la memoria (`nilo memory:add`), lo
  pendiente a units y la vuelta atrás al hallazgo (`nilo explore:finding --id H-NNN --rollback TEXT`).
