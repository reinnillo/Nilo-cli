# Brand Discovery — nombre de una palabra para "Project Harness"

```text
DOC-ID: DOC-BRAND-DISCOVERY
STATUS: PROPOSAL
OWNER: propietario del proyecto (decision pendiente)
ROLE: architect
UNIT: HUPGRADE-BRAND-DISCOVERY
LAST-VERIFIED: 2026-09-14
UPDATE-TRIGGERS: el propietario elige nombre, caduca una reserva de npm/GitHub/dominio, o cambia el contrato del CLI
```

> **Esta propuesta no selecciona el nombre final; la decision corresponde al propietario del proyecto.**
>
> Este documento entrega alternativas reales con su coste y lo que se pierde al elegirlas. Una sola
> opcion no seria una propuesta, seria una decision disfrazada. El `architect` no decide, no crea units
> y no implementa nada de lo descrito aqui.

## Navegacion

- [Indice documental](README.md)
- [BRAND_SYSTEM.md](BRAND_SYSTEM.md) — identidad visual (hoy en `DRAFT`, sin contrato)
- [PRODUCT.md](PRODUCT.md)
- [RELEASES.md](RELEASES.md)

## 1. Problema

El nombre actual tiene tres capas distintas, y conviene no confundirlas:

| Capa | Valor actual | Fuente verificada |
| --- | --- | --- |
| Nombre de producto | `Project Harness` | `README.md:3`, `src/cli.mjs:44` |
| Paquete npm | `portable-project-harness` | `package.json:2` |
| Comando CLI (`bin`) | `project-harness` | `package.json:6-8`, `bin/project-harness.mjs` |
| Directorio de estado | `.harness/` | literal embebido en ~30 modulos de `src/**` |
| Dominio de identidad de esquemas | `https://project-harness.dev/schema/*.json` | `$id` en `templates/harness/*.schema.json` |

`Project Harness` es descriptivo, no distintivo: "harness" es vocabulario comun en testing (test harness)
y "project" no aporta nada. No es registrable como marca fuerte, no es buscable y el paquete
`portable-project-harness` es largo para escribir e imposible de recordar.

La oportunidad de marca es real, pero el coste de migracion tambien: **1213 ficheros** del repositorio
(excluyendo `node_modules`, `.git` y worktrees) contienen alguna de las tres cadenas, con **3091**
ocurrencias. De esos, **1132 estan bajo `.harness/`** — en su mayoria documentacion generada e historial
inmutable. Ver seccion 5.

## 2. Metodo de verificacion (y sus limites)

Esta propuesta **si** ejecuto verificacion real, no conocimiento general. Metodo:

- **npm**: `GET https://registry.npmjs.org/<nombre>`. Un `404` significa nombre libre en el registro
  publico en la fecha de verificacion; cualquier otra respuesta se reporta con version, descripcion y
  fecha de publicacion.
- **GitHub**: `gh api "search/repositories?q=<nombre>+in:name"` — numero total de repositorios cuyo nombre
  contiene el termino, y los tres mejor posicionados con su numero de estrellas.

Limites que el propietario debe asumir antes de decidir:

1. **Fecha de corte.** Todo lo verificado aqui es del **2026-09-14**. Un nombre libre hoy puede publicarse
   manana. Ninguna de estas comprobaciones es una reserva.
2. **No se verifico disponibilidad de dominio** (`.dev`, `.com`, `.io`). Requiere consulta WHOIS/registrador
   y no se ejecuto. Es bloqueante porque los `$id` de los esquemas ya dependen de un dominio.
3. **No se verifico registro de marca** (USPTO / EUIPO / OEPM). Un nombre libre en npm puede estar
   registrado como marca en la clase de software. Requiere revision legal, fuera del alcance de este rol.
4. **No se verifico la organizacion de GitHub** ni el handle social. La busqueda de repositorios no dice si
   la *organizacion* con ese nombre esta tomada.
5. **La busqueda de GitHub por `in:name` sobrestima.** Cuenta coincidencias parciales y apellidos. Los
   numeros de abajo sirven para comparar ruido relativo, no como recuento exacto de colisiones reales.

## 3. Hallazgo critico: dos nombres candidatos ya estan ocupados en este mismo dominio

