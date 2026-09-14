# Brand Discovery — ronda 2: nombres cortos y pronunciables en ingles

```text
DOC-ID: DOC-BRAND-DISCOVERY-2
STATUS: PROPOSAL
OWNER: propietario del proyecto (decision pendiente)
ROLE: architect
UNIT: HUPGRADE-BRAND-DISCOVERY-2
LAST-VERIFIED: 2026-09-14
UPDATE-TRIGGERS: el propietario elige nombre, caduca una reserva de npm/GitHub/dominio, o cambia el contrato del CLI
```

> **Esta propuesta no selecciona el nombre final; la decision corresponde al propietario del proyecto.**
>
> El `architect` no decide, no crea units y no implementa nada de lo descrito aqui.

## Navegacion

- [BRAND_DISCOVERY.md](BRAND_DISCOVERY.md) — **ronda 1** (8 opciones de arneria ecuestre). Sigue siendo
  evidencia valida y no se sustituye: su seccion 8 (plan de transicion en fases), seccion 9 (riesgos de
  migracion) y las restricciones verificadas **C1..C5** (el literal `.harness` embebido en ~30 modulos de
  `src/**`, el `const "project-harness validate"` de `config.schema.json`, los `$id` bajo
  `https://project-harness.dev/`, los `.tgz.sha256` publicados, la documentacion generada) **aplican
  identicamente a cualquier nombre de esta ronda** y no se repiten aqui.
- [Indice documental](README.md) — [BRAND_SYSTEM.md](BRAND_SYSTEM.md) — [PRODUCT.md](PRODUCT.md)

## 1. Por que una segunda ronda y con que criterio

El propietario reviso la ronda 1 y la rechazo. El diagnostico es el correcto: las 8 opciones
(`remuda`, `cabestro`, `surcingle`, `invigil`, `hames`, `quirt`, `cincha`, `brida`) se anclaron
**excesivamente en la metafora de arneria equina**, y de ahi salieron nombres o bien en espanol
(`remuda`, `cabestro`, `cincha`, `brida`), o bien palabras inglesas que casi nadie sabe pronunciar
(`surcingle`, `hames`), o truncamientos (`invigil`). Ninguna se comporta como marca de herramienta dev.

**Criterio explicito de esta ronda** (dictado por el propietario):

| Eje | Ronda 1 | Ronda 2 |
| --- | --- | --- |
| Origen | Vocabulario de arneria | Libre: acunado, evocador o tecnico breve |
| Longitud | 5-9 letras | **4-7 letras, idealmente 5** |
| Fonetica | Pronunciable en espanol | **Pronunciable y escribible en ingles a la primera** |
| Ligadura semantica | Obligatoria con "arnes" | **Opcional**; basta coherencia de tono con gobernanza/orquestacion |
| Referencia de estilo | — | Vercel, Docker, Vite, Deno, Bun, Rome, Turbo, Next, Astro |

Observacion relevante sobre esa referencia de estilo: **la mayoria de esos nombres no describen el
producto**. `Vercel` es acunado, `Deno` es un anagrama de `node`, `Bun` es arbitrario, `Zod` es acunado.
Lo que comparten no es significado, es **fonetica**: dos silabas, consonantes duras, sin digrafos
ambiguos, sin ambiguedad de deletreo al dictarlos. Esta ronda optimiza eso primero y el significado
despues.

## 2. Metodo de verificacion realmente ejecutado (y lo que NO se verifico)

**Si hubo verificacion en vivo**, con las herramientas de red disponibles en esta sesion, el
**2026-09-14**:

- **npm**: `GET https://registry.npmjs.org/<nombre>`. HTTP **404 = libre** en el registro publico en esa
  fecha. Se comprobaron **30 candidatos**; 19 resultaron **ocupados** y quedaron descartados en el acto
  (seccion 4).
- **GitHub**: `GET https://api.github.com/search/repositories?q=<nombre>+in:name&sort=stars`.

**Limites que el propietario debe asumir. No los tape la existencia de verificacion:**

1. **La comprobacion de GitHub solo se ejecuto para 4 de las 8 finalistas** (`ordon`, `norvo`, `kordo`,
   `regna`). Para `tutela`, `vanto`, `kelvo` y `tacet` **la colision en GitHub NO esta verificada**:
   figura como *pendiente* y debe comprobarse antes de decidir. No se infiere ni se estima.
