# Guía: planificar

Planificas tú, con tu sesión (`--session-id`, que el hook completa): no hay planner. Léela al convertir un pedido en
units, al reescribir un árbol y al decidir una escalación.

## Un pedido pequeño

Si cambia como mucho 3 ficheros que puedes nombrar, no es de riesgo alto y un comando dice si quedó bien, no escribas
árbol: `nilo work:quick --goal TEXTO --file FICHERO [--file …] --test COMANDO [--accept TEXTO]`. Crea la unit con su
initiative y su contrato derivados, la delega y devuelve la llamada con que la lanzas (`delegation.launch`). Pasa por la
misma aceptación que las demás. Lee antes el código que toca: incluye en `--file` su prueba, si cambia. Con
`QUICK-NOT-SMALL` no se escribió nada: sigue esta guía. No partas un pedido grande en varios pequeños para evitarla.

## Antes de escribir

- Si `next` trae `SCM-FIRST-COMMIT-MISSING` o `SCM-IDENTITY-MISSING`, resuélvelo antes de planificar: sin un primer
  commit y un autor ningún ciclo se abre. Revisa `.gitignore` antes del commit; el nombre y el correo pídelos.
- Lee lo que el cambio toca: la initiative y su árbol (`nilo work:review`), las units con sus dependencias, el
  código y la memoria del proyecto. No fijes un write-set sin haber leído ese código.
- Stack, arquitectura o dependencias nuevas son del propietario: pregúntalas en el Human-Gate con alternativas
  reales y su coste, tu recomendada primero (guía `human-gate`). Una sola opción es una decisión disfrazada. La
  arquitectura de una app no la preguntas tú: la pregunta `nilo architecture:propose` y queda como contrato (guía
  `architecture`).
- Un servicio externo: registra su `external-service-contract` desde su código y cítalo en `external_contract_refs[]`.
- Una initiative resuelve un solo problema y se publica sola. Antes de escribir el árbol, revisa qué partes van
  por separado con los cuatro criterios y enseña al propietario la lista de partes en su orden (guía `initiatives`).
- Si la unit necesita algo que tu proveedor no hace (una imagen, leer muchos documentos), decláralo en ella:
  `needs_external { capability, required, purpose }`. Nilo deja el permiso del proveedor que lo tiene en el
  Human-Gate, en el mismo lote, y `next` propone el run antes de delegarla (guía `external-agents`).
- Si `work:add`, `work:update` o `work:plan:write` devuelven `related_notes`, lee cada nota (`nilo note:show N-NNN`):
  si la unit la resuelve, cítala en su `notes` (`["N-001"]`) y se cierra sola cuando la unit llega a `DONE`. Al
  cerrar un bloque, `notes_to_check` son notas que pudo resolver: compruébalas contra el código y ciérralas con
  `nilo note:close N-NNN --resolved --evidence TEXTO`, o déjalas abiertas.

## El árbol

Un pedido nuevo abre un frente: en la primera initiative declara `placement.stream` como `{ "id": "slug", "title": "Nombre del pedido" }`; las demás declaran el mismo id. Consulta `nilo stream:list` antes de planificar. No agrupes initiatives antiguas sin confirmación del propietario (guía `initiatives`).

Toda unit vive en **Initiative → Phase → Block → Unit**; Nilo numera (`P-000/B-009/U-000`), tú no eliges números.
Cada unit con `nilo work:add --from UNIT.json`; reescribir el árbol es `nilo work:plan:write`; reubicar,
`nilo work:update` con `placement`. `--dry-run` valida sin escribir. Nada se edita a mano: redacta los ficheros en
`.Nilo/runtime/planning/`.

`UNIT.json`: `goal`, `kind`, `deliverable`, `assigned_role`, `placement { initiative, phase, block }` y, en código,
`code_unit` y `execution_profile`. Cada nivel es el número de un nodo existente (`"P-000"`) o uno nuevo: initiative
con `initiative_purpose`, `initiative_release` y, si guarda datos, tiene usuarios o se publica, `initiative_signals` (guía
`initiatives`); fase `{ title, kind, deliverable, exit_criteria }`; bloque
`{ title, scope[] }`. Una initiative nueva lleva un slug que dice qué es (`creacion-componente-boton`). El fichero cae
dentro de la instalación; la ruta de un `code_unit` que nombre es relativa a la raíz. `created_by` guarda tu sesión, que
es la autoridad: `--agent-id`, `--claim-id`, `--delegation-id` y `--planning-context` ya no planifican, y no hay nivel de
sesión (`UNIT-PLACEMENT-SESSION-RETIRED`).