Antes del catalogo, el resultado mas importante de la investigacion:

- **`latigo`** — npm **ocupado**, publicado el **2026-07-19**, descrito como *"a development framework for
  LLM/agentic work featuring repo doctor with mutation-proven checks, PreToolUse guards, session protocol,
  and a local web portal"*. Es decir: un producto **directamente competidor** de este, publicado hace dos
  meses, con vocabulario casi identico. Descarte duro.
- **`bosun`** — npm **ocupado** (v0.43.1) por *"AI-powered orchestrator supervisor — manages AI agent
  executors with failover, auto-restarts..."*, y ademas `bosun-monitor/bosun` con **3389 estrellas** en
  GitHub. Doble colision. Descarte duro.

Esto confirma que el espacio semantico "gobernanza de agentes" se esta poblando rapido, y que elegir por
intuicion sin verificar es un riesgo concreto, no teorico.

## 4. Catalogo de opciones

Convencion comun a todas: si el nombre es `X`, el paquete npm seria `x` (ya en kebab-case por ser una sola
palabra, sin transformacion necesaria) y el comando CLI `x`. La seccion 7 detalla la recomendacion.

---

### 4.1 `Remuda`

**Semantica.** En la tradicion vaquera, la *remuda* es el conjunto de caballos de refresco del que un
jinete toma una montura para cada tarea. Es la metafora mas exacta del producto: el propietario no gobierna
*un* agente, gobierna un **conjunto de roles** (`architect`, `developer`, `auditor`, `debugger`,
`planner`...) y toma el adecuado para cada unit, con claim y devolucion. La palabra ya implica pluralidad
gobernada y rotacion, que es literalmente el modelo de `roles/catalog.json` y de `claim`/`release`.

**Colision verificada (2026-09-14).**
- npm: **LIBRE** (HTTP 404).
- GitHub: 16 repositorios con `remuda` en el nombre; el mayor, `yendo-eng/remuda`, con 12 estrellas.
  Ruido despreciable, sin proyecto de referencia.

**npm / CLI.** `remuda` (6 letras, kebab-case trivial). Comando `remuda`. Sin ambiguedad de escritura para
un hispanohablante; un anglofono lo escribe bien al oirlo.

**Pros.** Metafora precisa y no gastada; libre en npm hoy; raiz espanola coherente con la documentacion del
proyecto, que es en espanol; no arrastra connotacion coercitiva.

**Contras.** Desconocida fuera del ambito vaquero/hispano — necesita una linea de explicacion en el README
para siempre; un anglofono no deduce el significado, asi que la marca no "trabaja sola"; homofonia parcial
con "remuda"/"remudar" (cambiar de ropa) puede leerse como trivial.

**Que se pierde al elegirla.** Se pierde la legibilidad inmediata en ingles: el nombre no explica el
producto a primera vista, a diferencia de `Warden` o `Tether`. Toda la carga descriptiva se traslada al
tagline y a la documentacion.

---

### 4.2 `Cabestro`

**Semantica.** Doble sentido util: es el ronzal con el que se conduce a un animal, y tambien el **buey o
manso adiestrado que guia a la manada**. Las dos lecturas describen el producto: una restriccion fisica que
conduce sin inmovilizar, y un elemento entrenado que marca el camino al resto. Encaja con la tesis del
harness: el agente se mueve, pero atado a units, claims y gates.

**Colision verificada (2026-09-14).**
- npm: **LIBRE** (HTTP 404).
- GitHub: **0 repositorios** con `cabestro` en el nombre. El resultado mas limpio de todo el catalogo.

**npm / CLI.** `cabestro` (8 letras). Comando `cabestro` — largo para teclear repetidamente en una CLI que
se invoca decenas de veces por sesion (`cabestro work:list`, `cabestro validate --scope integrity`).

**Pros.** Colision practicamente nula en npm y GitHub; metafora doble y rica; fuerte distintividad para
registro de marca precisamente por ser inusual en ingles.

**Contras.** Ocho letras y un grupo `-str-` que un anglofono deletrea mal al oirlo; el comando es
incomodo y empujaria a inventar un alias corto, lo que fragmenta la marca; cero reconocimiento
internacional.