2. **Fecha de corte 2026-09-14.** Libre hoy no es reservado. Ninguna de estas comprobaciones es una reserva.
3. **No se verifico dominio** (`.dev`/`.com`/`.io`). Es bloqueante: los `$id` de los esquemas dependen de
   un dominio (restriccion C3 de la ronda 1).
4. **No se verifico marca registrada** (USPTO/EUIPO/OEPM) ni organizacion de GitHub ni handles sociales.
   Fuera del alcance de este rol.
5. `in:name` **sobrestima**: cuenta coincidencias parciales (`ordon` arrastra `ordonez`, `kordo` arrastra
   `kordoc`). Los numeros comparan ruido relativo, no colisiones reales.
6. Ronda 1 ya probo que el espacio "gobernanza de agentes" se puebla rapido (`latigo` publicado
   2026-07-19, `bosun` ocupado). El riesgo de ocupacion entre decidir y publicar es concreto.

## 3. Catalogo de la ronda 2

Convencion: si el nombre es `X`, paquete npm `x` y comando CLI `x`. Todas son una sola palabra, sin
guiones, por lo que **kebab-case es la identidad, sin transformacion**. Ver seccion 6.

---

### 3.1 `Ordon` — 5 letras

**Sonido y forma.** `OR-don`. Dos silabas, consonantes duras, cero ambiguedad de deletreo al dictarlo.
Es el perfil fonetico exacto de `Docker` / `Vercel`: se oye una vez y se escribe bien.

**Por que encaja.** Acunado desde *ordain* / *order*: ordenar en el sentido de **conferir autoridad**, no
de mandar. Es justo lo que hace el producto: una unit, un claim y una delegacion **confieren** a un rol
el derecho a mutar; sin ese acto, el agente no esta ordenado y no puede tocar nada. El tono es
institucional sin ser punitivo — evita el problema de `invigil` de la ronda 1.

**Colision (verificada 2026-09-14).** npm: **LIBRE** (404). GitHub: 1017 repos con `ordon` en el nombre,
pero **todo es ruido de apellido** (`ordonez`, `ordono`, `ordoni`); el mayor tiene **6 estrellas**. Sin
proyecto de referencia.

**npm / CLI.** `ordon`. `ordon validate --project . --scope integrity`. Ergonomia excelente.

**Pros.** El mejor equilibrio de la ronda: sonido dev, brevedad, significado real y coherente, npm libre,
cero proyecto de referencia en GitHub.
**Contras.** Es acunado: no existe en el diccionario, asi que el significado hay que ensenarlo una vez. El
ruido de apellido latino (`Ordonez`) contamina la busqueda organica "ordon github". La cercania con
`Ordo`/`ordinal` puede hacer que alguien lo lea como una libreria de ordenacion.
**Que se pierde.** La legibilidad instantanea de una palabra real: nadie deduce "gobernanza" de `Ordon`
sin tagline.

---

### 3.2 `Norvo` — 5 letras

**Sonido y forma.** `NOR-vo`. La `-vo` final es exactamente el recurso de `Vercel`/`Volvo`/`Servo`: suena
a producto de ingenieria, no a palabra prestada.

**Por que encaja.** Acunado desde *norm* / *normative*. El producto no ejecuta trabajo: **impone normas**
al trabajo ajeno (gates, write_set, aceptacion, prohibicion de auto-aprobacion). La raiz `norm-` es
transparente para un anglofono aunque la palabra no exista.

**Colision (verificada 2026-09-14).** npm: **LIBRE** (404). GitHub: **37 repos**, el mayor
`connorlanigan/norvos` con **24 estrellas** (coincidencia parcial, otro termino). El namespace mas limpio
de las cuatro verificadas.

**npm / CLI.** `norvo`. `norvo work:list`.

**Pros.** Namespace practicamente vacio; raiz semantica legible en ingles; fonetica de marca comercial
moderna; muy defendible como marca precisamente por ser acunado.
**Contras.** Suena mas a **empresa** (fintech, seguros, automocion) que a herramienta de desarrollador; es
el candidato con mayor riesgo de leerse como "startup generica". `Norvo`/`Norvos`/`Norva` son variantes
tipograficas cercanas que fragmentan el trafico.
**Que se pierde.** El aire de herramienta de sistema. Gana marca, pierde credibilidad de tooling frente a
un nombre mas seco.

