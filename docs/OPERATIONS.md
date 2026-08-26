# Operación

Antes de montar en producción, crear backup o snapshot del repositorio, confirmar árbol Git y ejecutar
`init --dry-run`. El primer montaje queda en `observe`: la deuda previa no bloquea cambios nuevos.

Después del apply, ejecutar `doctor` y `validate`, revisar el diff y crear un commit independiente de
instalación. No activar work-items hasta que los comandos allowlisted de calidad sean reales.

`project-harness validate` informa salud global. Un FAIL no amplía ni bloquea una unit candidata por sí
solo. Clasifique el hallazgo: `DIRECT-CANDIDATE` si rompe el diff o aceptación; `RELATED-FOLLOW-UP` si
otra unit debe resolverlo; `UNRELATED-EVIDENCE` si es realmente ajeno. Sólo el seguimiento relacionado
crea deuda y exige una unit destino existente con enlace bidireccional.

Para una evaluación L5, crear una unit `security-adversary` con superficies, rollback y `safe_test`.
Mantenerla en modo pasivo salvo autorización expresa del propietario. La autorización activa debe nombrar
objetivo, entorno, targets y vencimiento; su recibo se verifica al reclamar la unit y nunca autoriza fuera
de esos límites. Ante ausencia o caducidad, no ejecutar: registrar `BLOCKED`.

Los hallazgos del adversario no bloquean ni se corrigen bajo ese rol. Deben conservar evidencia mínima y
crear/enlazar una unit L5 `RELATED-FOLLOW-UP`. En una unit de mitigación, el orden es developer, auditor
PASS, retest de la misma prueba segura y orquestador.

Para validar, generar `quality:plan`, revisar su impact map y ejecutar `quality:run`. Developer y Auditor no
eligen omitir `required`. El Auditor puede añadir un ID recomendado/prohibido sólo con un JSON conforme a
`validation-justification.schema.json`. Si el coste estimado supera el presupuesto, aportar además una
justificación de presupuesto; el límite informa escalación y no fuerza aprobación.

El DAG corre nodos independientes en paralelo, serializa recursos mutables iguales y reutiliza un servicio
únicamente cuando las validaciones comparten la misma definición. Evidencia idéntica produce cache hit; un
cambio en superficie, configuración, entorno, fixture o dependencia obliga a ejecutar de nuevo.

Consultar históricos con `project-harness metrics`. Reservar `.harness/sessions/` exclusivamente para close
receipts; logs, capturas y artefactos viven bajo `.harness/runtime/evidence/`. `validate` reporta nombres o
schemas incorrectos de forma estructurada.

Para recuperar un proceso interrumpido, ejecutar `claims`, revisar `runtime/recovery`, regenerar
`CURRENT`/`HANDOFF` con `generate` y volver a validar. Nunca borrar manualmente un lock vivo.

Rollback: ejecutar primero `uninstall` sin `--apply`, revisar preservados y sólo entonces aplicar. Los
archivos modificados, receipts y runtime se conservan.
