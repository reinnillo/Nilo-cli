# Guía: planificar

Planificas tú, con tu sesión (`--session-id`, que el hook completa): no hay planner. Léela al convertir un pedido en
units, al reescribir un árbol y al decidir una escalación.

## Antes de escribir

- Lee lo que el cambio toca: la initiative y su árbol (`nilo work:review`), las units con sus dependencias, el
  código y la memoria del proyecto. No fijes un write-set sin haber leído ese código.
- Stack, arquitectura o dependencias nuevas son del propietario: pregúntalas en el Human-Gate con alternativas
  reales y su coste, tu recomendada primero (guía `human-gate`). Una sola opción es una decisión disfrazada.
- Un servicio externo: registra su `external-service-contract` desde su código y cítalo en `external_contract_refs[]`.
- Una initiative resuelve un solo problema y se publica sola (guía `initiatives`).
- Si la unit necesita algo que tu proveedor no hace (una imagen, leer muchos documentos), decláralo en ella:
  `needs_external { capability, required, purpose }`. Nilo deja el permiso del proveedor que lo tiene en el
  Human-Gate, en el mismo lote, y `next` propone el run antes de delegarla (guía `external-agents`).

## El árbol

Toda unit vive en **Initiative → Phase → Block → Unit**; Nilo numera (`P-000/B-009/U-000`), tú no eliges números.
Cada unit con `nilo work:add --from UNIT.json`; reescribir el árbol es `nilo work:plan:write`; reubicar,
`nilo work:update` con `placement`. `--dry-run` valida sin escribir. Nada se edita a mano: redacta los ficheros en
`.Nilo/runtime/planning/`.

`UNIT.json`: `goal`, `kind`, `deliverable`, `assigned_role`, `placement { initiative, phase, block }` y, en código,
`code_unit` y `execution_profile`. Cada nivel es el número de un nodo existente (`"P-000"`) o uno nuevo: initiative
con `initiative_purpose` e `initiative_release`; fase `{ title, kind, deliverable, exit_criteria }`; bloque
`{ title, scope[] }`.

Cada fase espera a la anterior en `DONE` y admite un solo `kind`: `exploracion` (explorer, orchestrator),
`planeacion` (orchestrator), `diseno` (ui-ux, orchestrator), `desarrollo` (developer, ui-ux; `kind: "code"`),
`verificacion` (auditor, hack, debugger) y `entrega` (orchestrator); fuera de desarrollo, `general` con `report`.
Una unit del orchestrator la trabajas tú, sin delegarla.

- Una **unit es pequeña** si tiene un write-set explícito, `max_files_changed` acotado, una sola entrega verificable
  y sus dependencias nombradas; si no, pártela.
- Un **bloque es coherente** si sus units comparten etapa, resultado y dependencia de coordinación, y escriben
  dentro de su `scope`. Una cadena corta va en un bloque: dentro, la entrega cumple la dependencia.
- Cada deuda o follow-up tiene su unit; un hallazgo nunca amplía la activa.

## Units de código

Una unit de código cuyo resultado es lo que ve el usuario (pantallas, componentes, estilos) se asigna a `ui-ux` al
crearla; el resto, a `developer`. Si el proyecto no tiene `ui.paths`, decláralas (`nilo ui:paths --path PATRÓN`):
son lo que Nilo hace cumplir. Una unit ya creada se reasigna con `nilo work:update` (`assigned_role`).

`kind: "code"` con el `code_unit` completo, sin `id`: `title`, `objective { outcome, non_goals[] }`,
`scope { read_paths[], write_paths[], forbidden_paths[], max_files_changed }`, `contract { inputs[], outputs[],
invariants[], edge_cases[] }`, `implementation_guidance { required[], forbidden[], references[] }` y
`acceptance { checks[], test_command }`. `test_command` prueba sólo lo que la unit cambia.

`execution_profile`: `deterministic`, `ambiguity` (low|medium|high), `architecture_dependency` y `justification`.
Corrige errores y `warnings` de `code:unit:validate` antes de delegar.

El riesgo decide quién juzga el bloque: con una unit `high`, `critical` o `l5`, un auditor; si no, su aceptación
con tu sesión (`nilo code:block:accept`). No subas el riesgo para tener auditor ni lo bajes para no tenerlo.

## Decidir

- Una escalación (requisito ambiguo, alcance, arquitectura) o una unit bloqueada la decides con motivo:
  `nilo decision:record --id UNIT --decision TEXT`. Si cambia lo que la unit entrega, enmienda el contrato con
  `nilo work:update`; si sólo lo decide el propietario, pregúntalo reteniendo sólo lo afectado.
- Registras al planificar la validación que falte (`quality:validation:add`), con el comando que el proyecto usa.