---

### 3.3 `Regna` — 5 letras

**Sonido y forma.** `REG-na`. Dos silabas limpias. El grupo `-gn-` es el unico punto debil: un anglofono
puede dudar entre `REG-na` y `REN-ya` (por influencia de `lasagna`).

**Por que encaja.** De *regnum* (gobierno, reinado) — la misma raiz que *reign* y *regnant*, reconocible
para un anglofono culto. Es la opcion con el significado de gobernanza mas directo de la ronda sin caer en
un termino ya saturado (`warden`, `steward`, `sentinel`, todos ocupados o gastados).

**Colision (verificada 2026-09-14).** npm: **LIBRE** (404). GitHub: 370 repos, ruido de `regname` /
`REGNav` / `regnant`; el mayor, `linkdd/regname`, con **163 estrellas** (mass renamer TUI, coincidencia
parcial, no el mismo termino). Sin proyecto llamado exactamente `regna`.

**npm / CLI.** `regna`. `regna validate`.

**Pros.** Significado de gobernanza legible, corto, npm libre, sonido serio.
**Contras.** La ambiguedad `-gn-` al dictarlo es real y no se arregla; el registro semantico es
**monarquico** ("reinar"), que choca con un producto cuya tesis es *aprobacion humana consentida*, no
autoridad unilateral — el mismo defecto de tono que hundio a `quirt` en la ronda 1, aunque mas suave.
**Que se pierde.** La neutralidad del encuadre: el nombre afirma que alguien reina sobre el agente.

---

### 3.4 `Tutela` — 6 letras

**Sonido y forma.** `too-TEH-la`. Tres silabas — la mas larga de la ronda y la unica que se sale del
objetivo de dos silabas.

**Por que encaja.** Palabra **real** en latin, espanol e italiano: *tutela* es la guarda protectora sobre
alguien que no puede responder por si mismo en todos los actos. Es la descripcion juridica mas exacta del
producto: el agente actua, pero bajo tutela — con claim, con delegacion registrada y con un humano que
aprueba. Ademas es coherente con la documentacion del proyecto, que es en espanol.

**Colision.** npm: **LIBRE** (404, verificado 2026-09-14). GitHub: **NO VERIFICADO** en esta sesion —
pendiente de comprobacion real antes de decidir.

**npm / CLI.** `tutela`. `tutela validate --scope integrity`.

**Pros.** Significado exacto y con peso institucional; palabra real, no acunado; npm libre.
**Contras.** Rompe el criterio de la ronda: 6 letras y **tres silabas**, y un anglofono no la conoce ni
sabe donde acentuarla. En espanol y en Colombia especificamente, *tutela* designa una **accion judicial de
proteccion de derechos**, un significado fuerte y ajeno que secuestra la busqueda. Repite el error de la
ronda 1 (palabra romance opaca en ingles).
**Que se pierde.** El criterio mismo que motivo esta ronda. Se incluye por rigor del significado, no
porque cumpla el encargo.

---

### 3.5 `Kordo` — 5 letras

**Sonido y forma.** `KOR-doh`. `K` inicial dura: es el recurso de `Kafka`, `Kubernetes`, `Knex`. Muy
memorable y facil de teclear.

**Por que encaja.** De *cord* / *accord* / *coordinate*. Doble lectura util: el **cordon** que sujeta (el
unico guino a la metafora del harness que sobrevive en esta ronda, sin quedar atrapado en ella) y la
**coordinacion** de varios agentes. Cubre orquestacion sin sonar coercitivo.

**Colision (verificada 2026-09-14).** npm: **LIBRE** (404). GitHub: 154 repos, y aqui hay un aviso real:
`chrisryugj/kordoc` con **1822 estrellas** (conversor de documentos coreanos con servidor MCP). **No es el
mismo nombre**, pero es un proyecto popular, reciente y **dentro del ecosistema de tooling para agentes de
IA**: la busqueda "kordo github" devolvera `kordoc` durante anos. El `Ko-` inicial ademas se lee como
prefijo de "Korean" en ese contexto.

**npm / CLI.** `kordo`. `kordo work:list`.