**Que se pierde al elegirla.** Se pierde ergonomia de CLI, que en esta herramienta es un atributo de
producto, no cosmetico: el propietario y los agentes escriben el comando constantemente. Se gana el nombre
mas defendible legalmente del catalogo a cambio del mas incomodo de usar.

---

### 4.3 `Surcingle`

**Semantica.** Es la cincha larga que **rodea el cuerpo entero** y mantiene unido el resto del arnes: sin
ella las demas piezas se sueltan. Describe con precision el rol del producto respecto a sus subsistemas —
units, claims, delegaciones, receipts, knowledge, storage no son el producto; la pieza que los mantiene
solidarios si lo es.

**Colision verificada (2026-09-14).**
- npm: **LIBRE** (HTTP 404).
- GitHub: **0 repositorios** con `surcingle` en el nombre.

**npm / CLI.** `surcingle` (9 letras, la mas larga del catalogo). Comando `surcingle`.

**Pros.** Termino ingles real y preciso; libre en ambos registros; metafora estructural superior a la de
"atar" (no es solo restringir, es cohesionar).

**Contras.** Nueve letras es prohibitivo para un CLI; casi nadie conoce la palabra ni sabe pronunciarla
(`SUR-sing-gul`); se escribe mal con facilidad (`surcingel`, `sircingle`), lo que envenena las busquedas y
el soporte.

**Que se pierde al elegirla.** Se pierde memorabilidad y tipeo. La precision semantica no compensa que el
usuario no pueda repetir el nombre despues de oirlo una vez.

---

### 4.4 `Invigil`

**Semantica.** De *invigilate*: supervisar un examen para impedir que el examinado haga trampa. Es, sin
metafora, la funcion exacta del flujo `developer → auditor` y de la prohibicion de auto-aprobacion: el
sistema existe porque no se confia en que el ejecutante se califique a si mismo. Ninguna otra opcion
describe el nucleo del producto con tanta literalidad.

**Colision verificada (2026-09-14).**
- npm: **LIBRE** (HTTP 404) para `invigil`.
- GitHub: 694 repositorios con `invigil` en el nombre, pero el ruido es de `invigilator` /
  `online-invigilation` (anti-cheat academico); el mayor relevante, `invigil/invigil`, con 1 estrella.

**npm / CLI.** `invigil` (7 letras). Comando `invigil`.

**Pros.** Ajuste semantico con la tesis del producto (separacion de roles, auditoria, no auto-aprobacion);
libre en npm; suena serio e institucional, coherente con un producto de gobernanza.

**Contras.** `invigil` es un **truncamiento**, no una palabra: la palabra real es `invigilate` /
`invigilator`, asi que el nombre parece incompleto; "invigilate" es britanico y practicamente desconocido
en EE.UU.; arrastra connotacion escolar y punitiva (vigilar a un tramposo) que puede repeler a quien ve al
agente como colaborador, no como sospechoso.

**Que se pierde al elegirla.** Se pierde la neutralidad del encuadre. El nombre toma partido: declara que
los agentes son examinados bajo sospecha. Es coherente con el producto, pero cierra la puerta a
posicionarlo como herramienta de *productividad* asistida.

---

### 4.5 `Hames`

**Semantica.** Las *hames* son las dos piezas rigidas de la collera que **transmiten el tiro** desde el
animal a la carga: sin ellas la fuerza no llega a ninguna parte. Metafora de canalizacion, no de freno —
el producto no frena al agente, encauza su trabajo hacia un resultado atribuible.

**Colision verificada (2026-09-14).**
- npm: **LIBRE** (HTTP 404).
- GitHub: 372 repositorios, pero es ruido de apellido (`baek-labs/hames`, 5 estrellas) y de coincidencia
  parcial (`hamester`). Sin proyecto de referencia.

**npm / CLI.** `hames` (5 letras). Comando `hames` — excelente ergonomia.

**Pros.** Corto y comodo; libre en npm; metafora positiva (transmitir fuerza util) en vez de restrictiva.