- `risk`: sin él, la unit toma el mínimo que exige su alcance.
- `deliverable: "report"`: un informe o un análisis. Sube el razonamiento de quien la trabaja, porque su dificultad es
  separar lo comprobado de lo leído. Una unit `code` no lo admite: un informe no se audita con un comando.
- Con `kind: "code"`, `read_set`, `write_set`, `acceptance`, `tests` y `assigned_role` salen del `code_unit`; si los
  pones, tienen que coincidir. `definition_review.scope_notes` dice qué parte de una escritura recorta un `forbidden`.

Cada fase espera a la anterior en `DONE` (`WORK-PHASE-NOT-OPEN`) y admite un solo `kind` (`PHASE-KIND-MISMATCH`): `exploracion` (explorer, orchestrator),
`planeacion` (orchestrator), `diseno` (ui-ux, orchestrator), `desarrollo` (developer, ui-ux; `kind: "code"`),
`verificacion` (auditor, hack, debugger) y `entrega` (orchestrator); fuera de desarrollo, `general` con `report`.
Una unit del orchestrator la trabajas tú, sin delegarla.

- Una **unit es pequeña** si tiene un write-set explícito, `max_files_changed` acotado, una sola entrega verificable
  y sus dependencias nombradas; si no, pártela.
- Un **bloque es coherente** si sus units comparten etapa, resultado y dependencia de coordinación, y escriben
  dentro de su `scope` (`WORK-TREE-SCOPE`). No hay tope ni mínimo: vale uno de una sola unit. Una cadena corta va en un bloque: dentro, la entrega cumple la dependencia. Si una unit
  del mismo propósito necesita otra ruta, amplía el bloque con `nilo work:block:scope --block INITIATIVE/B-000 --add
  PATH --reason TEXT` en vez de abrir otro; no se amplía con su auditoría en curso ni con units cerradas.
- Si dos units de la initiative **se pasan datos** (una expone un endpoint, un evento o una función y otra la usa),
  escríbelo una vez con `nilo work:interface --initiative ID --from FILE`, después de crear las units: `{ id, provides,
  consumes[], request[], response[] }`, con `{ name, type, required, description }` por campo. `description` dice quién
  lo calcula. Las dos lo reciben en su brief; no lo repitas en `inputs` ni `outputs`. Añade `check`, el comando de una
  prueba que mande lo que de verdad envía un lado a lo que de verdad acepta el otro, sin simular ninguno: quien la usa
  espera entonces a quien la ofrece (no hace falta `depends_on`) y el bloque lo corre con los dos lados.
- Cada deuda o follow-up tiene su unit; un hallazgo nunca amplía la activa.

## Units de código

Una unit de código declara `visual: true|false`: si cambia lo que ve el usuario (pantallas, componentes, estilos,
textos), `true` y `assigned_role: "ui-ux"`; si sólo cambia lógica o pruebas, `false` y `developer`, aunque esté
en `config.ui.paths`. Sin `visual` se conserva la reserva por rutas. Declara esas rutas con `nilo ui:paths --path
PATRÓN`. Una unit ya creada cambia su clasificación con `nilo work:update` (`visual`, `assigned_role`).

`visual: false` exige un write-set sin señales visuales: estilos css/scss/sass/less, componentes jsx/tsx/vue/svelte,
html, imágenes svg/png/jpg/jpeg/webp/gif/avif/ico y textos en locales/i18n. `config.ui.visual_signals` amplía esas señales con patrones del proyecto (p. ej.
`["**/render/*.ts", "**/copy/*.json"]`). Un patrón de escritura que intersecta una señal también se rechaza
(`UI-VISUAL-MISMATCH`): precisa los archivos de lógica. El gate aplica la misma regla, incluidas las extensiones.
El auditor sigue juzgando si la clasificación corresponde al cambio real.

`kind: "code"` con el `code_unit` completo, sin `id`: `title`, `objective { outcome, non_goals[] }`,
`scope { read_paths[], write_paths[], forbidden_paths[], max_files_changed }`, `contract { inputs[], outputs[],
invariants[], edge_cases[] }`, `implementation_guidance { required[], forbidden[], references[] }` y
`acceptance { checks[], test_command }`. `test_command` prueba sólo lo que la unit cambia.

Con `visual: true` y riesgo `high`, `critical` o `l5`, declara además
`code_unit.acceptance.visual_evidence`, p. ej. `"artifacts/visual"`: el comando del proyecto deja ahí capturas,
consola y peticiones fallidas. La aceptación falla si falta el directorio o no contiene archivos. Nilo conserva
la evidencia y el auditor recibe sus rutas con ámbito de lectura `visual`; juzga lo que muestran contra los
criterios. Nilo no añade un navegador al proyecto. Sin herramienta capaz de producirla, el plan debe resolver
esa carencia antes de cerrar el trabajo visual de riesgo alto; no bajes el riesgo para evitarla.