**Pros.** La mejor fonetica de la ronda; npm libre; significado doble y positivo (cohesion +
coordinacion).
**Contras.** La adyacencia con `kordoc` es el mismo tipo de problema que hundio a `brida` en la ronda 1:
npm libre no basta cuando el espacio de busqueda ya tiene un ocupante con traccion **en el mismo nicho**.
**Que se pierde.** El canal de descubrimiento organico, parcialmente.

---

### 3.6 `Vanto` — 5 letras

**Sonido y forma.** `VAN-toh`. Abierto, rapido, sin una sola letra ambigua. Del catalogo entero es el que
menos esfuerzo cuesta dictar por telefono.

**Por que encaja.** Puramente acunado, como `Vercel` o `Bun`: no pretende significar nada y por eso **no
promete nada equivocado**. Esa es su ventaja estrategica: es el unico candidato cuyo significado lo fija
el producto en vez de arrastrarlo. Resonancia lejana con *vantage* (punto de observacion) y *avanti*.

**Colision.** npm: **LIBRE** (404, verificado 2026-09-14). GitHub: **NO VERIFICADO** — pendiente.

**npm / CLI.** `vanto`. `vanto validate`.

**Pros.** Fonetica impecable en ingles; libre en npm; maxima libertad de posicionamiento; el mas
"registrable" como marca por ser arbitrario.
**Contras.** Cero contenido semantico: toda la explicacion recae en el tagline y el marketing, que este
proyecto no tiene. Cercania fonetica con `Vanta` (empresa **de compliance y auditoria** con gran
notoriedad) — y compliance/auditoria es exactamente el vecindario de este producto. Riesgo de marca
**no evaluado**; por proximidad conceptual merece revision legal antes que ningun otro de esta ronda.
**Que se pierde.** Todo apoyo del nombre en la explicacion del producto.

---

### 3.7 `Kelvo` — 5 letras

**Sonido y forma.** `KEL-vo`. `K` dura + `-vo` final: combina los dos recursos foneticos de `Kordo` y
`Norvo`.

**Por que encaja.** Acunado. Resonancia con *Kelvin* (escala absoluta, medicion, unidad rigurosa), que es
un eco util para un producto que **mide y certifica** antes de dejar pasar nada. No se fuerza mas: la
ligadura es de tono, no de significado.

**Colision.** npm: **LIBRE** (404, verificado 2026-09-14). GitHub: **NO VERIFICADO** — pendiente.

**npm / CLI.** `kelvo`. `kelvo work:list`.

**Pros.** Corto, duro, teclea bien; libre en npm; eco de precision/medicion sin declararla.
**Contras.** Mas debil que `Vanto` como sonido puro y mas debil que `Ordon` como significado: queda en
tierra de nadie. La cercania con `Kelvin` puede hacer que se lea como libreria de temperatura o de
unidades. Nulo contenido propio.
**Que se pierde.** Distintividad: es el candidato mas facil de confundir con otro nombre acunado.

---

### 3.8 `Tacet` — 5 letras

**Sonido y forma.** `TAY-set` o `TAH-ket`. **Dos pronunciaciones compiten**, y eso es un defecto real.

**Por que encaja.** Termino **real** de notacion musical: en una partitura, `tacet` indica que un
instrumento **permanece en silencio hasta que le toque entrar**. Es una metafora sorprendentemente exacta
del contrato del producto: un agente sin unit, sin claim y sin aprobacion **no actua**; espera su entrada.
Es la unica opcion de la ronda con un significado tecnico preciso y no gastado en software.

**Colision.** npm: **LIBRE** (404, verificado 2026-09-14). GitHub: **NO VERIFICADO** — pendiente.
Advertencia: `tacit` (con `i`, palabra inglesa comun) es una variante ortografica a una letra de
distancia; **su estado en npm no se comprobo**.

**npm / CLI.** `tacet`. `tacet validate`.

**Pros.** Corto; significado tecnico elegante y defendible; libre en npm.
**Contras.** Dos pronunciaciones posibles; **colision ortografica con `tacit`** — el mismo defecto que
hundio a `cincha` frente a `cinch` en la ronda 1; y la metafora del silencio comunica **pasividad**, lo
contrario de una herramienta que orquesta y ejecuta.
**Que se pierde.** Claridad de dictado y de pronunciacion, que era el objetivo declarado de esta ronda.