**Contras serios.** En ingles de Irlanda, *"to make a hames of something"* es una expresion idiomatica
corriente que significa **estropear algo, hacerlo un desastre**. Llamar `hames` a una herramienta de
control de calidad regala la broma. Ademas se lee como apellido y como plural, lo que complica la
concordancia ("Hames is..." vs "Hames are...").

**Que se pierde al elegirla.** Nada tecnico; se pierde control sobre la lectura del nombre. El riesgo no es
de colision de registro sino de connotacion, y ese no se arregla con documentacion.

---

### 4.6 `Quirt`

**Semantica.** Fusta corta de jinete. Comparte el campo semantico ecuestre con `harness`, y es la opcion
mas breve y fonicamente contundente del catalogo.

**Colision verificada (2026-09-14).**
- npm: **LIBRE** (HTTP 404).
- GitHub: 41 repositorios, todos de baja senal (`flaccid-wasteland/quirt`, 0 estrellas); el resto es ruido
  de `quirty-` y `Qurit`.

**npm / CLI.** `quirt` (5 letras). Comando `quirt` — la mejor ergonomia del catalogo junto con `hames`.

**Pros.** Corto, distintivo, libre; sonido memorable; espacio de nombres practicamente vacio.

**Contras.** La semantica es **coercitiva y punitiva**: una fusta castiga, no gobierna. Choca de frente con
el modelo del producto, que se basa en aprobacion humana explicita, consentimiento y evidencia, no en
castigo. Ademas `qu-` seguido de `-irt` se confunde al oido con `quirk` y `squirt`, este ultimo con
connotacion infantil.

**Que se pierde al elegirla.** Se gana ergonomia y se pierde coherencia de discurso. Todo el vocabulario
del proyecto (aprobacion, recibo, delegacion, auditoria) es de gobernanza consentida; el nombre diria lo
contrario.

---

### 4.7 `Cincha`

**Semantica.** La cincha que aprieta y asegura el arnes; el verbo *cinchar* significa ademas "esforzarse
con constancia". Metafora de ajuste progresivo, compatible con la idea de gates que se van cerrando.

**Colision verificada (2026-09-14).**
- npm: **LIBRE** (HTTP 404) para `cincha`.
- GitHub: 20 repositorios, dominados por el ruido de **Cinchapi** (`cinchapi/cinchapi-pubsite`), una
  empresa de datos existente.
- **Colision adyacente confirmada**: el paquete npm `cinch` (sin `a`) **esta ocupado** desde 2011
  ("Async control flow made easy", abandonado).

**npm / CLI.** `cincha` (6 letras). Comando `cincha`.

**Pros.** Corto, pronunciable, libre en npm; raiz espanola coherente con la documentacion del proyecto.

**Contras.** Vive a una letra de `cinch`, palabra inglesa comun ("it's a cinch" = es facil) cuyo paquete npm
ya esta tomado: confusion permanente al dictar el nombre y riesgo de que los usuarios instalen `cinch` por
error. La marca Cinchapi ocupa el espacio de busqueda en el sector de datos.

**Que se pierde al elegirla.** Se pierde la unicidad fonetica. Un nombre que hay que deletrear cada vez que
se dice ("cincha, con a al final") es un nombre que no protege su propio trafico.

---

### 4.8 `Brida`

**Semantica.** La brida gobierna la direccion del animal transmitiendo intencion con minima fuerza. Es la
mejor metafora de "control de baja friccion" del catalogo, y en ingenieria `brida` tambien designa la pieza
que une dos elementos de forma sellada y verificable — lectura secundaria muy alineada con receipts e
integridad.

**Colision verificada (2026-09-14).**
- npm: **LIBRE** (HTTP 404).
- GitHub: **colision real y fuerte** — `federicodotta/Brida` con **1894 estrellas**, una herramienta
  conocida de *security testing* (puente Frida/Burp Suite). Total de 1962 repositorios con el termino.

**npm / CLI.** `brida` (5 letras). Comando `brida`.

**Pros.** Corto, elegante, doble lectura (ecuestre e ingenieril), libre en npm.

**Contras decisivos.** La colision en GitHub no es ruido: es un proyecto establecido, con casi 1900
estrellas, en el **espacio adyacente de herramientas de seguridad para desarrolladores**. Es exactamente el
publico que encontraria este producto. La busqueda "brida github" devuelve el otro proyecto durante anos.

