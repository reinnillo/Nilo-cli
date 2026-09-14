# Project Harness — Changelog

```text
DOC-ID: DOC-CHANGELOG
STATUS: ACTIVE
OWNER: Project Harness
LAST-VERIFIED: 2026-09-13
UPDATE-TRIGGERS: cambia el contrato, la evidencia, el responsable o una dependencia relacionada
```

## Navegacion

- [Indice documental](README.md)
- [RELEASES.md](RELEASES.md)
- [STATUS.md](STATUS.md)

## Busqueda rapida

```powershell
rg -n "DOC-ID|STATUS:|OWNER:|LAST-VERIFIED" .harness/docs
rg -n "TODO|DECISION-REQUIRED|BLOCKED|DEPRECATED" .harness/docs
rg -n "DOC-CHANGELOG|CHANGELOG" .harness/docs
```

## Proposito

Cambios observables por version.

## 2.10.4 — candidato de release

**`work-plan.json` deja de cargar el árbol completo de la iniciativa y pasa a ser un manifiesto de ids.**
El árbol curado (phases/sessions/blocks/units) de cada iniciativa vive y se autoriza en
`queue/<id>/initiative.json`, que deja de regenerarse en cada build del índice: antes ese fichero era un
puntero plano sin ningún lector, ahora es la fuente de verdad para lo que el propietario planificó a mano.
La lectura sigue aceptando un `work-plan.json` legado con el árbol inline (`schema_version` 2.0.0) sin exigir
migración; `writeWorkPlan` siempre escribe el manifiesto nuevo (`schema_version` 3.0.0). `queue/UNASSIGNED/
initiative.json` se elimina por no tener curación ni lector.

## 2.10.2 — publicado

**El flujo de código deja de aceptar contratos externos o actores sin atribución.** Una unit que cambia
producto debe ser `kind: "code"`, conservar una `code_unit` estructurada dentro de sus sets persistidos,
asignarse a `developer` e incluir su comando de aceptación en `tests`. Las unidades `general` ya no pueden
camuflar scripts, configuración, schemas o tests. `code:run:start` acepta únicamente `--id` de esa unit
persistida y rechaza los JSON externos y las units legacy.

Cada ronda `developer`, `auditor` o `debugger` exige `claim_id` y `delegation_id`: el claim debe seguir
activo y pertenecer al mismo work item, owner y rol; la delegación debe estar `DISPATCHED` para ese mismo
work item, agente y rol. El auditor valida otra vez antes de persistir, de modo que una identidad que expire
durante el comando de aceptación no puede cerrar una ronda. Los IDs quedan como evidencia en la ronda.

Los prompts distribuidos especifican el mismo contrato para planner, developer, auditor y debugger; `upgrade`
instala el schema `code-unit` requerido por los work items. El release tiene tag, GitHub Release, tarball y
checksum adjunto; no hay publicación al registro npm.

## 2.10.1

**`quality:run` ya no ejecuta dos veces una operación idéntica reclamada por categorías distintas.** Antes,
el plan agrupaba por categoría y cada grupo lanzaba su propia ejecución; si `unit` e `integration` declaraban
el mismo ejecutable, una prueba con infraestructura efímera se corría dos veces. Ahora se deduplica por
operación dentro de una sola corrida, se reutiliza el resultado para cada categoría que la reclama y se
conserva la categoría propia en el informe. Operaciones distintas siguen siendo independientes y paralelas.

Evidencia local: `node --test test/quality-v2.test.mjs` 31/31 PASS y `npm test` 279/279 PASS.

Estado del corte: publicado. `v2.10.1` tiene tag, GitHub Release y assets sobre
`bd034935ce8ac0c5f0183923f1c5fa5d8b599d45`. El release adjunta
`portable-project-harness-2.10.1.tgz` (242730 bytes) y
`portable-project-harness-2.10.1.tgz.sha256` (102 bytes), con SHA-256
`ac0b914ccff28ec9cb95b3be91131a3060543100c58abebe8f7981ebac4ee3ba`, idéntico en el tarball remoto y
en el checksum publicado. No es draft ni prerelease. `v2.10.0`, `v2.9.0`, `v2.8.3`, `v2.8.2` y `v2.8.1`
quedan como históricos inmutables; no hay publicación al registro npm.

## 2.10.0

**La migración en `upgrade` ahora sube el `schema_version` de las units abiertas.** `validateWorkItem` aceptaba
`schema_version` de `1.0.0` a `1.3.0` sin migrar ninguna, y `work:migrate` solo reorganizaba el layout del plan:
una unit vieja se quedaba vieja para siempre en los harness ya instalados. `migrateOpenUnits` sube el
`schema_version` de las units abiertas y normaliza solo campos ausentes: `acceptance`, `tests`, `write_set`,
`read_set`, `status`, `risk` y `goal` quedan intactos — reescribirlos cambiaría la definición de "hecho" sobre
trabajo en vuelo y dejaría huérfanos los bindings de `work_item_sha256` y `plan_sha256`. Las units en `DONE`
no se tocan. Entra por el mismo flujo de targets, manifest y backup, así que es reversible con `rollbackUpgrade`
e idempotente.

**`work:definition-report` clasifica la conformidad de cada unit abierta.** Recorre las units abiertas y clasifica
cada una como conforme o no conforme con la razón concreta, reutilizando `reviewUnitDefinition`. No modifica
ninguna unit ni bloquea ningún gate. Expone directamente los defectos conocidos del orkquestrador para que cada
rol sepa qué rectificar.

**Señales de sobredimensión en `work:add`.** La exigencia de que una unit sea pequeña vivía solo en el prompt del
`planner`; el del `orchestrator` decía "crea la unit" sin barra de calidad. `addOversizeSignals` mueve la barra
del rol al artefacto: avisa de write-set desproporcionado para el riesgo y de aceptaciones que declaran más de un
entregable, sea quien sea que cree la unit. Son **advisory, nunca blocking**: `work:add` sigue creando la unit
y el veredicto de conformidad no cambia.