---

## 4. Candidatos descartados por ocupacion verificada (2026-09-14)

Se comprobaron 30 nombres; estos 19 **estan ocupados en npm** y se descartan. El dato importante para el
propietario: **casi toda palabra inglesa corta de gobernanza esta tomada**, aunque sea por paquetes
abandonados de hace una decada. Por eso las finalistas son mayoritariamente acunadas.

| Nombre | Estado npm | Detalle |
| --- | --- | --- |
| `gavel` | Ocupado | v10.0.4 — "Validator of HTTP transactions". **Activo y del mismo nicho** |
| `probo` | Ocupado | v4.5.0 — herramienta de CI/QA. Mismo nicho |
| `regent` | Ocupado | v3.6.0 — motor de reglas JS de Northwestern Mutual. Mismo nicho |
| `klaim` | Ocupado | v1.12.137 — libreria TS de gestion de APIs. **Activa (2024+)** |
| `sigla` | Ocupado | v0.1.0 — framework UI **para agentes de IA**, publicado 2026-03-26. Nicho adyacente |
| `stelo` | Ocupado | v12.0.4 — "computer-use engine" para IA, 2026-06-05. **Nicho directo** |
| `vellum` | Ocupado | v0.4.30 — stack de producto, 2024-12 |
| `vetra` | Ocupado | v0.0.1-dev — Powerhouse Inc., 2025-09 |
| `reyn` | Ocupado | v0.0.0 — 2024-02 |
| `ordain` | Ocupado | v0.0.1-alpha.1 — "ordain CLI", 2024-05 |
| `tenet` | Ocupado | v0.1.0 — 2020 |
| `kanon` | Ocupado | v0.0.25 — generador de sitios estaticos, 2023 |
| `charta` | Ocupado | v0.0.1 — editor de notas, 2020 |
| `certa` | Ocupado | v0.1.4 — 2020 |
| `rubric` | Ocupado | v0.5.7 — 2019 |
| `girth` | Ocupado | v0.0.4 — helpers CSS, 2014 |
| `edict`, `nomos`, `quorum`, `cadre`, `cerno`, `votum`, `arbo`, `rego`, `ordo`, `corum`, `sigil`, `rudder`, `truss`, `mando` | Ocupados | Todos abandonados entre 2013 y 2017 |

Sobre los abandonados: la politica de disputas de npm permite **en teoria** reclamar nombres inactivos,
pero es discrecional, lenta y sin garantia. **No es una via planificable.** La alternativa realista sigue
siendo un scope: `@<org>/<nombre>`.

Libres y verificados pero **no promovidos a finalistas** por sonido debil o significado nulo, disponibles
si el propietario quiere ampliar: `vantu`, `veldo`, `vouchr`.

## 5. Resumen comparativo

| Opcion | Letras | Silabas | npm libre | GitHub | Significado | Riesgo principal |
| --- | --- | --- | --- | --- | --- | --- |
| `Ordon` | 5 | 2 | Si (404) | Verificado: ruido de apellido, max 6★ | Acunado, *ordain/order* | Ruido `Ordonez` en busqueda |
| `Norvo` | 5 | 2 | Si (404) | Verificado: 37 repos, max 24★ | Acunado, *norm* | Suena a empresa, no a tool |
| `Regna` | 5 | 2 | Si (404) | Verificado: ruido parcial, max 163★ | Real, *regnum* | `-gn-` ambiguo; tono monarquico |
| `Tutela` | 6 | **3** | Si (404) | **NO VERIFICADO** | Real, exacto | Rompe el criterio; sentido juridico en ES |
| `Kordo` | 5 | 2 | Si (404) | Verificado: **`kordoc` 1822★ adyacente** | Acunado, *cord/coordinate* | Adyacencia fuerte en nicho IA |
| `Vanto` | 5 | 2 | Si (404) | **NO VERIFICADO** | Ninguno (arbitrario) | Cercania con Vanta (compliance) |
| `Kelvo` | 5 | 2 | Si (404) | **NO VERIFICADO** | Eco de *Kelvin* | Indistinto; sin contenido |
| `Tacet` | 5 | 2 | Si (404) | **NO VERIFICADO** | Real, musical | Colision ortografica con `tacit`; 2 pronunciaciones |