**Que se pierde al elegirla.** Se pierde el canal de descubrimiento organico. npm libre no basta cuando el
nombre ya tiene dueno de facto en la memoria de la comunidad tecnica.

---

## 5. Opciones descartadas, con la evidencia que las descarta

El propietario menciono `Warden`, `Ratchet` y `Yoke` como ejemplos de riesgo. Se verificaron junto con otras
opciones semanticamente atractivas. Todas se descartan:

| Nombre | Estado npm (2026-09-14) | Motivo de descarte |
| --- | --- | --- |
| `latigo` | **Ocupado** — framework de gobernanza de agentes LLM, publicado 2026-07-19 | Competidor directo, mismo dominio y vocabulario |
| `bosun` | **Ocupado** — v0.43.1, "AI-powered orchestrator supervisor" | Competidor directo + `bosun-monitor/bosun` (3389★) |
| `tether` | **Ocupado** — v3.0.2, mantenido (ultima publicacion 2025-12-07) | Paquete vivo y popular + colision con la stablecoin Tether |
| `warden` | Ocupado — v0.1.1, abandonado desde 2014 | Nombre saturado en el ecosistema; reclamacion no fiable |
| `bridle` | Ocupado — v1.0.2, abandonado desde 2018 | Ocupado pese al abandono |
| `writ` | Ocupado — v0.2.0, publicado 2026-03-18 | Activo y reciente |
| `belay` | Ocupado — v1.5.0, libreria de componentes React | Activo; metafora buena, registro cerrado |
| `halter` | Ocupado — v2.5.7 (2020), router web | Ocupado |
| `trammel` | Ocupado — v6.0.2 (2024), "get directory size" | Activo y en el mismo ecosistema de tooling |
| `cinch` | Ocupado — v0.1.1, abandonado desde 2011 | Ocupado; ver `Cincha` (4.7) |
| `warrant`, `assay`, `vouch`, `imprimatur` | Ocupados, todos abandonados entre 2013 y 2015 | Ocupados; recuperarlos exige disputa con npm, sin garantia |

Nota sobre nombres "ocupados pero abandonados" (`warden`, `bridle`, `cinch`, `warrant`, `assay`, `vouch`,
`imprimatur`): la politica de disputas de npm permite en teoria reclamar nombres inactivos, pero el proceso
es discrecional, lento y sin garantia de exito. **No es una via planificable.** Si el propietario se
enamora de uno de estos, la alternativa realista es un scope: `@scope/warden`.

`Ratchet` y `Yoke` no se comprobaron en npm por falta de tiempo de verificacion, pero por conocimiento
general ambos tienen ocupacion conocida (`ratchet` en el ecosistema Rust/WebSocket; `yoke` como herramienta
de despliegue de Kubernetes). **Marcado explicitamente como no verificado en esta sesion**; si el
propietario los considera, deben comprobarse antes de decidir.

## 6. Resumen comparativo

| Opcion | npm libre | Ruido GitHub | Letras CLI | Ajuste semantico | Riesgo principal |
| --- | --- | --- | --- | --- | --- |
| `Remuda` | Si | Muy bajo (16, max 12★) | 6 | Alto (pool de roles) | Opacidad en ingles |
| `Cabestro` | Si | **Nulo (0)** | 8 | Alto (guia + ronzal) | Comando largo, dificil de deletrear |
| `Surcingle` | Si | **Nulo (0)** | 9 | Alto (cohesion) | Impronunciable, muy largo |
| `Invigil` | Si | Bajo (ruido academico) | 7 | **Muy alto** (auditoria) | Truncamiento; tono punitivo |
| `Hames` | Si | Bajo (ruido de apellido) | 5 | Medio (transmision) | Idiom negativo en Irlanda |
| `Quirt` | Si | Muy bajo (41, max 0★) | 5 | Bajo (coercitivo) | Contradice el discurso del producto |
| `Cincha` | Si | Medio (Cinchapi) | 6 | Medio (ajuste) | Confusion con `cinch` (ocupado) |
| `Brida` | Si | **Alto (1894★ adyacente)** | 5 | Alto (direccion) | Colision real en security tooling |

