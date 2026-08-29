# Operación

## Contrato obligatorio de cada sesión de IA

Desde 1.8.0 toda sesión inicia como `orchestrator`. El agente ejecuta `session:start`, publica el
`HARNESS-READY` devuelto y delega las mutaciones a especialistas reales. Las delegaciones se registran con
`delegation:add` y `delegation:complete`. Si el proveedor no permite subagentes, debe reportar
`DELEGATION-BLOCKED`; cambiarse de sombrero dentro de la misma ejecución no cuenta como independencia.

Para UI/UX, `product-designer` entrega un contrato de diseño en una unit y `frontend-developer` implementa
en otra unit enlazada. Auditor y orchestrator conservan responsabilidades separadas.

Antes de buscar una skill se ejecuta `skills:list`. Si falta capacidad, `skill-curator` registra necesidad,
revisa fuente completa, scripts, dependencias, permisos y riesgos, y crea una propuesta con hash. La
instalación exige aprobación del propietario, no sobrescribe targets y genera receipt. `skills:doctor`
detecta fuentes modificadas y drift en mirrors de Claude/Codex.

El archivo principal del proveedor (`CLAUDE.md` o `AGENTS.md`) no es documentación decorativa: es el
punto de entrada al Harness. Antes de investigar, diseñar o editar, el agente debe resolver la raíz del
proyecto, ejecutar `context:build`, `knowledge:doctor`, `status` y `work:list`, leer completos los
documentos señalados por el contexto y publicar `HARNESS-READY` con proyecto, modo, unit, estado,
riesgo y conflictos. Si la confirmación no aparece, no se autoriza la primera edición.

Una mutación requiere unit activa, aceptación, write-set, pruebas y gates definidos, además de claim
cuando aplique. El agente no puede dejar la carga del Harness para el cierre ni afirmar que terminó si
faltan pruebas, evidencia, documentación, `generate`, `context:build`, `knowledge:doctor` o `validate`.

El enrutamiento documental es obligatorio:

- avance, decisiones de ejecución y evidencia pertenecen al Harness local del proyecto;
- conocimiento durable exclusivo del proyecto se propone con scope `PROJECT`;
- contratos compartidos por varios proyectos se proponen con scope `ECOSYSTEM` y requieren aprobación;
- material histórico o aún no verificado queda como `REFERENCE`;
- ante duda, el agente no promueve información al ecosistema por iniciativa propia.

Regenerar ambos adapters después de instalar o actualizar el Harness: `CLAUDE.md` para Claude y
`AGENTS.md` para Codex. Los adapters globales deben ser dinámicos para resolver el proyecto desde el
directorio de trabajo actual; los adapters locales fijan la raíz del proyecto.

Antes de montar en producción, crear backup o snapshot del repositorio, confirmar árbol Git y ejecutar
`init --dry-run`. El primer montaje queda en `observe`: la deuda previa no bloquea cambios nuevos.

Después del apply, ejecutar `doctor` y `validate`, revisar el diff y crear un commit independiente de
instalación. No activar work-items hasta que los comandos allowlisted de calidad sean reales.

Para un ecosistema, `knowledge:init --mode ecosystem` genera el primer reconocimiento automáticamente.
Repetir `knowledge:survey` cuando aparezcan servicios, migraciones o contratos nuevos y ejecutar
`knowledge:reconcile` antes de declarar completa la adopción. Un documento de autoridad fuera de
`.harness` hace fallar `knowledge:doctor`; debe importarse, reconciliarse y retirarse, no ignorarse.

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