**Límite honesto:** el guard de idempotencia compara igualdad exacta de `schema_version`; hoy es correcto porque
`validateWorkItem` no admite versiones como `1.10.0`, pero sería frágil si se extiende ese rango. Queda
registrado como follow-up.

Evidencia: `npm test` 278/278 PASS. La migración fue certificada por un auditor independiente que la ejecutó
end-to-end sobre un proyecto desechable (preview, `--apply` dos veces con 62/62 acciones `noop`, y `rollback`).

Estado del corte: publicado. `v2.10.0` tiene tag, GitHub Release y assets sobre
`f8aef2a2999426fd521f390fdb9eaef4ae948f52`, donde `origin/main` está un commit por delante por cierre de la
unit (es ancestro contenedor). El release adjunta `portable-project-harness-2.10.0.tgz` (241341 bytes) y
`portable-project-harness-2.10.0.tgz.sha256` (102 bytes), con SHA-256
`ad6698405482be27a85098bd306d417d2385daf54b79cf183d97969ef0a41192` idéntico en el tarball local, en el
descargado y en el checksum publicado. El push del tag se ejecutó por carril gobernado; el push de `main` y
el GitHub Release los ejecutó el propietario con su CLI autenticada, fuera del carril gobernado (issue
[#27](https://github.com/reinnillo-labs/HARNESS/issues/27) e [#28](https://github.com/reinnillo-labs/HARNESS/issues/28)).
`v2.9.0`, `v2.8.3`, `v2.8.2` y `v2.8.1` quedan como históricos inmutables; no hay publicación al registro npm.

## 2.9.0

**El modelo del subagente no era responsabilidad de nadie.** El proveedor lo elegía libremente y
`providerRoleProfile` solo declaraba `gpt-5.6-sol` para codex en 8 roles, indiferenciado. Ahora cada rol
declara su *tier* de razonamiento una vez, agnóstico del proveedor, y cada proveedor mapea sus modelos a esos
tiers. `delegation:add` acepta `--model`, registra el del perfil si no se pasa, y rechaza con
`DELEGATION-MODEL-MISMATCH` el que lo contradiga. `role_profile` expone `model` y `thinking`. `CODEX_SOL_RESEARCH_ROLES`
desaparece: colapsaba cuatro exigencias distintas en una. `model_policy` pasa de `recommendation-only` a
`profile-binding`. Un proveedor sin mapeo no recibe un ID inventado: devuelve el tier y `no-provider-mapping`.
`roles:doctor` informa la matriz rol/proveedor/modelo y falla si falta una celda.

Matriz de modelos: developer `haiku`/medium y `gpt-5.6-luna`/medium; orchestrator, auditor, debugger y
skill-curator `sonnet`/high y `gpt-5.6-terra`/max; planner y architect `opus`/medium y `gpt-5.6-sol`/high;
product-designer y security-adversary `opus`/high y `gpt-5.6-sol`/max.

**Límite honesto que el Harness reconoce:** el gate está en la declaración, no en la ejecución. El arnés no
puede verificar qué modelo corrió de verdad; lo auditable a posteriori es el `model` que `code:run:*` registra
en el log del evento.

Evidencia: `npm test` 267/267 PASS; verificado por inyección de fallo; audit PASS del auditor independiente.

Estado del corte: publicado. `v2.9.0` tiene tag, GitHub Release y assets sobre
`3adfa6ca9e7023dfb51cf6132ec10a15afd7c3a6`, el mismo commit al que apunta `origin/main`. El release
adjunta `portable-project-harness-2.9.0.tgz` (238585 bytes) y `portable-project-harness-2.9.0.tgz.sha256`
(101 bytes), con SHA-256 `d2094c251bae11301a1254e390a62b31fb1ead06b517d69fe3dc14a69cd9aa8c` idéntico en
el tarball local, en el descargado y en el checksum publicado. El push del tag se ejecutó por carril
gobernado; el push de `main` y el GitHub Release los ejecutó el propietario con su CLI autenticada, fuera
del carril gobernado (issue [#27](https://github.com/reinnillo-labs/HARNESS/issues/27) e
[#28](https://github.com/reinnillo-labs/HARNESS/issues/28)). `v2.8.3`, `v2.8.2` y `v2.8.1` quedan como
históricos inmutables; no hay publicación al registro npm.

## 2.8.3

**La documentación de distribución no puede presentar versiones históricas como si fueran el producto
actual.** Este corte alineó el README raíz y el índice canónico con el estado real del producto, retirando
las referencias obsoletas a `2.0.5`/`2.0.6` y a la ruta `reinnillo/HARNESS`; alineó también el estado y el
registro de releases con el release verificable, su commit, assets y checksum. Además sincronizó
`package.json`, ambas entradas de `package-lock.json` y `src/version.mjs` en `2.8.3`.

Estado del corte: publicado. `v2.8.3` tiene tag, GitHub Release y assets sobre
`028e4269f5d2dfd4f002e9bd31d453339c659934`, el mismo commit al que apunta `origin/main`. El release
adjunta `portable-project-harness-2.8.3.tgz` (234724 bytes) y `portable-project-harness-2.8.3.tgz.sha256`
(101 bytes), con SHA-256 `f31be34a75e1a814f96a3d19b00b249c826fc3fb7159cf9faf0b86ebb3881e4e` idéntico en
el tarball local, en el descargado y en el checksum publicado. El push del tag se ejecutó por carril
gobernado; el push de `main` y el GitHub Release los ejecutó el propietario con su CLI autenticada, fuera
del carril gobernado (feedback `FB-20260911-d0b2698f` y `FB-20260911-db437fea`). `v2.8.2` y `v2.8.1`
quedan como históricos inmutables; no hay publicación al registro npm.

## 2.8.2

**El feedback no se incorpora reescribiendo un release publicado.** Este patch documenta como trazabilidad
de `v2.8.2` la resolución del feedback GitHub [#24](https://github.com/reinnillo-labs/HARNESS/issues/24)
por el PR [#25](https://github.com/reinnillo-labs/HARNESS/pull/25), merge `765bec7`: el carril local
aprobado `--allow-unisolated-local` permite ejecutar `quality:run` sin Docker ni broker y conserva evidencia
explícita `network_enforced: false` / `UNVERIFIED`. Los flujos sensibles y de release siguen exigiendo su
autoridad externa correspondiente.

Estado del corte: `v2.8.2` fue publicado con tag y GitHub Release sobre
`6430b67e7e316545cf2b766caa7c73687a191654`; `main` apunta al mismo commit. El release adjunta
`portable-project-harness-2.8.2.tgz` (242471 bytes) y su checksum SHA-256
`38ef1c85385a84d55a715232736a53b82da3b5ef361125a4a0178c801a652089`. `v2.8.1` no se recrea ni se
modifica; no se publica al registro npm.

## 2.8.1

**La salud global del Harness no puede ser un gate vinculante del mismo candidato que intenta repararla.**
`validate` separa ahora dos contratos: `--scope global-health` conserva el diagnostico completo con
`candidate_effect: none`, mientras `--scope integrity` comprueba la integridad atribuible al candidato y
devuelve `candidate_effect: blocking`. El Quality Plan excluye validaciones legacy que ejecuten la salud
global y `quality:validation:add` impide volver a registrarlas como vinculantes; la validacion gestionada
`harness-validate` usa explicitamente `--scope integrity`.

- La deteccion del comando de salud global comparte el tokenizador del ejecutor, respeta la semantica
  ultima-gana de flags repetidos, reconoce separadores Windows y compara el entrypoint sin distinguir
  mayusculas en esa plataforma. Tambien extrae el comando real de las formas soportadas
  `npm exec --package ... -- project-harness validate` y
  `npx --package ... project-harness validate`, sin confundir el valor de `--package` con el entrypoint.
  Las formas que la CLI no acepta tampoco reciben una interpretacion especial del filtro.
- La ejecucion gobernada de npm en Windows resuelve `npm.cmd` al par exacto `node.exe` + `npm-cli.js` sin
  `shell: true`; `requested_executable` y `npm_cli.{path,sha256,shim}` forman parte del alcance firmado.
- La redaccion de `Authorization` cubre esquemas distintos de Bearer, incluido Digest parametrizado, y
  `auditRound` rechaza con `CODE-RUN-ROUND-MOVED` si la entrega cambia antes de persistir el veredicto.
- Los recibos efimeros de `.harness/sessions` quedan fuera del control de versiones para que no contaminen
  el diff candidato ni activen superficies de calidad por el nombre de la ruta.

## 2.8.0

**El developer recibia una unit en prosa y habia que confiar en que respetara su alcance.** El work-item
declara riesgo, write-set y aceptacion como texto: sirve para gobernar, no para implementar. Un agente que
tiene que inferir el contrato falla justo donde un modelo pequenio falla mas.

Se anade una capa aditiva `code:*` que no toca work-items, history, claims, quality ni execution:

- `src/code-unit.mjs`: la Unit de codigo declara `objective`, `scope` (`read_paths`, `write_paths`,
  `forbidden_paths`, `max_files_changed`), `contract` (entradas, salidas, invariantes, casos borde),
  `implementation_guidance` y `acceptance` (`checks` + `test_command`). `validateCodeUnit` acumula todos
  los errores y rechaza lo ambiguo con `CODE-UNIT-INVALID`.
- `src/code-run.mjs`: maquina de estados persistida en `.harness/runtime/code-runs/<UNIT>.json`:
  `PENDING -> DEVELOPING -> AUDITING -> COMPLETED | DEVELOPING | ESCALATED -> DEBUGGING -> AUDITING | FAILED | COMPLETED`.
  Cada ronda guarda prompt, respuesta, diff, reporte del auditor, comandos con salida y exit code,
  timestamp y modelo.
- El diff se verifica **programaticamente** contra el alcance. Una infraccion llega a `AUDITING` como FAIL
  con diagnostico preciso y **sin gastar** el `test_command`: medir una suite sobre un diff que ya incumple
  el contrato da un veredicto ambiguo si pasa.
- El reporte FAIL del auditor exige check, esperado, observado, evidencia, restriccion y recomendacion.
  `"arregla los tests"` esta rechazado por codigo.
- El brief de una ronda posterior lleva la unit, el diff previo y el ultimo reporte estructurado. Nunca la
  transcripcion anterior: reenviar la conversacion hace que el implementador defienda su intento en vez de
  leer el diagnostico, y no cabe en una ventana pequenia.
- Maximo de rondas como **parametro** (`--max-rounds`, por defecto 3), no como configuracion:
  `validate` tiene una allow-list cerrada de claves de `config.json` y el schema es
  `additionalProperties: false`, asi que anadir una clave rompia `validate` en todo proyecto instalado.
- Nueve comandos `code:unit:validate` y `code:run:start|show|brief|develop|audit|debug:open|debug|log`.

Evidencia: `npm test` 253/253 (linea base 218). Dos auditorias independientes sobre la capa; la primera
devolvio FAIL con cuatro hallazgos `DIRECT-CANDIDATE` sobre 236 pruebas en verde, y todos se corrigieron:
la redaccion de `Authorization: Bearer` era inalcanzable por orden de reglas y el token sobrevivia;
`src/**/*.mjs` no casaba con `src/index.mjs` y marcaba violacion de alcance sobre un cambio legitimo;
`code:run:start` sobrescribia la evidencia del run anterior; y la redaccion no cubria `assumptions` ni los
campos del reporte. Una segunda auditoria encontro ademas que el veredicto de una ronda podia estamparse
sobre otra y cerrar el run sin auditar la ultima entrega (`CODE-RUN-ROUND-MOVED`), y que la fuga de
credencial seguia abierta para todo esquema distinto de `Bearer`.

Un corpus de 22 formas reales de `write_paths` (Node/ESM, monorepo, Next.js con parentesis y corchetes
literales, dotfiles, Windows) revelo tres falsos positivos mas —`a/**/**/b`, patron terminado en `/`, y
`*/**` que evadia la guarda de repositorio entero— y dejo la expansion de llaves (`{ts,tsx}`) como rechazo
explicito con la alternativa en el mensaje, en vez de un patron que no casa con nada y bloquea en silencio.

## 2.5.0

**Una unit de `planner` o `architect` en riesgo alto no tenia ninguna ruta hacia DONE.** Hallazgo de un
agente, confirmado leyendo el codigo: eran tres cerrojos que se cerraban entre si.

1. `history.mjs`: `planner` y `architect` entregan a `AWAITING_ORCHESTRATOR`, nunca a `AWAITING_AUDIT`.
2. `claims.mjs`: el auditor solo puede reclamar desde `AWAITING_AUDIT`.
3. `audit.mjs`: `createAuditReceipt` exige ademas un evento de `developer` en el historial, que una unit de
   planificacion no tiene.

Y `close` exigia recibo de auditoria para todo riesgo `high` o superior. Recibo imposible de obtener.

- La obligacion de auditoria pasa a depender de **que exista un candidato auditable**, no solo del riesgo.
  El auditor certifica un diff contra su Quality Plan; una propuesta o un plan no son eso, y el propio
  codigo ya lo decia en un comentario desde 2.1.7.
- **No se puede burlar declarando el rol**: la condicion se lee del historial. Si un `developer` hizo el
  trabajo, su evento esta y la auditoria se exige igual.
- El cierre publica `audit_exemption: "unit-sin-candidato-auditable"` en vez de omitir la auditoria en
  silencio.

**`knowledge:share` envia conocimiento al catalogo compartido o al local en un paso.** `knowledge:propose`
ya existia pero pedia recordar tres cosas a la vez —ruta absoluta, `--scope` correcto y no aprobar—, y en la
practica el conocimiento acababa como un fichero suelto en `.harness/docs` que nadie promovia nunca.

- `knowledge:share --file <ruta> --title <texto> [--global]`. Sigue sin publicar: devuelve el comando exacto
  de aprobacion y sólo el propietario lo ejecuta.
- Un proyecto standalone que intente publicar en el ecosistema recibe `KNOWLEDGE-SCOPE-UNAVAILABLE` con la
  salida nombrada, en vez de "scope ECOSYSTEM requiere mode ecosystem", que no dice que hacer.
- El prompt del orchestrator gana la regla de enrutado: global es lo que sirve a mas de un proyecto, local
  lo demas, y **en la duda local**, porque promover despues es barato y contaminar la autoridad no.
- De paso, ese prompt seguia nombrando `frontend-developer`, retirado en 2.1.7.

## 2.4.4

- **`tsconfig.json` es oficialmente JSONC** —admite comentarios y comas finales— y `JSON.parse` fallaba con
  ellos. El fallo se tragaba en silencio, asi que el informe decia `typescript_configs: 0`, que se lee como
  "no hay ninguno", cuando la verdad era "no pude leerlos". Un proyecto con `strict: true` entre comentarios
  se reportaba como no estricto. Se detecto por contradiccion en un informe real: `languages` incluia
  typescript y a la vez `typescript_configs: 0`.
- `parseJsonc` recorre el texto caracter a caracter en vez de usar una expresion regular, porque un `//`
  dentro de una cadena no es un comentario.
- **Un manifiesto ilegible se declara, no se calla.** `observed.unreadable_manifests` y el hueco
  `manifiestos-ilegibles` hacen visible lo que no se pudo interpretar: callarlo hacia que el resto del
  informe pareciera mas completo de lo que era.

## 2.4.3

Tres restos del mismo error que 2.4.2, encontrados al volver a explorar el monorepo real de 49 servicios.

- **`tsconfig.json` seguia leyendose solo en la raiz.** Si el monorepo no tiene uno arriba, `strict` daba
  `false` y se denunciaba `typescript-no-estricto` sin haber leido un solo tsconfig: ausencia de fichero raiz
  no es ausencia de `strict`. Ahora se leen todos y el informe dice cuantos son estrictos de cuantos hay.
  Sin ningun tsconfig, no se denuncia nada.
- **`stack.package_manager` colapsaba varios gestores en uno**, eligiendo el primero por el orden de una
  lista interna. Un monorepo con npm y bun a la vez recibia "el gestor es npm" como hecho: mas precision de
  la que sostiene la evidencia. Pasa a ser `stack.package_managers`, en plural.
- **`packages` contaba solo `package.json`.** En un repositorio poliglota con servicios en Python eso
  infravalora el tamano real. Ahora cuenta todo manifiesto de paquete y publica `node_packages` aparte.

## 2.4.2

`project:explore` miraba solo la raiz del proyecto, y una plataforma real casi nunca tiene ahi su unico
manifiesto.

- Medido sobre un monorepo de **49 microservicios**: tenia `package-lock.json` en la raiz y **ningun**
  `package.json`, asi que el informe devolvia `languages: []`, `frameworks: []`, `test_runners: []`,
  `linters: []` y `scripts: []`, y denunciaba `pruebas-sin-runner` sobre **103 ficheros de prueba** cuyos
  runners estaban declarados por servicio. Tambien decia `containerized: false` en una plataforma que casi
  con seguridad tiene un Dockerfile por servicio.
- Ahora un marcador cuenta este donde este: los manifiestos se leen en todo el arbol (acotados a 200) y sus
  dependencias y scripts se agregan. El informe publica `stack.packages` para que se vea que es un monorepo.
- **Sin evidencia no hay propuesta de hecho.** Se proponia `stack.containerized: false` con `evidence: []`,
  que afirmaba una ausencia como si fuera un hallazgo y ademas era falsa en ese monorepo.

## 2.4.1

- El hueco `env-versionado` solo se declara si **git sigue el fichero de verdad**. La version anterior
  miraba si existia en disco, y al estrenar `project:explore` contra los 5 proyectos reales del servidor
  encontro 9 ficheros `.env` y **los 9 estaban correctamente ignorados**: la alerta salto en los 5 sin
  motivo. Una alerta de seguridad que grita sin razon enseña a ignorarla, que es peor que no tenerla.
- Si el proyecto no es un repositorio git, no se afirma que este versionado: se declara
  `env-sin-control-de-versiones`, que dice lo que realmente se sabe.
- El informe distingue ahora `env_files` de `tracked_env_files`.

## 2.4.0

Modo exploracion al adoptar un proyecto que ya esta en produccion.

- `project:explore` describe lo que se puede afirmar leyendo el arbol: lenguajes, gestor de paquetes,
  frameworks, runner de pruebas, linter, workspaces, contenedores y `tsconfig.strict`. Y sobre todo, los
  **huecos**: sin pruebas, sin CI, sin linter, sin lockfile, TypeScript no estricto, `.env` versionado, sin
  README, sin politica de seguridad.
- `buildInstallPlan` lo incluye cuando el proyecto no esta vacio. Hasta ahora la instalacion adoptaba a
  ciegas y el primer Quality Plan decidia obligaciones a partir de nombres de fichero.
- **Dos restricciones mandan el diseno y se declaran en el propio informe.** El Harness es un CLI y no puede
  llamar a una IA, asi que aqui no se interpreta nada: `method: deterministic-file-reads-only` e
  `interpretation: architect`. Y no se ejecuta nada —ni `npm ls`, ni red—, porque una exploracion que
  corriera comandos de un proyecto desconocido seria justo el agujero que el broker de ejecucion tapa.
- Los hechos salen como **propuesta**, no publicados: `stack.languages`, `stack.package_manager`,
  `stack.frameworks`, `stack.test_runners`, `stack.containerized`. Publicarlos exige
  `knowledge:fact:publish` con aprobacion del propietario, que es donde ya vive esa decision, y desde ahi
  heredan el supersede que deja STALE lo dependiente cuando el stack cambia.
- `project:explore --record` deja el informe en storage como evidencia UNTRUSTED.
- El recorrido esta acotado a 4000 entradas e ignora `node_modules`, `dist`, `.venv` y demas: una prueba de
  una dependencia no es una prueba del proyecto.

## 2.3.1

- `work:risk` corrige el riesgo declarado de una unit **dejando constancia**. Medido en `products/audit`:
  30 units cerradas se declararon por debajo de lo que su alcance implicaba, y asi esquivaron al auditor.
  Reescribir su `risk` a secas haria que el historial afirmara que se gobernaron a ese nivel, cuando no
  ocurrio: borraria justo la evidencia de que se esquivo el control.
- `risk_corrections` guarda valor anterior, nuevo, autor, razon, fecha y el estado de la unit al corregir.
  El registro pasa a decir "se declaro medium y se corrigio despues", que es verdad.
- Subir el riesgo solo exige autor y razon. Bajarlo exige ademas que el alcance lo sostenga, y falla con
  `RISK-CORRECTION-BELOW-SCOPE`: bajarse el riesgo es como se esquiva al auditor.
- `l5` no se alcanza corrigiendo el riesgo: sigue exigiendo perfil de seguridad completo.

## 2.3.0

Unit bien definida desde el inicio. Medido sobre las 158 units del servidor antes de escribir esto:
**120 (76%) tenian `acceptance` vacio y 121 `tests` vacio**, y de las 37 declaradas `high` o superior,
**7 no tocaban ninguna superficie que lo justificara**. Nada comprobaba ninguna de las dos cosas.

- `work:add` revisa la definicion antes de crear la unit y falla con `UNIT-DEFINITION-INCOMPLETE` si no se
  sostiene. Sin unit no hay rastro: o esta bien definida o no existe.
- **Riesgo contra alcance, con asimetria deliberada.** Declarar por DEBAJO de lo que el write-set implica
  bloquea: bajarse el riesgo es como se esquiva al auditor y no puede salir gratis. La salida no es una
  excepcion, es corregir el riesgo o acotar el write-set, que ademas deja alcances mas estrechos. Declarar
  por ENCIMA solo avisa: a veces sabes algo que las rutas no dicen, y bloquear ahi empujaria a declarar bajo.
- **Solo fija suelo una regla que identifica positivamente una superficie** —gobierno, seguridad, contrato,
  datos—. Codigo sin regla especifica no opina: no saber no puede endurecer, y tratarlo como suelo dejaba
  `low` inservible para cualquier cambio de codigo.
- Manda la regla mas especifica. `.harness/docs/**` es documentacion, no gobierno; `.harness/work/**` es
  estado de plan. Sin ese orden, una unit que solo escribe texto derivaba `critical` y arrastraba auditoria.
- **Aceptacion y pruebas escalan con el riesgo.** `docs`, `low` y `medium` solo avisan; `high` y superiores
  las exigen. Una aceptacion vacia deja a `requiredQualityCategories` decidiendo por nombres de fichero.
- `work:review` inspecciona las units que ya existen sin tocarlas, para ver el estado real antes de decidir.
  Las units anteriores no se rompen: la comprobacion corre al crear.

## 2.2.2

Cierra los dos residuos que quedaron tras migrar los 9 proyectos.

- **Una vista derivada no puede fijarse como evidencia de un finding.** `.harness/work/index.json` y
  `snapshot.json` los regenera el Harness en cada upgrade, asi que pinear su sha256 no prueba nada y produce
  un fallo que nadie puede resolver. Caso real: un finding de `products/audit` lo fijo y dejo el proyecto en
  FAIL permanente, con la evidencia ya desactualizada antes de que ninguna migracion la tocara. Crear un
  finding con esa evidencia se rechaza con `DERIVED-VIEW-NOT-EVIDENCE`.
- Una evidencia derivada ya fijada por una version anterior deja de bloquear y pasa a warning explicito
  (`no verificable por ser una vista derivada`). Es un aflojamiento acotado y deliberado: se aplica **solo**
  a los ficheros que el propio Harness declara derivados; cualquier otra deriva de evidencia sigue
  bloqueando igual. Un proyecto en rojo permanente entrena a ignorar los FAIL, que es peor que clasificar
  bien.
- La migracion reapunta `.harness/queue` dentro del `read_set` y el `write_set` de las units. Varias units
  de `products/audit` lo declaraban en su alcance, y un alcance que apunta a un directorio inexistente no
  acota nada. No se toca ningun otro campo de la unit.

## 2.2.1

Dos defectos que 2.2.0 introdujo y que detectaron los verificadores tras desplegarlo en los 9 proyectos.

- `.harness/work/index.json` y `snapshot.json` seguian gestionados en el manifest con un sha256 fijado,
  pero 2.2.0 los emite como estado derivado que se regenera del arbol en cada upgrade. Resultado:
  `WARN managed modified` permanente en todos los proyectos, sin forma de resolverlo. Ahora el manifest los
  suelta: una vista derivada no se puede pinear por hash sin mentir sobre ella.
- La migracion no actualizaba `paths.queue`, asi que un proyecto migrado se quedaba apuntando a
  `.harness/queue`, el directorio que la propia migracion elimina, mientras una instalacion nueva apuntaba
  bien. El mismo campo diciendo dos cosas segun como hubieras llegado a el.

## 2.2.0

Cambio de almacenamiento. La unit deja de vivir en `.harness/queue/<ID>.json` y pasa a vivir dentro de la
jerarquia:

```
.harness/work/queue/<INICIATIVA>/initiative.json
.harness/work/queue/<INICIATIVA>/units/<slug>.json
```

- **`queue/` se elimina literalmente**, ficheros y directorio. `initiatives/` se renombra a `queue/` y sus
  documentos pasan de Markdown con frontmatter a JSON.
- Habia **dos copias del mismo dato con una sola autoridad**: la unit en `queue/` y su espejo en Markdown.
  El espejo solo se regeneraba al migrar, asi que se pudria en silencio; medido en produccion, un proyecto
  tenia 1 unit en el indice contra 7 en el queue. Ahora hay una sola copia y el indice vuelve a ser una
  vista derivada: la clase entera de deriva desaparece porque ya no hay dos fuentes que puedan discrepar.
- **El nombre del fichero es una etiqueta, no la identidad.** Es el id en minusculas, cortado en frontera de
  segmento a 40 caracteres y desambiguado de forma estable cuando hace falta. La identidad sigue siendo el
  campo `id` de dentro, asi que el listado recorre el arbol y lee el id de cada fichero: renombrar un
  fichero no pierde la unit.
- La agrupacion en iniciativas vive ahora en el arbol de directorios, no en un fichero regenerable. Por eso
  el indice puede reconstruirse siempre sin destruir curacion, y desaparece la rama "workspace curado" que
  bloqueaba upgrades.
- La migracion mueve las units conservando la agrupacion del indice anterior, reasigna de paso cualquier rol
  retirado, y retira el `queue/` legacy y el arbol Markdown. Todo respaldado: el rollback lo devuelve.
- `validateInitiativesWorkspace` deja de comparar espejos y comprueba lo unico que queda verificable: que el
  indice apunte al fichero correcto, sin modificar y con el estado al dia.

## 2.1.9

- **`harness-maintainer` se retira.** Restringirlo al repositorio del producto (2.1.7) no bastaba: mientras
  el rol existiera seguia siendo un rol capaz de escribir `.harness/**` entero, y su uso medido estaba 17 de
  17 veces en proyectos consumidores. La matriz queda en 9 roles.
- No orfana nada. En el repositorio del producto el codigo del Harness *es* el producto, asi que lo cubre
  `developer` con el write-set que declare la unit. En un consumidor cada zona de `.harness/**` ya tenia un
  rol mas estrecho: queue y docs de `planner`, capabilities de `skill-curator`, runtime de agentes del
  `orchestrator`, evidencia de `auditor` y `debugger`. La migracion reasigna sus units a `developer`.
- **Roles obligatorios derivados del riesgo y del write-set.** Nada decidia cuando hacia falta un rol, y la
  reparticion medida lo mostraba: 90 delegaciones a developer, 10 a auditor, 1 a product-designer. Ahora
  `work:list` publica `required_roles` por unit y el cierre los exige.
- Un rol derivado se satisface **participando** —dejando evento en el historial de la unit—, no
  declarandose en la delegacion.
- La derivacion es deliberadamente delgada: `docs`, `low` y `medium` no obligan a nadie. Los gates
  anteriores de este arnes se apagaron por friccion, y un gate apagado no protege nada. `high` y `critical`
  exigen `auditor`; `l5` exige ademas `security-adversary`, que sigue fuera del desarrollo diario.
- Cierra un agujero real: en una unit `l5` con fase `discovery` nada impedia que el trabajo lo hiciera
  `developer` y lo certificara `auditor` sin que `security-adversary` la mirara nunca. Para `auditor` en
  riesgo alto la maquina de estados ya garantizaba la participacion; ahi el gate es explicitud, no arreglo.

## 2.1.8

- El workspace de iniciativas espeja el queue, pero `validateInitiativesWorkspace` solo se ejecutaba al
  regenerarlo, asi que un espejo que se quedaba atras nunca se notaba. Medido en produccion: un proyecto
  tenia el markdown de una unit en `READY` con la unit ya en `DONE`, y otro tenia **1 unit en el indice
  contra 7 en el queue**. La reasignacion de roles de 2.1.7 disparaba esa validacion y dejaba a esos dos
  proyectos sin poder actualizarse.
- La validacion completa vuelve a exigirse solo cuando la migracion regenera el workspace. Una reasignacion
  puntual no puede responder por deriva previa en units ajenas: eso es salud del espejo, no del candidato.
- `inspectInitiativesWorkspace` informa esa deriva sin lanzar, y el recibo del upgrade la incluye en
  `workspace_drift`. Deja de ser invisible sin volverse bloqueante.

## 2.1.7

- La matriz pasa de 11 a 10 roles. Criterio: un rol existe por su **autoridad**, no por su tecnologia.
- `frontend-developer` se disuelve en `developer`. Su unica diferencia era que rutas tocaba, y eso ya lo
  declara el write-set de la unit. La prohibicion `silent design divergence` pasa al rol fusionado.
- `plan-maintainer` se disuelve en `planner`: misma autoridad de planificacion, sin tocar producto.
- **`architect` es nuevo.** Entra antes de que exista una unit —funcion nueva, modulo, pagina, proyecto de
  cero o cambio de stack— y entrega una propuesta aprobable con alternativas, no una decision tomada.
  Registra lo aprobado como hechos (`knowledge:fact:*`), de modo que un cambio de stack deja STALE lo que
  dependia de el. No implementa producto ni crea units: su salida es la entrada de `planner`. Aunque la
  unit sea de riesgo alto, entrega a `AWAITING_ORCHESTRATOR`: una propuesta no es un candidato auditable.
- **`harness-maintainer` sólo esta disponible en el repositorio del producto.** Modificar el Harness dentro
  de una instalacion consumidora produce deriva y salta el canal de release; ahora el claim y la delegacion
  fallan con `ROLE-NOT-AVAILABLE-IN-CONSUMER-PROJECT`. El predicado exige el paquete completo
  (`test/install.test.mjs`, `src/version.mjs` y el nombre en `package.json`), no un fichero homonimo.
- La migracion sabe **retirar**: borra prompts y profiles del rol retirado, los quita del manifest y
  reasigna las units con `assigned_role` obsoleto al rol que lo absorbio. El workspace de iniciativas
  espeja el queue campo a campo, asi que tambien se actualizan frontmatter e indice; si esta curado se
  editan las lineas afectadas en vez de regenerarlo. Todo respaldado: el rollback devuelve lo borrado.
- El historial es inmutable: las delegaciones y eventos ya escritos con un rol retirado siguen siendo
  legibles y `roles:doctor` no los marca. Crear una delegacion nueva a ese rol si falla.

## 2.1.6

- El runner docker vuelve a poder ejecutarse. `authorizeOperation` concede el carril `unit-local-isolated`
  a un runner que declare `enforces_network`, `isolates_credentials` y `confines_workspace`, pero el runner
  incluido sólo declaraba la primera desde que ese gate entró en **2.1.0**. `quality:run --execution-runner
  docker` caía a `verifyAuthorityGrant` y moría con `EXTERNAL-AUTHORITY-REQUIRED`; como la CLI no expone
  `--grant`, no existía vía soportada de ejecutarlo. Afecta a 2.1.0–2.1.5 por igual.
- Las capacidades no se declaran: se calculan escaneando el argv que produce `buildDockerInvocation`
  (`dockerInvocationCapabilities`). Si alguien añade un `--env`, quita `--network none` o deja de montar el
  workspace en sólo lectura, la capacidad afectada pasa a `false` sola y el runner vuelve a exigir autoridad
  externa. Declararlas a mano habría sido una aserción de confianza sin respaldo.
- Sólo se leen las flags de docker, nunca los argumentos del comando del contenedor: el `-e` de
  `node -e "..."` no es el `--env` de docker.
- Cada corrida recomprueba la invocación real contra lo declarado y falla cerrada con
  `DOCKER-RUNNER-CAPABILITY-REGRESSION` en vez de firmar un recibo que afirme un aislamiento que no ocurrió.
  El recibo registra las capacidades observadas en esa corrida.
- El invariante de 2.1.0 no se afloja: un runner que no cumple las tres sigue sin poder usar el carril local.

## 2.1.5

- La selección del Quality Plan deja de ser sólo por categoría y tiene en cuenta el `scope` declarado.
  Antes, en un monorepo, un diff enteramente dentro de `apps/web` marcaba `required` el E2E de `apps/admin`.
- Sólo se degrada una validación cuando puede probarse su irrelevancia: su `scope` resuelve a un paquete
  real del grafo y ese paquete no está en el cierre de afectados, que ya incluye los dependientes. Un scope
  no resoluble, `.`, una lista, un repositorio de un solo paquete o un diff atribuido al paquete raíz se
  comportan exactamente como antes. La degradación es a `recommended`, nunca a `prohibited`.
- Efecto que conviene anticipar: si ninguna validación con scope afectado cubre una categoría obligatoria,
  el plan queda `CONFIGURATION_REQUIRED` en vez de firmar un PASS con la suite de otro paquete.
- El plan y el ejecutor comparten `reusableEvidence`. El plan miraba sólo `exit_code === 0`, así que con la
  evidencia `COVERAGE-UNPROVEN` de 2.1.4 publicaba `must_execute: []` para una validación que el ejecutor sí
  volvía a correr. Ahora se exige `result_status: "PASS"` explícito: una evidencia que no declara su propio
  veredicto ya no firma uno.
- Los prompts canónicos de rol incluyen un bloque de contrato generado desde `.harness/roles/catalog.json`
  con el contrato, el alcance primario y las prohibiciones del rol. `roles:doctor` lo compara literalmente,
  así que quitarlo o aflojar una sola prohibición es un error y no un silencio. Antes ninguna prohibición
  del catálogo aparecía en su prompt y el doctor informaba `ok: true`.
- El auto-test del repositorio del Harness pasa a categoría `harness` con id `harness-install`. Declarado
  `e2e` cubría esa obligación de cobertura: un candidato crítico de auth pasaba a `READY` con el hueco de
  e2e tapado por una prueba de instalación. La migración retira el id anterior.

## 2.1.4

- Añade el gate de cobertura de una validación: `quality.validations[].coverage` declara un recibo y unos
  contadores mínimos, y la validación tiene que demostrarlos. Salir con `exit_code: 0` deja de bastar para
  registrar un PASS.
- El recibo se borra antes de ejecutar, así que uno de una corrida anterior nunca satisface el gate. Un
  recibo ausente, ajeno, incompleto o por debajo del mínimo produce `COVERAGE-UNPROVEN`, que no cuenta como
  PASS ni se reutiliza como evidencia.
- Cierra el hueco real: una auditoría E2E cuyo barrido nunca alcanzaba la escena auditada contaba 0 pasos,
  su aserción `toBe(0)` pasaba sola y el Harness firmaba un PASS con evidencia que no demostraba nada.
- `quality:validation:add` acepta `--coverage-receipt` y `--coverage-requires CONTADOR=N`. Una validación
  sin `coverage` se comporta exactamente como antes.

## 2.1.3

- La migración a 2.1.0 completa `agent_runtime` y `skills` con sus valores canónicos cuando el config
  anterior no los traía. Antes fusionaba sólo la clave nueva, así que un proyecto migrado quedaba sin
  `default_role` ni `preflight_acknowledgement` y sin bloque `skills`, y `validate` fallaba con
  `agent-default-role` y `agent-preflight` justo después de un upgrade correcto.
- Un valor ya elegido por el proyecto gana sobre el canónico; sólo `skill_decision_required` se fuerza.

## 2.1.2

- El auto-test del Harness (`harness-install-e2e`, `node --test test/install.test.mjs`) sólo se siembra en
  el repositorio del propio Harness. Instalarlo o migrarlo en cualquier otro proyecto plantaba una
  validación de categoría `e2e` cuyo comando no existe allí; como la selección del plan es por categoría y
  no por scope, entraba al bucket requerido y fallaba.

## 2.1.1

- Añade `quality:validation:list|add|remove`: declarar una validación de calidad deja de exigir editar a
  mano `.harness/config.json`, que es un archivo gestionado del manifest. El comando reestampa su sha256,
  así que el cambio queda gobernado en vez de aparecer como deriva inexplicada en `validate`.
- Rechaza categoría desconocida, id con formato inválido, duplicados, `estimated_cost_class` inválido y
  `depends_on` hacia validaciones inexistentes; quitar una validación de la que otra depende también se
  rechaza. Toda mutación exige `--apply`.
- Corrige el hueco que dejaba a un auditor sin comando canónico para una categoría no declarada: sin
  validación `e2e` registrada, cada auditor improvisaba su propia invocación.

## 2.1.0 — candidato local

- Expone importación y reporte de uso medido, descubrimiento y solicitud acotada de logs, y hechos de
  conocimiento versionados mediante CLI; las delegaciones exigen una decisión explícita de skill.
- Añade configuración y migración 2.1.0 para hechos, observabilidad y una evidencia E2E reproducible del
  Harness: `node --test test/install.test.mjs`.
- Mantiene importaciones locales explícitas, logs pasivos por defecto y publicación de hechos con evidencia
  verificable y `--apply`.
- `execution:plan --execution-class release` liga tag o GitHub Release al candidato exacto y conserva la
  publicación bajo aprobación del propietario; no publica por sí mismo.

**Evidencia local:** `node --test test/cli-version.test.mjs test/install.test.mjs test/migrations-2.test.mjs`
pasó 26/26; `git diff --check` pasó. `project-harness validate` es salud global y permanece fallido por
findings históricos y múltiples units activas; no es evidencia de un defecto directo del candidato 2.1.0.

## 2.0.5

- Añade planes de trabajo jerárquicos (`phase` → `session` → `block` → `unit`) mediante
  `work:plan` y `work:plan:status`. Cada nivel tiene título y estado derivado desde sus hijos,
  para que fases y bloques se puedan seguir y cerrar con trazabilidad.

## 2.0.3

- Cuando no hay runner verificable, las ejecuciones autorizadas conservan entorno saneado y sin shell,
  y registran `network_enforced=false` / `UNVERIFIED` en vez de bloquearse por ausencia de Docker.
- La expiración de revisión de un connector activo pasa a ser advertencia y queda registrada como
  `EXPIRED_UNVERIFIED`; connectors revocados, desconocidos o con drift continúan bloqueados.

## 2.0.2 — candidato

- Certifica un runner Docker opcional fail-closed (`--network none`, imagen local pinned por digest,
  usuario no-root, capabilities dropped) para ejecuciones de calidad con red denegada; su ausencia
  mantiene la ejecución fail-closed.
- Corrige el binding claim/aprobación: `gitBinding()` excluye `CURRENT.json`, `HANDOFF.md` y
  `context.lock.json` del hash de working tree, para que un claim no invalide una Quality Approval vigente.
- Permite recibos de auditoría FAIL/BLOCKED cuando el Quality Run falla antes de completarse; PASS sigue
  exigiendo un Quality Run auditor exitoso.
- Amplía las allow-lists de `schema_version` en `validate.mjs` y `storage.mjs` a `2.0.2`.

## 2.0.1 — candidato

- Reserva aprobaciones de execution y Quality antes del spawn; un resultado incierto queda terminal y no
  puede repetirse.
- Endurece rollback con schema, binding al proyecto y containment de targets y backups.
- Añade presupuestos configurables de storage por run y receipts de truncamiento/backpressure.
- Limita `assigned_role` a implementación para no bloquear auditor, security retest u orchestrator.
- Migra 2.0.0 a 2.0.1 con preview, backup verificado, `--apply` e idempotencia.

## 2.0.0

- Separa datos externos `UNTRUSTED` de instrucciones y excluye payloads crudos del contexto.
- Añade broker sin shell, aprobación exacta de un solo uso, entorno permitido y red fail-closed.
- Gobierna conectores opcionales mediante inventario, hash, scopes, expiración y detección de drift.
- Añade migración con preview, backup SHA-256, `--apply`, manifest, idempotencia y rollback.
- Unifica 11 roles, 11 prompts y 22 profiles Claude/Codex; una matriz incompleta fuerza `READ_ONLY`.
- Mantiene instalaciones `standalone` y `ecosystem`.

## Decisiones y límites

- `.harness` es la única autoridad documental y operativa.
- Los consumidores se actualizan por separado; el release no modifica sus instalaciones.
- El aislamiento de red necesita un runner externo verificable. Sin él, no hay ejecución.

## Evidencia

- `npm test`: 90/90 PASS.
- `npm pack --dry-run`, `git diff --check`, `project-harness validate` y `roles:doctor`: PASS.
- Pruebas específicas: `test/security-boundary.test.mjs`, `test/migrations-2.test.mjs` y
  `test/role-matrix.test.mjs`.

## Pendientes operativos

- Restablecer GitHub Actions y confirmar la matriz remota.
- Autenticar npm y publicar/confirmar `portable-project-harness@2.0.0` si se adopta ese canal.