Si el propietario prioriza **espacio de nombres limpio**: `Cabestro` o `Surcingle`.
Si prioriza **ergonomia de CLI**: `Quirt` o `Hames` (ambos con contras de connotacion).
Si prioriza **equilibrio**: `Remuda` es la unica que no tiene un contra descalificante.
Si prioriza **precision de significado**: `Invigil`, asumiendo el tono.

La eleccion entre estos ejes **es la decision del propietario**, y este documento no la toma.

## 7. Recomendacion de nombres de paquete y comando

Patron propuesto para cualquier nombre `X` elegido:

```text
Producto:        X                       (capitalizado en prosa: "Remuda")
Paquete npm:     x                       (si el registro esta libre)
                 @<scope>/x              (si no lo esta, o para reservar el scope de la organizacion)
Comando CLI:     x                       (bin unico; sin alias permanentes)
Directorio:      .harness/               (SIN CAMBIOS — ver seccion 8, restriccion C1)
Dominio esquemas: https://x.dev/schema/  (requiere verificar y adquirir el dominio ANTES de decidir)
```

Ejemplo concreto, si el nombre elegido fuera `Remuda`:

```text
package.json  "name": "remuda"
package.json  "bin":  { "remuda": "./bin/remuda.mjs" }
Uso:          remuda validate --project . --scope integrity
```

**Recomendacion sobre el scope.** Aunque el nombre plano este libre, conviene publicar tambien
`@<org>/x` y apuntarlo al mismo contenido. Cuesta poco y cierra la puerta a que un tercero ocupe la
variante con scope y genere confusion de suministro. Esta es una recomendacion, no una decision.

**Recomendacion sobre el prefijo actual.** El prefijo `portable-` de `portable-project-harness` debe
desaparecer con la migracion: describe una propiedad de implementacion (portabilidad), no la identidad del
producto, y alarga el nombre sin beneficio.

## 8. Plan de transicion de marca (propuesta, no implementada)

### Restricciones verificadas que condicionan el plan

Estas no son estimaciones; se leyeron del arbol en esta sesion.

- **C1 — `.harness/` NO debe renombrarse en esta migracion.** El literal `".harness"` esta embebido en
  ~30 modulos de `src/**` (`agents.mjs`, `capabilities.mjs`, `connectors.mjs`, `doctor.mjs`,
  `install.mjs`, `paths.mjs`...) y es el **contrato en disco de toda instalacion existente**. Renombrarlo
  convierte un cambio de marca en una migracion de datos de cada consumidor. La marca y el directorio de
  estado deben desacoplarse: el directorio puede seguir llamandose `.harness` indefinidamente, igual que
  `.git` sobrevive a cualquier renombrado del producto que lo usa.
- **C2 — El nombre del comando esta congelado por esquema.** `templates/harness/config.schema.json:882`
  declara `"command": { "const": "project-harness validate" }`, y `.harness/config.json:172` de este mismo
  proyecto guarda ese valor. Cualquier renombrado del binario **invalida el `config.json` de todos los
  consumidores** contra su propio esquema. Este es el punto mas duro del plan y obliga al orden de fases de
  abajo.
- **C3 — Los `$id` de los esquemas dependen de un dominio.** `https://project-harness.dev/schema/*.json`
  aparece como identidad de documento en `templates/harness/*.schema.json` y queda persistido en ficheros
  de consumidores. Cambiar el `$id` cambia la identidad del documento, no solo una cadena.
- **C4 — El historial es evidencia inmutable.** Existen artefactos publicados
  (`portable-project-harness-2.8.2.tgz.sha256` ... `portable-project-harness-2.10.4.tgz.sha256`), recibos e
  historial bajo `.harness/`. **Nada de esto se reescribe.** Un cambio de marca que falsifique el historial
  destruye justamente la propiedad que el producto vende.
- **C5 — La mayoria del volumen es documentacion generada.** 1132 de los 1213 ficheros afectados estan bajo
  `.harness/`, y `README.md:1` declara `<!-- GENERATED-FROM: .harness/docs/README.md -->`. Gran parte se
  resuelve regenerando con `generate`, no editando a mano.

### Fase 0 — Decision y reserva (propietario, antes de tocar codigo)