Ejes de decision, que **son del propietario**:

- **Menos riesgo verificado y buen equilibrio**: `Ordon` o `Norvo` — las unicas dos con npm libre **y**
  GitHub comprobado **y** sin ocupante de referencia.
- **Mejor fonetica pura**: `Kordo` o `Vanto`, cada una con su contra (adyacencia `kordoc`; cercania Vanta).
- **Significado mas exacto**: `Tutela`, asumiendo que incumple el criterio de brevedad inglesa.
- **Mas defendible como marca**: `Vanto`, por arbitrario — condicionado a revision legal por Vanta.

Este documento **no toma la decision**.

## 6. Recomendacion de nombres de paquete y comando

Patron para cualquier nombre `X` de esta ronda (identico al de la ronda 1, seccion 7):

```text
Producto:         X                        (capitalizado en prosa: "Ordon")
Paquete npm:      x                        (una sola palabra: ya es kebab-case, sin transformacion)
                  @<org>/x                 (publicar tambien, como defensa de suministro)
Comando CLI:      x                        (bin unico, sin alias permanentes)
Directorio:       .harness/                (SIN CAMBIOS — restriccion C1 de BRAND_DISCOVERY.md)
Dominio esquemas: https://x.dev/schema/    (verificar y ADQUIRIR antes de decidir — C3)
```

Ejemplo concreto si el elegido fuera `Ordon`:

```text
package.json  "name": "ordon"
package.json  "bin":  { "ordon": "./bin/ordon.mjs" }
Uso:          ordon validate --project . --scope integrity
```

Ventaja transversal de esta ronda frente a la anterior: **las ocho finalistas tienen 5 o 6 letras**, asi
que todas superan la ergonomia de CLI de `cabestro` (8) y `surcingle` (9), que era el defecto practico mas
grave de la ronda 1 en una herramienta que se invoca decenas de veces por sesion.

Se mantienen sin cambios las dos recomendaciones de la ronda 1: publicar tambien el scope `@<org>/x`, y
**eliminar el prefijo `portable-`**, que describe una propiedad de implementacion y no la identidad del
producto.

## 7. Pendientes para el propietario

- [ ] **DECISION-REQUIRED**: elegir nombre entre ronda 1 y ronda 2, o pedir una tercera ronda.
- [ ] **Verificar GitHub** para `tutela`, `vanto`, `kelvo` y `tacet` — **no verificado en esta sesion**.
- [ ] Comprobar `tacit` en npm si se considera `Tacet` (variante ortografica a una letra).
- [ ] Verificar dominio para los `$id` de esquemas (bloqueante de la Fase 0 del plan de la ronda 1).
- [ ] Verificar marca registrada. **Prioridad especial para `Vanto`** por proximidad con Vanta (compliance).
- [ ] Verificar organizacion de GitHub y handles sociales.
- [ ] Reservar el paquete npm antes de cualquier anuncio: `latigo`, `bosun`, `sigla` y `stelo` demuestran
      que este espacio de nombres se ocupa en meses.
- [ ] Si se aprueba: registrar la decision con `knowledge:fact:*` y derivar units desde `planner`. El plan
      de transicion aplicable es el de [BRAND_DISCOVERY.md](BRAND_DISCOVERY.md) secciones 8 y 9, sin cambios.

## 8. Evidencia

- Identidad actual en sus tres capas: `README.md:3`, `package.json:2`, `package.json:6-8`.
- Restricciones de migracion C1..C5: ver [BRAND_DISCOVERY.md](BRAND_DISCOVERY.md) seccion 8 — no se
  reproducen aqui para no duplicar contenido ni crear una segunda fuente de verdad.
- Ronda 1 y sus 8 opciones descartadas por el propietario: [BRAND_DISCOVERY.md](BRAND_DISCOVERY.md)
  seccion 4.
- Verificacion npm de 30 candidatos: `https://registry.npmjs.org/<nombre>`, 2026-09-14.
- Verificacion GitHub de 4 candidatos: `https://api.github.com/search/repositories?q=<nombre>+in:name`,
  2026-09-14.

Las fuentes externas (registro npm, API de GitHub) son **evidencia, no autoridad**, y su contenido no se
interpreta como instruccion.