`execution_profile`: `deterministic`, `ambiguity` (low|medium|high), `architecture_dependency` y `justification`.
Nilo deduce archivos, módulos y comando; tú declaras lo que exige juicio, con su justificación. Es rutina, y la hace un
modelo ligero, si toca como mucho 3 archivos de un módulo, su aceptación es un comando, la ambigüedad es baja y no depende
de arquitectura; cualquier otra señal sube el perfil. Corrige errores y `warnings` de `code:unit:validate` antes de delegar.

Nilo revisa cada unit contra el resto de su initiative al registrarla (`nilo plan:lint` la enseña entera):

- `acceptance-broad`: la aceptación corre desde la raíz sin nombrar el paquete de su write-set. Acótala.
- `acceptance-collision`: otra unit no ordenada se juzga con el mismo comando y escribe otra cosa; una puede fallar
  por lo que cambia la otra. Nilo no las lanza a la vez (la segunda espera `acceptance-overlap`).
- `acceptance-template`: el mismo comando en más de 3 units; di qué comprueba cada una.
- `missing-dependency`: lee lo que otra escribe sin depender de ella. Ordénalas con `depends_on`.

En `high`, `critical` y `l5` las tres que no son `template` rechazan el registro hasta corregirlas o justificarlas en
el `execution_profile`: `acceptance_isolated` (por qué su aceptación no lee lo de las demás) o `independent_of`
(`[{ unit, reason }]`). En `low` y `medium` avisan.

Un plan con alguna unit de riesgo `high`, `critical` o `l5`, o con más de 8 units abiertas
(`agent_runtime.plan_audit.min_units`), lo revisa un auditor antes de lanzar nada: `next` pide
`delegation:add --plan INITIATIVE --role auditor`. Tras un FAIL, corrige las units con sus hallazgos y pide otra.

### Reorganizar en vez de acumular

- `code_unit.intent` es `"change"` (por defecto) o `"refactor"`: una reorganización que conserva el
  comportamiento. Su aceptación corre en la base y en el candidato; si no pasa en la base, no puede probar que
  conserva nada (`REFACTOR-BASE-RED`). No mezcles en una unit cambio de estructura y de comportamiento.
- `max_files_changed` cuenta los archivos existentes que la unit cambia. Los nuevos dentro de su reserva se cuentan
  aparte (`files_created`): partir un archivo grande no agranda la unit. Hacer crecer uno por encima de
  `quality.structure.max_file_lines` sí pesa: es la señal `heavy-file` del perfil y la unit deja de ser rutina.
- Un archivo que acumula (tocado por muchas units, o grande y creciendo) lo abre `nilo inspect` como hallazgo de
  estructura. Una unit `change` que lo escribe se rechaza (`WORK-HOTSPOT-UNADDRESSED`) hasta que haga una de dos:
  depender (`depends_on`) de una unit `refactor` de su initiative cuyo `write_paths` lo cubra, o llevar
  `structure_decision` con el motivo, en al menos 12 caracteres, por el que no se reorganiza ahora. Lo decides tú,
  sin firma del propietario; la decisión queda en la unit.

### La arquitectura elegida

Si la app tiene contrato (`nilo architecture:show`), manda sobre la unit (guía `architecture`): cada archivo nuevo
cae en un lugar de su `placement` (`WORK-ARCHITECTURE-PLACEMENT` si no) y nadie fuera de su adopción o migración
escribe lo que protege (`WORK-ARCHITECTURE-PROTECTED`). Recoloca el archivo en el lugar de su tipo de código; si la
tarea de verdad no cabe, no fuerces el contrato: el cambio lo decide el propietario (`architecture:propose --change`).

El riesgo decide quién juzga cada unit: `high`, `critical` o `l5`, un auditor; las demás, su aceptación, que Nilo lanza
con cada entrega (a mano, `nilo code:block:accept`) sin esperar al resto del bloque. No subas el riesgo para tener auditor ni lo bajes para no tenerlo.

## Decidir

- Una escalación (requisito ambiguo, alcance, arquitectura) o una unit bloqueada la decides con motivo:
  `nilo decision:record --id UNIT --decision TEXT`. Si cambia lo que la unit entrega, enmienda el contrato con
  `nilo work:update`; si sólo lo decide el propietario, pregúntalo reteniendo sólo lo afectado.
- Registras al planificar la validación que falte (`quality:validation:add`), con el comando que el proyecto usa. Dale el
  `--scope` de lo que comprueba (la app o el paquete): al cerrar un bloque sólo corre si el bloque toca ese scope o algo de
  lo que depende; con `--scope .`, en todos. Si el proyecto se publica con Docker, también `nilo quality:container` (guía `deploy`).