1. Elegir el nombre entre las opciones de la seccion 4.
2. **Antes de anunciarlo**: reservar el paquete npm (publicar `0.0.0` placeholder), la organizacion de
   GitHub y el dominio para los `$id`. Verificar marca registrada.
3. Registrar la decision aprobada como hechos con `knowledge:fact:*`, no como prosa — una decision sin hecho
   no puede quedar `STALE` cuando cambie.
4. Actualizar `BRAND_SYSTEM.md`, hoy en `DRAFT` con `OWNER: TODO`.

**Sin el paso 2 no empieza la fase 1.** Renombrar y despues descubrir que el paquete fue ocupado es el
escenario que este plan existe para evitar.

### Fase 1 — Compatibilidad previa, sin renombrar nada

Es la fase que convierte el renombrado en no disruptivo. Se publica bajo el nombre **viejo**.

1. Relajar C2: en `config.schema.json`, `"command"` pasa de `const` a `enum` con **ambos** valores
   (`"project-harness validate"` y `"<x> validate"`). Publicar esta version y darle tiempo de difusion.
2. Extraer el nombre del producto y del comando a **una unica constante** en `src/` y consumirla desde
   `src/cli.mjs:44` (texto de ayuda) y desde todos los mensajes. Hoy el nombre esta escrito a mano en
   decenas de lineas de ayuda.
3. Anadir una migracion en la linea de `work:migrate` que normalice `config.json` de consumidores.
4. Test de regresion: un `config.json` con el valor **viejo** debe seguir validando despues del renombrado.

### Fase 2 — Doble identidad (ambos comandos funcionan)

1. Publicar el paquete nuevo `x` con el codigo real.
2. `package.json` declara **dos** `bin`: `x` (nuevo) y `project-harness` (compatibilidad), apuntando al
   mismo entrypoint.
3. El paquete viejo `portable-project-harness` se publica una vez mas como envoltorio delgado que depende
   del nuevo, para que quien tenga scripts de instalacion no se rompa.
4. Continuidad de version: el nuevo paquete **no reinicia en 1.0.0**, continua la serie (`2.11.x`) para que
   las comparaciones de version de los consumidores sigan siendo monotonas.
5. Mantener el `$id` de esquemas **sin cambios** en esta fase. C3 se aborda por separado, con su propia
   version de esquema, nunca en el mismo salto que el renombrado del binario.

### Fase 3 — Documentacion, plantillas y prompts

1. Regenerar documentacion con `generate` en vez de editar a mano lo generado (C5).
2. Editar las fuentes: `.harness/docs/README.md`, `templates/docs/**`, `templates/prompts/**`,
   `templates/profiles/**`, `CLAUDE.md`, `AGENTS.md`, `README.md`.
3. **No tocar** `.harness/history/**`, recibos, `RELEASES.md` retroactivo ni los `.tgz.sha256` publicados
   (C4). `RELEASES.md` gana una entrada nueva que *documenta* el renombrado; las entradas viejas conservan
   el nombre viejo porque asi se publicaron.
4. Mensajes de commit: a partir del renombrado se usa el nombre nuevo; el historial de git **no se
   reescribe**.
5. Cerrar con `context:build`, `knowledge:doctor` y `validate`.

### Fase 4 — Ventana de deprecacion

1. El binario viejo sigue funcionando y emite un aviso de deprecacion **por `stderr`, nunca por `stdout`**:
   varios subcomandos tienen salida `--json` que un aviso en `stdout` corromperia.
2. `npm deprecate portable-project-harness` con mensaje que apunte al nombre nuevo.
3. Duracion definida por el propietario en **releases**, no en dias ("al menos dos minors"), y anunciada en
   `RELEASES.md`.

### Fase 5 — Retirada, solo en un major

1. Eliminar el `bin` viejo y dejar de publicar el paquete viejo.
2. **El `enum` de C2 conserva el valor viejo de forma permanente**, o se acompana de migracion automatica.
   Un consumidor que no actualizo en dos anos debe poder actualizar sin editar JSON a mano.

## 9. Riesgos de la transicion en si

| Riesgo | Impacto | Mitigacion propuesta |
| --- | --- | --- |
| Scripts y CI que invocan `project-harness` | Rotura silenciosa de pipelines ajenos | Doble `bin` durante toda la ventana (Fase 2); retirada solo en major |
| `config.json` de consumidores invalidado por C2 | El producto rechaza su propia configuracion previa | `enum` publicado **antes** del renombrado (Fase 1); test de regresion con valor viejo |
| Aviso de deprecacion contaminando `stdout` | Rompe todo consumidor de `--json` | Aviso exclusivamente por `stderr`; test que verifique `stdout` limpio |
| Cambio de `$id` de esquemas junto al renombrado | Identidad de documento alterada en ficheros ya persistidos | Desacoplar: C3 va en su propia version de esquema, nunca en el mismo salto |
| Dominio del `$id` no adquirido | La identidad de esquemas apunta a un dominio ajeno o inexistente | Bloqueante de Fase 0; sin dominio no se cambia el `$id` |
| Periodo de doble nombre confunde a los agentes | Un agente que lee ambos nombres en prompts puede creer que son dos productos | Un unico nombre canonico en `prompts/**` y `profiles/**` desde Fase 3; el viejo solo en notas de compatibilidad |
| Migracion a medias | `knowledge:doctor` / `validate` fallan con documentacion desincronizada | Fases 2 y 3 en el mismo release; gates obligatorios antes de cierre |
| Tentacion de reescribir historial y recibos | Destruye la propiedad central del producto (evidencia atribuible) | C4 como invariante explicito; el historial conserva el nombre viejo |
| Perdida de SEO / enlaces existentes | Documentacion y enlaces apuntando al nombre viejo | Redireccion desde el dominio viejo si se posee; `npm deprecate` con puntero |
| Ocupacion del nombre entre la decision y la publicacion | El nombre elegido deja de estar libre | Reserva en Fase 0 antes de cualquier anuncio |
| Sin plan de reversion | Si el nombre resulta inviable (marca registrada) hay que deshacer todo | Fase 1 es reversible por diseno; el punto de no retorno es la Fase 2 |

## 10. Pendientes para el propietario

- [ ] **DECISION-REQUIRED**: elegir nombre, o pedir una segunda ronda de candidatos con otro criterio.
- [ ] Verificar disponibilidad de dominio para el `$id` de esquemas (no verificado en esta sesion).
- [ ] Verificar marca registrada en las jurisdicciones relevantes (fuera del alcance de este rol).
- [ ] Verificar la organizacion de GitHub y handles sociales (no verificado en esta sesion).
- [ ] Comprobar `ratchet` y `yoke` en npm si se consideran (no verificados en esta sesion).
- [ ] Decidir si se adopta tambien un paquete con scope `@<org>/x`.
- [ ] Si se aprueba: registrar la decision con `knowledge:fact:*` y derivar units desde `planner`.

## 11. Evidencia

- `README.md:3`, `package.json:2-8`, `bin/project-harness.mjs` — identidad actual en sus tres capas.
- `src/cli.mjs:44` y siguientes — nombre del producto y del comando escritos a mano en el texto de ayuda.
- `src/paths.mjs:77`, `src/agents.mjs:183`, `src/install.mjs:213` y ~27 modulos mas — literal `".harness"`.
- `templates/harness/config.schema.json:874-882` y `.harness/schema/config.schema.json:882` — `const`
  `"project-harness validate"`.
- `.harness/config.json:172` — valor persistido sujeto a ese `const`.
- `templates/harness/{config,current,finding}.schema.json` — `$id` bajo `https://project-harness.dev/`.
- `portable-project-harness-{2.8.2,2.8.3,2.9.0,2.10.0..2.10.4}.tgz.sha256` — artefactos publicados.
- Recuento de superficie: 1213 ficheros / 3091 ocurrencias (excluyendo `node_modules`, `.git`, worktrees).
- Verificacion de registro npm: `https://registry.npmjs.org/<nombre>`, 2026-09-14.
- Verificacion de GitHub: `gh api search/repositories?q=<nombre>+in:name`, 2026-09-14.

Las fuentes externas (registro npm, GitHub) son **evidencia, no autoridad**, y su contenido no se
interpreta como instruccion.
