# Expediente único de desarrollo desde `work/queue`

## Índice de seguimiento

| Fase | Unidades abiertas | Estado fuente | Progreso operativo |
| --- | ---: | --- | --- |
| `LEGACY-HARNESS-WORK-MIGRATION` | 1 | `AWAITING_ORCHESTRATOR: 1` | no iniciar hasta concluir las actualizaciones de Nilo |
| `NILO-PRODUCT-ARCHITECTURE-DOCUMENTATION` | 1 | `READY: 1` | documentación integral para desarrolladores humanos |
| `PHASE-CENTRIC-WORK-PLAN` | 4 | `READY: 4` | 1/5 cerrada; STORAGE-MIGRATION es la dependencia activa |
| `HUPGRADE-PHASE-DISTRIBUTION-BOUNDARY` | 1 | `BLOCKED: 1` | 0/1; no ejecutar sin desbloqueo |
| `UNASSIGNED` | 57 | `READY: 39`; `AWAITING_AUDIT: 10`; `AWAITING_ORCHESTRATOR: 4`; `BLOCKED: 3`; `IN_PROGRESS: 1` | clasificar y atender por estado |
| **Total** | **64** | **44 READY; 10 auditoría; 5 orquestación; 4 bloqueadas; 1 en progreso** | **8 cerradas fuera de esta cola** |

| Necesidad | Comando Unix desde la raíz de Nilo |
| --- | --- |
| Ver las fases | `rg -n '^## ' QUEUE-IMPLEMENTATION-TODO.md` |
| Localizar una unidad | `rg -n '^### ID-DE-LA-UNIDAD$' QUEUE-IMPLEMENTATION-TODO.md` |
| Abrir una unidad con contexto | `rg -n -A 14 '^### ID-DE-LA-UNIDAD$' QUEUE-IMPLEMENTATION-TODO.md` |
| Listar unidades READY | `rg -n 'Estado: `READY`' QUEUE-IMPLEMENTATION-TODO.md` |
| Ver bloqueos | `rg -n -B 1 -A 12 'Estado: `BLOCKED`' QUEUE-IMPLEMENTATION-TODO.md` |
| Ver riesgos críticos | `rg -n 'Riesgo: `critical`' QUEUE-IMPLEMENTATION-TODO.md` |
| Buscar una ruta, prueba o término | `rg -n -i 'texto-a-buscar' QUEUE-IMPLEMENTATION-TODO.md` |
| Confirmar el total de fichas | `rg -c '^### ' QUEUE-IMPLEMENTATION-TODO.md` |

Fuente: `C:\Users\reinn\OneDrive\Escritorio\work\queue`.

Este documento excluye las unidades `DONE`. Es la base de trabajo posterior:
cada entrada conserva el contrato persistido, el alcance permitido, las pruebas
y el siguiente paso que corresponde a su estado. Una unidad en auditoría,
orquestación o bloqueo no se trata como trabajo de implementación.

## NILO-PRODUCT-ARCHITECTURE-DOCUMENTATION

### NILO-PRODUCT-ARCHITECTURE-DOCUMENTATION-WRITE
- Estado: `READY` · Riesgo: `docs`
- Objetivo: Escribir una guía arquitectónica integral para que un desarrollador humano pueda entender, instalar, extender y operar Nilo antes de que el producto se publique como open source.
- Dependencias: (ninguno)
- Resultado esperado: `docs/ARCHITECTURE.md` explica el producto completo con enlaces verificables al código y distingue hechos actuales de decisiones futuras o historial.
- No objetivos: Reescribir changelog o releases históricos; Prometer compatibilidad pública que no exista; Documentar secretos, datos de runtime o instrucciones de despliegue no verificadas; Sustituir la referencia de API por prosa.
- Lectura: README.md; package.json; bin/nilo.mjs; src/**; templates/**; test/**; QUEUE-IMPLEMENTATION-TODO.md
- Escritura: docs/ARCHITECTURE.md; README.md
- Prohibido: .Nilo/runtime/**; .Nilo/work/**; package-lock.json; CHANGELOG.md; RELEASES.md
- Límite: 2 archivo(s)
- Implementación requerida: Explicar propósito y límites del producto; arquitectura de módulos y límites de dominio; ciclo de instalación, validación, upgrade y uninstall; modelo de trabajo initiative → phase → session → block → unit y layout de `.Nilo/work`; roles, claims, delegaciones, calidad, auditoría, evidencia y cierre; seguridad, aprobaciones y tratamiento de contenido no confiable; persistencia y vistas derivadas; CLI principal y flujo de contribución; rutas de extensión, contratos/schema y estrategia de pruebas; incluir un diagrama textual pequeño y enlaces relativos al código fuente de cada subsistema.
- No hacer: Llamar a initiative una phase ni invertir su jerarquía; usar `index.json` o `snapshot.json` como fuente de verdad; describir la migración `.harness` como automática; ocultar límites, decisiones pendientes o riesgos operativos.
- Aceptación: Un lector nuevo puede identificar qué hace Nilo, qué no hace, dónde vive cada dato, qué archivos son autoritativos, cómo una unit llega a DONE y dónde modificar cada subsistema; el modelo de trabajo usa initiative como espacio durable y phase como etapa; cada afirmación técnica relevante enlaza a código, schema, prueba o configuración verificable; README enlaza a la guía; no hay instrucciones activas contradictorias.
- Pruebas: Revisión de enlaces relativos y rutas citadas; `node --test test/install.test.mjs`; `git diff --check`
- Siguiente paso: Desarrollo documental: leer el producto completo, producir el documento y validar cada afirmación contra código y pruebas.

## LEGACY-HARNESS-WORK-MIGRATION

### LEGACY-HARNESS-WORK-MIGRATION-ORCHESTRATED
- Estado: `AWAITING_ORCHESTRATOR` · Riesgo: `critical`
- Objetivo: Migrar de forma explícitamente autorizada el único estado operativo necesario desde `.harness/work/**` hacia `.Nilo/work/**`, y retirar `.harness` sólo después de una verificación íntegra.
- Dependencias: PHASE-CENTRIC-REGRESSION-VALIDATION
- Resultado esperado: La instalación de Nilo no busca, copia ni migra automáticamente `.harness/work`; tras concluir las actualizaciones, el orchestrator recibe un prompt de migración y ejecuta un proceso con preview, validación y aprobación humana explícita.
- No objetivos: Migrar automáticamente durante install o upgrade; copiar otros contenidos de `.harness/**`; preservar `.harness` como compatibilidad; mezclar árboles incompatibles; recuperar historial no requerido.
- Lectura: `.harness/work/**`; `.Nilo/work/**`; `.Nilo/schema/work-plan.schema.json`; `.Nilo/schema/initiative-plan.schema.json`; `.Nilo/config.json`
- Escritura: `.Nilo/work/**`; `.harness/**`
- Límite: 20000 archivo(s)
- Implementación requerida: El prompt del orchestrator exige inventario y preview antes de escribir; validar schema, identidad, relaciones, unidades y hashes del árbol fuente; bloquear ante JSON inválido, IDs duplicados, phases o units ambiguas, rutas fuera de raíz, colisiones o contenido previo incompatible bajo `.Nilo/work`; mover sólo el árbol `work/**` válido; regenerar `index.json` y `snapshot.json` como vistas derivadas; verificar el árbol destino y sólo entonces eliminar `.harness` completo.
- No hacer: Ejecutar la migración como efecto colateral de install/upgrade; sobrescribir, fusionar o renombrar en silencio una colisión; borrar `.harness` antes de validar destino; usar `index.json` o `snapshot.json` como fuente de verdad; migrar configuración, prompts, runtime, secretos o archivos ajenos a `work/**`.
- Aceptación: Install y upgrade concluyen sin inspeccionar ni mutar `.harness`; el orchestrator no puede iniciar sin autorización explícita posterior a las actualizaciones; un source válido conserva phases, `initiative.json`, units, estados, dependencias y relaciones en `.Nilo/work`; una segunda ejecución es idempotente o se detiene como ya migrada sin mutar; cualquier fuente inválida o colisión falla antes de la primera escritura; `.harness` no existe sólo después de la verificación íntegra del destino.
- Pruebas: Fixtures aisladas para source válido, JSON inválido, ID duplicado, phase divergente, colisión de destino, ejecución repetida y eliminación final; `node --test test/migrations-2.test.mjs test/work-plan.test.mjs`; `git diff --check`
- Siguiente paso: Orquestación posterior a las actualizaciones: entregar al orchestrator el prompt de migración aprobado; no implementar ni ejecutar una migración automática.

## HUPGRADE-PHASE-DISTRIBUTION-BOUNDARY

### HUPGRADE-DISTRIBUTION-BOUNDARY-RELEASE-2.10.3
- Estado: `BLOCKED` · Riesgo: `critical`
- Objetivo: Retirar como obsoleta la propuesta de candidato local 2.10.3: v2.10.3 ya es un release histórico inmutable y el corte vigente aprobado es 3.0.0; esta unit no ejecuta ni publica nada.
- Dependencias: HUPGRADE-DISTRIBUTION-BOUNDARY-PATCH
- Lectura: .harness/docs/STATUS.md; .harness/work/**
- Escritura: (ninguno)
- Aceptación: La unit permanece BLOCKED y se identifica explícitamente como retirada/obsoleta; no se declara DONE.; No se crea candidato, tarball, checksum, tag, release ni publicación para 2.10.3.; Cualquier trabajo de release futuro se planifica contra el corte aprobado 3.0.0 en una unit separada.
- Pruebas: node ./bin/nilo.mjs work:list --project .; node ./bin/nilo.mjs work:definition-report --project .
- Siguiente paso: Bloqueada: investigar y resolver la causa explícita del bloqueo antes de desarrollar; no consumir reintentos ni forzar ejecución.

## PHASE-CENTRIC-WORK-PLAN

### PHASE-CENTRIC-CONSUMERS
- Estado: `READY` · Riesgo: `high`
- Objetivo: Revisar explícitamente cada consumidor del work-plan y actualizar sólo los que dependan del nivel initiative retirado
- Dependencias: PHASE-CENTRIC-STORAGE-MIGRATION
- Resultado esperado: CLI, validate, consumer-status e instalación consumen correctamente el modelo phase-centric, con cambio explícito sólo donde sea necesario.
- No objetivos: Rediseñar comandos no relacionados; Modificar persistencia o schemas; Cambiar el contrato público de consumer-status salvo lo exigido por la raíz phase
- Lectura: src/cli.mjs; src/validate.mjs; src/consumer-status.mjs; src/install.mjs; test/work-plan.test.mjs; test/install.test.mjs
- Escritura: src/cli.mjs; src/validate.mjs; src/consumer-status.mjs; src/install.mjs; test/work-plan.test.mjs; test/install.test.mjs
- Prohibido: src/work-plan.mjs; src/work-items.mjs; .harness/schema/**; .harness/work/**
- Límite: 6 archivo(s)
- Implementación requerida: Revisar los cuatro consumidores de forma explícita; Añadir evidencia de no-cambio cuando un consumidor ya sea compatible; Actualizar sólo dependencias reales del nivel initiative
- No hacer: Cambiar un consumidor por simetría sin necesidad verificada; Añadir fallback silencioso que oculte un plan inválido
- Referencias: src/cli.mjs; src/validate.mjs; src/consumer-status.mjs; src/install.mjs
- Aceptación: CLI lista y muestra phases sin requerir un contenedor initiative; validate comprueba manifiesto, folder e identidad de cada phase; consumer-status conserva resumen, progreso y bloqueos desde la raíz phase; install crea el layout phase-centric cuando aplica; Cada consumidor queda marcado como actualizado o como compatible sin cambio mediante evidencia verificable
- Prueba: node --test test/work-plan.test.mjs test/install.test.mjs
- Siguiente paso: Desarrollo: confirmar dependencias en DONE, leer el read-set y referencias, limitar cambios al write-set, ejecutar las pruebas declaradas y registrar evidencia.

### PHASE-CENTRIC-DOCUMENTATION
- Estado: `READY` · Riesgo: `medium`
- Objetivo: Alinear documentación activa y distribuida con el modelo nativo centrado en phases sin conservar instrucciones initiative-centric
- Dependencias: PHASE-CENTRIC-CONSUMERS
- Resultado esperado: La documentación describe work-plan.json como lista de phases y una carpeta autoritativa por phase.
- No objetivos: Reescribir historial o releases publicados; Documentar comportamiento no implementado; Modificar código o schemas
- Lectura: README.md; .harness/docs/README.md; .harness/docs/DEVELOPMENT_RULES.md; .harness/docs/STATUS.md; templates/docs/**; test/install.test.mjs
- Escritura: README.md; .harness/docs/README.md; .harness/docs/DEVELOPMENT_RULES.md; .harness/docs/STATUS.md; templates/docs/**; test/install.test.mjs
- Prohibido: src/**; .harness/schema/**; .harness/work/**; .harness/docs/RELEASES.md; .harness/docs/CHANGELOG.md
- Límite: 8 archivo(s)
- Implementación requerida: Distinguir referencias históricas de instrucciones activas; Actualizar ejemplos activos y templates instalables; Registrar el modelo vigente en STATUS
- No hacer: Reescribir changelog o releases históricos; Usar initiative como sinónimo activo de phase
- Referencias: .harness/docs/DEVELOPMENT_RULES.md; .harness/docs/STATUS.md
- Aceptación: La documentación activa define queue/<PHASE-ID>/initiative.json por phase; work-plan.json se describe como manifiesto de phases; No quedan instrucciones activas que exijan initiative como contenedor superior; Templates documentales y documentación instalada no divergen
- Prueba: node --test test/install.test.mjs
- Siguiente paso: Desarrollo: confirmar dependencias en DONE, leer el read-set y referencias, limitar cambios al write-set, ejecutar las pruebas declaradas y registrar evidencia.

### PHASE-CENTRIC-REGRESSION-VALIDATION
- Estado: `READY` · Riesgo: `critical`
- Objetivo: Certificar con regresiones directas la migración sin pérdida y la validación integral del modelo phase-centric
- Dependencias: PHASE-CENTRIC-DOCUMENTATION
- Resultado esperado: Fixtures y pruebas directas demuestran migración completa, round-trip estable, consumidores compatibles y validación fail-closed.
- No objetivos: Añadir comportamiento nuevo después de la implementación; Corregir deuda ajena; Ejecutar publicación o migración sobre proyectos reales
- Lectura: test/work-plan.test.mjs; test/migrations-2.test.mjs; test/install.test.mjs; test/fixtures/**; .harness/work/**
- Escritura: test/work-plan.test.mjs; test/migrations-2.test.mjs; test/install.test.mjs; test/fixtures/**
- Prohibido: src/**; .harness/schema/**; .harness/work/**; templates/**
- Límite: 8 archivo(s)
- Implementación requerida: Usar fixtures temporales aislados; Comparar antes y después sin depender sólo del conteo; Cubrir rutas válidas e inválidas de cada consumidor
- No hacer: Usar el workspace real como fixture mutable; Declarar migración sin verificar contenido y relaciones
- Referencias: test/work-plan.test.mjs; test/migrations-2.test.mjs; test/install.test.mjs
- Aceptación: Una fixture initiative-centric migra a folders por phase sin perder IDs, estados, dependencias ni units; La segunda migración no cambia el resultado; El round-trip phase-centric conserva el árbol; Manifest duplicado, folder faltante, ID divergente y cardinalidad inválida fallan explícitamente; CLI, validate, consumer-status e install quedan cubiertos por regresiones directas; Work-plan, index, unit-storage y migrations quedan cubiertos por regresiones directas del layout phase-centric
- Prueba: node --test test/work-plan.test.mjs test/migrations-2.test.mjs test/install.test.mjs
- Siguiente paso: Desarrollo: confirmar dependencias en DONE, leer el read-set y referencias, limitar cambios al write-set, ejecutar las pruebas declaradas y registrar evidencia.

### PHASE-CENTRIC-STORAGE-MIGRATION
- Estado: `READY` · Riesgo: `critical`
- Objetivo: Adaptar lectura, escritura, índice, almacenamiento de units y migración al contrato nativo centrado en phases
- Dependencias: PHASE-CENTRIC-CONTRACT
- Resultado esperado: La persistencia lee y escribe manifests de phases, ubica cada unit bajo su phase y migra el modelo anterior sin pérdida.
- No objetivos: Cambiar comandos consumidores; Modificar documentación
- Lectura: src/work-plan.mjs; src/work-items.mjs; src/unit-storage.mjs; src/paths.mjs; src/migrations.mjs; test/work-plan.test.mjs; test/migrations-2.test.mjs
- Escritura: src/work-plan.mjs; src/work-items.mjs; src/unit-storage.mjs; src/migrations.mjs; test/work-plan.test.mjs; test/migrations-2.test.mjs
- Prohibido: .harness/schema/**; .harness/work/**; templates/docs/**
- Límite: 5 archivo(s)
- Implementación requerida: Separar compatibilidad de lectura heredada de la escritura canónica; Fallar cerrado ante colisiones o pérdida potencial; Actualizar el índice y unit storage desde la phase propietaria
- No hacer: Sobrescribir silenciosamente un destino existente; Perder units no asignadas; Regenerar archivos curados desde el índice
- Referencias: src/work-plan.mjs; src/work-items.mjs; src/unit-storage.mjs; src/paths.mjs; src/migrations.mjs
- Aceptación: readWorkPlan devuelve phases desde folders directos de queue; writeWorkPlan persiste sólo el modelo phase-centric; Index y unit storage mantienen cada unit visible bajo su phase; La migración separa todas las phases heredadas sin pérdida y es idempotente; Colisiones o archivos faltantes producen errores explícitos antes de mutar; La evidencia valida que work-plan enumera phases, cada folder contiene una sola phase homónima, el índice registra su pertenencia y unit-storage resuelve la ruta nueva; src/paths.mjs queda revisado explícitamente; si exige cambio, la implementación se bloquea hasta ampliar el write-set en vez de modificarlo sin autorización
- Prueba: node --test test/work-plan.test.mjs test/migrations-2.test.mjs
- Siguiente paso: Desarrollo: confirmar dependencias en DONE, leer el read-set y referencias, limitar cambios al write-set, ejecutar las pruebas declaradas y registrar evidencia.

## UNASSIGNED

### CODE-CLI-INPUT-ISOLATION
- Estado: `READY` · Riesgo: `medium`
- Objetivo: Evitar que los ficheros JSON de entrada de la CLI code contaminen el diff y produzcan un FAIL de alcance espurio
- Dependencias: (ninguno)
- Lectura: src/**; test/**
- Escritura: src/cli.mjs; src/code-run.mjs; test/code-run.test.mjs
- Aceptación: Un fichero pasado por --unit --response --check-results o --diagnosis no cuenta como cambio del candidato en verifyDiffScope; npm test pasa sin regresion
- Pruebas: node --test test/code-run.test.mjs; npm test
- Siguiente paso: Desarrollo: confirmar dependencias en DONE, leer el read-set y referencias, limitar cambios al write-set, ejecutar las pruebas declaradas y registrar evidencia.

### CODE-GRANT-SCOPE-LOCAL-LANES
- Estado: `READY` · Riesgo: `high`
- Objetivo: Ligar la operacion ejecutada al alcance firmado tambien en los carriles locales que hoy retornan antes de comprobar el hash del grant
- Dependencias: (ninguno)
- Lectura: src/**; test/**
- Escritura: src/execution-policy.mjs; src/execution.mjs; test/security-boundary.test.mjs
- Aceptación: Queda documentado y probado que binario y argumentos ejecutados en unit-local-isolated y local-owner-approved-unisolated estan ligados a lo aprobado, o el propietario acepta explicitamente la limitacion; El recibo distingue que integridad sostiene cada carril; node --test pasa sin regresion
- Pruebas: node --test test/security-boundary.test.mjs; node --test
- Siguiente paso: Desarrollo: confirmar dependencias en DONE, leer el read-set y referencias, limitar cambios al write-set, ejecutar las pruebas declaradas y registrar evidencia.

### CODE-NPM-BINDING-VERIFY-ORDER
- Estado: `READY` · Riesgo: `high`
- Objetivo: Verificar el binding npm_cli antes del retorno temprano por executable_sha256 nulo en verifyExecutable
- Dependencias: (ninguno)
- Lectura: src/**; test/**
- Escritura: src/execution.mjs; test/security-boundary.test.mjs
- Aceptación: Una operacion con npm_cli presente y executable_sha256 nulo es rechazada antes de cualquier spawn; localInvocation no construye argv desde un npm_cli que no haya sido verificado; node --test pasa sin regresion
- Pruebas: node --test test/security-boundary.test.mjs; node --test
- Siguiente paso: Desarrollo: confirmar dependencias en DONE, leer el read-set y referencias, limitar cambios al write-set, ejecutar las pruebas declaradas y registrar evidencia.

### CODE-RUN-AUDIT-INTEGRITY
- Estado: `AWAITING_AUDIT` · Riesgo: `high`
- Objetivo: Cerrar la ventana de concurrencia de auditRound y la fuga de credenciales en Authorization con esquema distinto de Bearer
- Dependencias: (ninguno)
- Lectura: src/**; test/**
- Escritura: src/code-run.mjs; test/code-run.test.mjs
- Aceptación: auditRound rechaza con CODE-RUN-ROUND-MOVED si la ronda resuelta dentro del lock no es la misma sobre la que se calculo el veredicto; redactSecrets no deja pasar la credencial en Authorization con esquema Basic, Token, ApiKey o Digest; npm test pasa sin regresion sobre la linea base de 241
- Pruebas: node --test test/code-run.test.mjs; npm test
- Siguiente paso: Auditoría: no implementar; validar candidato, evidencia y pruebas declaradas con un auditor independiente.

### CODE-RUN-PERSISTED-UNIT-ONLY
- Estado: `READY` · Riesgo: `high`
- Objetivo: Forzar code run desde units persistidas.
- Dependencias: (ninguno)
- Resultado esperado: Todo flujo de código inicia solo desde work-items kind code con code_unit validado y persistido.
- No objetivos: No migrar automáticamente units legacy.
- Lectura: src/code-run.mjs; src/cli.mjs; src/work-items.mjs; test/**
- Escritura: src/code-run.mjs; src/cli.mjs; test/**
- Prohibido: src/code-unit.mjs
- Límite: 3 archivo(s)
- Implementación requerida: Cargar el work-item por ID; Rechazar el parámetro legacy --unit
- No hacer: Fallback a JSON externo; Migración silenciosa
- Referencias: src/work-items.mjs
- Aceptación: code:run:start rechaza rutas externas; Solo kind code con code_unit válido inicia un run; Errores identifican el bloqueo
- Prueba: node --test test/code-run.test.mjs
- Siguiente paso: Desarrollo: confirmar dependencias en DONE, leer el read-set y referencias, limitar cambios al write-set, ejecutar las pruebas declaradas y registrar evidencia.

### CODE-UNIT-GLOB-HARDENING
- Estado: `READY` · Riesgo: `medium`
- Objetivo: Endurecer pathMatchesPattern y la guarda WHOLE_REPOSITORY para los bordes que hoy fallan cerrados
- Dependencias: (ninguno)
- Lectura: src/**; test/**
- Escritura: src/code-unit.mjs; test/code-unit.test.mjs
- Aceptación: a/**/**/b casa con a/b y un patron terminado en barra nombra el contenido del directorio; WHOLE_REPOSITORY se decide por prueba semantica y no por lista literal, de modo que */** se rechaza; npm test pasa sin regresion y ninguna asercion existente de pathMatchesPattern cambia de resultado
- Pruebas: node --test test/code-unit.test.mjs; npm test
- Siguiente paso: Desarrollo: confirmar dependencias en DONE, leer el read-set y referencias, limitar cambios al write-set, ejecutar las pruebas declaradas y registrar evidencia.

### CODE-UNIT-PLANNER-CONTRACT
- Estado: `READY` · Riesgo: `critical`
- Objetivo: Exigir que el planner cree y persista units de código con contrato estructurado completo, y rechazar antes de persistir cualquier unit de código inválida o ambigua.
- Dependencias: (ninguno)
- Lectura: .harness/prompts/planner.md; .harness/schema; src/cli.mjs; src/code-unit.mjs; src/work-items.mjs; test
- Escritura: .harness/prompts/planner.md; .harness/schema; src/cli.mjs; src/work-items.mjs; test
- Aceptación: Toda nueva unit de código persiste id, title, objective, scope, contract, implementation_guidance y acceptance con la forma validada; La CLI rechaza antes de escribir una unit de código ausente, inválida o ambigua con CODE-UNIT-INVALID y errores concretos; El planner recibe un contrato explícito que le exige usar el modelo validado al crear units de código; Las units no-code existentes conservan compatibilidad
- Pruebas: node --test test/code-unit.test.mjs; node --test test/work-items.test.mjs; npm test
- Siguiente paso: Desarrollo: confirmar dependencias en DONE, leer el read-set y referencias, limitar cambios al write-set, ejecutar las pruebas declaradas y registrar evidencia.

### CODE-UNIT-PLANNER-CONTRACT-DISTRIBUTION
- Estado: `READY` · Riesgo: `critical`
- Objetivo: Distribuir el contrato de units de código.
- Dependencias: (ninguno)
- Resultado esperado: Las instalaciones nuevas y actualizadas reciben el schema que valida code_unit.
- No objetivos: No cambiar la semántica del validador de code_unit.
- Lectura: templates/harness/work-item.schema.json; .harness/schema/work-item.schema.json; src/install.mjs; src/migrations.mjs; test/**
- Escritura: templates/harness/work-item.schema.json; test/**
- Prohibido: src/code-unit.mjs
- Límite: 2 archivo(s)
- Implementación requerida: Mantener la plantilla semánticamente alineada con el schema instalado; Añadir prueba de instalación
- No hacer: Cambiar el validador de code_unit; Modificar units ajenas
- Referencias: src/install.mjs; src/migrations.mjs
- Aceptación: Una instalación nueva recibe el schema con kind y code_unit estructurado; La migración o upgrade no elimina la validación instalada
- Prueba: node --test test/install.test.mjs
- Siguiente paso: Desarrollo: confirmar dependencias en DONE, leer el read-set y referencias, limitar cambios al write-set, ejecutar las pruebas declaradas y registrar evidencia.

### CODE-UNIT-SCHEMA-DISTRIBUTION
- Estado: `READY` · Riesgo: `critical`
- Objetivo: Distribuir el schema referenciado de code units.
- Dependencias: (ninguno)
- Resultado esperado: Una instalación nueva recibe y resuelve code-unit.schema.json.
- No objetivos: No cambiar la forma del contrato.
- Lectura: .harness/schema/code-unit.schema.json; templates/harness/**; src/install.mjs; test/**
- Escritura: templates/harness/code-unit.schema.json; src/install.mjs; test/**
- Prohibido: src/code-unit.mjs
- Límite: 3 archivo(s)
- Implementación requerida: Copiar el schema sin debilitarlo; Probar instalación nueva
- No hacer: Modificar validación semántica
- Referencias: src/install.mjs
- Aceptación: La instalación crea code-unit.schema.json; El $ref de work-item.schema.json resuelve localmente
- Prueba: node --test test/install.test.mjs
- Siguiente paso: Desarrollo: confirmar dependencias en DONE, leer el read-set y referencias, limitar cambios al write-set, ejecutar las pruebas declaradas y registrar evidencia.

### CODE-WINDOWS-CMD-EXECUTION
- Estado: `BLOCKED` · Riesgo: `high`
- Objetivo: Permitir que la ejecucion gobernada lance npm en Windows sin shell y sin spawn EINVAL
- Dependencias: (ninguno)
- Lectura: src/**; test/**
- Escritura: src/execution.mjs; src/execution-policy.mjs; test/runtime.test.mjs; test/security-boundary.test.mjs
- Aceptación: npm test se ejecuta por el carril gobernado en Windows sin shell y sin spawn EINVAL; El binding firma el ejecutable Node y el npm-cli.js exactos; no interpreta cmd arbitrario; Linux y los ejecutables nativos conservan su comportamiento; node --test pasa sin regresion
- Pruebas: node --test test/security-boundary.test.mjs; node --test test/runtime.test.mjs; node --test
- Siguiente paso: Bloqueada: investigar y resolver la causa explícita del bloqueo antes de desarrollar; no consumir reintentos ni forzar ejecución.

### CONSOLIDATE-ACTIVE-REINNILLO-INSTRUCTIONS
- Estado: `READY` · Riesgo: `critical`
- Objetivo: Instalar Harness donde falte, consolidar instrucciones activas de raíz y retirar sólo los archivos redundantes tras importación verificada
- Dependencias: (ninguno)
- Lectura: remote/ssh.reinnillo.com/home/alex/**
- Escritura: remote/ssh.reinnillo.com/home/alex/**/.harness/**; remote/ssh.reinnillo.com/home/alex/**/AGENTS.md; remote/ssh.reinnillo.com/home/alex/**/CLAUDE.md
- Aceptación: Cada proyecto activo tiene Harness instalado antes de consolidar; Cada archivo eliminado cuenta con copia/importación verificable en Harness
- Pruebas: project-harness doctor --project .
- Siguiente paso: Desarrollo: confirmar dependencias en DONE, leer el read-set y referencias, limitar cambios al write-set, ejecutar las pruebas declaradas y registrar evidencia.

### CONSOLIDATE-REINNILLO-INSTRUCTIONS
- Estado: `READY` · Riesgo: `critical`
- Objetivo: Inventariar instrucciones externas en /home/alex, conservar conocimiento relevante en Harness y eliminar sólo archivos redundantes confirmados
- Dependencias: (ninguno)
- Lectura: remote/ssh.reinnillo.com/home/alex/**
- Escritura: remote/ssh.reinnillo.com/home/alex/**/.harness/**
- Aceptación: Se inventarían AGENTS.md, CLAUDE.md y archivos de instrucciones sin borrar durante descubrimiento; La eliminación posterior sólo afecta una lista exacta revisada
- Pruebas: find /home/alex -type f
- Siguiente paso: Desarrollo: confirmar dependencias en DONE, leer el read-set y referencias, limitar cambios al write-set, ejecutar las pruebas declaradas y registrar evidencia.

### CONSUMER-FLOW-ALIGNMENT
- Estado: `IN_PROGRESS` · Riesgo: `critical`
- Objetivo: Alinear el flujo único de código para consumidores.
- Dependencias: (ninguno)
- Resultado esperado: Instalaciones nuevas y upgrades aplican el mismo flujo persistido, con roles y scopes exigibles.
- No objetivos: Actualizar consumidores existentes.
- Lectura: src/**; templates/**; .harness/docs/**; test/**
- Escritura: src/**; templates/**; .harness/docs/**; test/**
- Prohibido: package.json
- Límite: 14 archivo(s)
- Implementación requerida: Corregir cada hallazgo de auditoría; Añadir regresiones
- No hacer: Fallback legacy silencioso; Exponer secretos
- Referencias: src/code-run.mjs; src/migrations.mjs
- Aceptación: Nuevas instalaciones y upgrades reciben schemas y prompts alineados; El flujo código rechaza legacy, scope o rol inválido; Documentación no sugiere --unit externo
- Prueba: node --test test/code-run.test.mjs
- Siguiente paso: Recuperación: revisar claim, handoff y evidencia existente antes de continuar; no iniciar una segunda implementación.

### DELETE-MERGED-PATCH-BRANCH
- Estado: `READY` · Riesgo: `medium`
- Objetivo: Eliminar la rama patch 2.0.2 ya integrada en main, local y remota
- Dependencias: (ninguno)
- Lectura: .git/**
- Escritura: .git/**
- Aceptación: Sólo se elimina fix/patch-2.0.2-docker-quality-and-version tras confirmar integración
- Pruebas: git branch --merged main
- Siguiente paso: Desarrollo: confirmar dependencias en DONE, leer el read-set y referencias, limitar cambios al write-set, ejecutar las pruebas declaradas y registrar evidencia.

### DEPLOY-2.0.2-SERVER
- Estado: `AWAITING_AUDIT` · Riesgo: `high`
- Objetivo: Actualizar el launcher Project Harness del usuario alex en ssh.reinnillo.com desde el checkout 8dbf01b
- Dependencias: (ninguno)
- Lectura: remote/ssh.reinnillo.com/home/alex/.local/lib/node_modules/portable-project-harness/**; remote/ssh.reinnillo.com/home/alex/HARNESS/**
- Escritura: remote/ssh.reinnillo.com/home/alex/.local/bin/project-harness; remote/ssh.reinnillo.com/home/alex/.local/lib/node_modules/portable-project-harness/**
- Aceptación: El launcher /home/alex/.local/bin/project-harness reporta Project Harness 2.0.2; La ayuda del launcher corresponde a Project Harness 2.0.2
- Pruebas: /home/alex/.local/bin/project-harness --version; /home/alex/.local/bin/project-harness --help
- Siguiente paso: Auditoría: no implementar; validar candidato, evidencia y pruebas declaradas con un auditor independiente.

### DISCOVER-RRHH-ITRESOLVE
- Estado: `READY` · Riesgo: `medium`
- Objetivo: Localizar el checkout RRHH en itresolve y verificar su estado Git y versión de Project Harness sin modificar el servidor
- Dependencias: (ninguno)
- Lectura: remote/itresolve/**
- Escritura: (ninguno)
- Aceptación: Se identifica la ruta absoluta del checkout RRHH; Se reportan rama, HEAD, remoto y estado Git sin modificar archivos; Se reporta la versión global y la versión disponible en el proyecto, sin aplicar upgrade
- Pruebas: git status --short --branch; git rev-parse HEAD; project-harness --version
- Siguiente paso: Desarrollo: confirmar dependencias en DONE, leer el read-set y referencias, limitar cambios al write-set, ejecutar las pruebas declaradas y registrar evidencia.

### DOC-PRIVATE-ORG-UPDATES
- Estado: `READY` · Riesgo: `medium`
- Objetivo: Actualizar documentación canónica de instalación y actualización para organizaciones privadas de GitHub
- Dependencias: (ninguno)
- Lectura: .harness/docs/README.md; README.md
- Escritura: .harness/docs/README.md; README.md
- Aceptación: La guía explica organización, membresía, token por usuario y actualización desde release privado
- Pruebas: git diff --check
- Siguiente paso: Desarrollo: confirmar dependencias en DONE, leer el read-set y referencias, limitar cambios al write-set, ejecutar las pruebas declaradas y registrar evidencia.

### DOCUMENT-PRIVATE-RELEASE-UPDATES
- Estado: `READY` · Riesgo: `medium`
- Objetivo: Documentar en README el proceso de punta a punta para instalar y actualizar Harness privado con token de solo lectura
- Dependencias: (ninguno)
- Lectura: README.md
- Escritura: README.md
- Aceptación: README explica acceso GitHub, descarga release, instalación global y upgrade por proyecto sin exponer tokens
- Pruebas: git diff --check
- Siguiente paso: Desarrollo: confirmar dependencias en DONE, leer el read-set y referencias, limitar cambios al write-set, ejecutar las pruebas declaradas y registrar evidencia.

### GH-FEEDBACK-TRIAGE
- Estado: `READY` · Riesgo: `low`
- Objetivo: Inventariar y clasificar el feedback abierto de GitHub en reinnillo-labs/HARNESS; vincular cada item a una unit existente o proponer una nueva sin implementar producto.
- Dependencias: (ninguno)
- Lectura: .harness/**
- Escritura: (ninguno)
- Aceptación: (ninguno)
- Pruebas: (ninguno)
- Siguiente paso: Desarrollo: confirmar dependencias en DONE, leer el read-set y referencias, limitar cambios al write-set, ejecutar las pruebas declaradas y registrar evidencia.

### GLOBAL-INITIATIVES-MIGRATION
- Estado: `READY` · Riesgo: `critical`
- Objetivo: Convertir iniciativas en una migración global versionada e idempotente del Harness, no una operación local por proyecto
- Dependencias: (ninguno)
- Lectura: src/**; templates/**; test/**
- Escritura: .harness/schema/**; README.md; src/**; templates/**; test/**
- Aceptación: upgrade --apply genera workspace de iniciativas desde snapshot estable sin crear units de control; La migración es verificable, idempotente y reversible
- Pruebas: npm test; git diff --check
- Siguiente paso: Desarrollo: confirmar dependencias en DONE, leer el read-set y referencias, limitar cambios al write-set, ejecutar las pruebas declaradas y registrar evidencia.

### HARNESS-PASSIVE-SECURITY-REVIEW
- Estado: `READY` · Riesgo: `medium`
- Objetivo: Evaluar seguridad operativa, roles, memoria, skills y observabilidad mediante lectura local sin implementar cambios
- Dependencias: (ninguno)
- Lectura: .harness/**; src/**; test/**
- Escritura: (ninguno)
- Aceptación: Hallazgos con rutas y limites de evidencia; propuesta priorizada sin ejecucion externa ni cambios de producto
- Pruebas: Revision estatica de codigo y contratos
- Siguiente paso: Desarrollo: confirmar dependencias en DONE, leer el read-set y referencias, limitar cambios al write-set, ejecutar las pruebas declaradas y registrar evidencia.

### HIERARCHICAL-WORK-PLAN
- Estado: `READY` · Riesgo: `high`
- Objetivo: Añadir plan de trabajo JSON jerárquico con fases, sesiones, bloques y units; cada nivel con título y estado derivado
- Dependencias: (ninguno)
- Lectura: src/**; templates/**; test/**
- Escritura: .harness/schema/**; src/**; templates/**; test/**
- Aceptación: Cada nivel tiene id, title y status; Estados padre se derivan de hijos sin perder compatibilidad con units existentes
- Pruebas: npm test; git diff --check
- Siguiente paso: Desarrollo: confirmar dependencias en DONE, leer el read-set y referencias, limitar cambios al write-set, ejecutar las pruebas declaradas y registrar evidencia.

### HUPGRADE-AUDITOR-CLAIM-BINDING-PLAN
- Estado: `AWAITING_ORCHESTRATOR` · Riesgo: `critical`
- Objetivo: Planificar una corrección crítica y acotada para permitir claim y cierre independiente de auditor en units asignadas a developer, sin debilitar identidad, delegación o autorización.
- Dependencias: (ninguno)
- Lectura: .harness/work/**; src/claims.mjs; src/code-run.mjs; test/**
- Escritura: .harness/work/**
- Aceptación: La unit resultante restringe el cambio a la semántica de claim/roles y a pruebas directas.; La corrección conserva la prohibición de que un developer se audite a sí mismo.
- Pruebas: node ./bin/nilo.mjs work:definition-report --project .; node --test test/code-run.test.mjs
- Siguiente paso: Decisión de orquestación: revisar propuesta/evidencia y resolver el gate; no ampliar el alcance ni escribir producto.

### HUPGRADE-AUDITOR-CLAIM-BINDING-SCOPE-PLAN
- Estado: `AWAITING_ORCHESTRATOR` · Riesgo: `critical`
- Objetivo: Ampliar de forma mínima la unit HUPGRADE-AUDITOR-CLAIM-BINDING para corregir también el vínculo de claim e identidad en code-run, tras evidencia de que su contrato actual permitiría autoauditoría.
- Dependencias: (ninguno)
- Lectura: .harness/work/**; src/code-run.mjs; test/code-run.test.mjs
- Escritura: .harness/work/**
- Aceptación: La unit de corrección incluye code-run y pruebas sólo si preserva el cierre fail-closed.; La ampliación elimina la ruta de autoauditoría demostrada.
- Pruebas: node ./bin/nilo.mjs work:definition-report --project .; node --test test/claims.test.mjs test/code-run.test.mjs
- Siguiente paso: Decisión de orquestación: revisar propuesta/evidencia y resolver el gate; no ampliar el alcance ni escribir producto.

### HUPGRADE-OPERATIVE-CONFIG-NILO-PLAN
- Estado: `READY` · Riesgo: `high`
- Objetivo: Definir y persistir la unit mínima para migrar referencias operativas de marca en .harness a Nilo y retirar honestamente el candidato histórico 2.10.3 del plan, sin modificar configuración operativa ni producto.
- Dependencias: HUPGRADE-BRAND-MIGRATION
- Lectura: .harness/**
- Escritura: .harness/work/**
- Aceptación: La unit resultante tiene write_set mínimo, contrato, aceptación y pruebas para configuración operativa Nilo.; El plan clasifica 2.10.3 como obsoleto sin simular que se publicó un nuevo candidato.
- Pruebas: node ./bin/nilo.mjs work:list --project .; node ./bin/nilo.mjs work:definition-report --project .
- Siguiente paso: Desarrollo: confirmar dependencias en DONE, leer el read-set y referencias, limitar cambios al write-set, ejecutar las pruebas declaradas y registrar evidencia.

### HUPGRADE-OPERATIVE-CONFIG-NILO-PLAN-2
- Estado: `AWAITING_ORCHESTRATOR` · Riesgo: `high`
- Objetivo: Planificar una unit independiente para migrar referencias operativas activas de marca en .harness a Nilo y retirar honestamente el candidato histórico 2.10.3, sin implementar configuración ni producto.
- Dependencias: (ninguno)
- Lectura: .harness/**
- Escritura: .harness/work/**
- Aceptación: La unit resultante tiene write_set mínimo, contrato, aceptación y pruebas para configuración operativa Nilo.; El plan clasifica 2.10.3 como obsoleto sin simular un candidato nuevo.
- Pruebas: node ./bin/nilo.mjs work:list --project .; node ./bin/nilo.mjs work:definition-report --project .
- Siguiente paso: Decisión de orquestación: revisar propuesta/evidencia y resolver el gate; no ampliar el alcance ni escribir producto.

### INITIATIVE-WORKSPACE-STRUCTURE
- Estado: `READY` · Riesgo: `high`
- Objetivo: Reemplazar el índice jerárquico plano por workspace de iniciativas con Markdown estructurado, índice JSON y relaciones entre units
- Dependencias: (ninguno)
- Lectura: .harness/schema/**; src/**; templates/**; test/**
- Escritura: .harness/schema/**; README.md; src/**; templates/**; test/**
- Aceptación: Cada iniciativa usa carpeta, initiative.md y units/*.md con frontmatter estructurado; index.json permite consultar relaciones, dependencias y estado sin escanear Markdown; Units legacy se migran o permanecen visibles sin pérdida
- Pruebas: npm test; git diff --check
- Siguiente paso: Desarrollo: confirmar dependencias en DONE, leer el read-set y referencias, limitar cambios al write-set, ejecutar las pruebas declaradas y registrar evidencia.

### PATCH-2.0.1
- Estado: `BLOCKED` · Riesgo: `critical`
- Objetivo: Publicar Project Harness 2.0.1 corrigiendo replay de aprobaciones, containment de rollback, límites de storage y deadlock de roles de auditoría
- Dependencias: (ninguno)
- Lectura: .harness/**; src/**; templates/**; test/**
- Escritura: .harness/**; README.md; package.json; src/**; templates/**; test/**
- Aceptación: Una aprobación queda reservada antes de ejecutar y nunca puede reusarse tras resultado incierto; Rollback sólo puede leer backups y escribir targets contenidos en autoridades permitidas; Storage limita registros, proyectos, directorios, bytes y tiempo por ejecución con backpressure trazable; assigned_role no bloquea auditor, security retest u orchestrator en sus fases; Version, tag, tarball, checksum y documentación publican 2.0.1 sin sobrescribir 2.0.0
- Pruebas: npm test; npm pack --dry-run; git diff --check
- Siguiente paso: Bloqueada: investigar y resolver la causa explícita del bloqueo antes de desarrollar; no consumir reintentos ni forzar ejecución.

### PATCH-2.0.2
- Estado: `AWAITING_AUDIT` · Riesgo: `critical`
- Objetivo: Certificar ejecuciones de calidad con runner Docker opcional que demuestre red denegada y corregir el binding claim/aprobación y receipts audit FAIL
- Dependencias: (ninguno)
- Lectura: .harness/config.json; .harness/schema; src/agents.mjs; src/audit.mjs; src/cli.mjs; src/execution.mjs; src/findings.mjs; src/install.mjs; src/migrations.mjs; src/quality-executor.mjs
- Escritura: .harness/config.json; .harness/docs; .harness/manifest.json; .harness/work/queue/PATCH-2.0.2.json; .harness/schema; README.md; src/agents.mjs; src/audit.mjs; src/cli.mjs; src/execution.mjs; src/findings.mjs; src/install.mjs; src/migrations.mjs; src/quality-executor.mjs; src/storage.mjs; src/validate.mjs; src/version.mjs; package.json; templates; test
- Aceptación: Docker es un runner opcional, explícitamente configurado y su ausencia mantiene ejecución fail-closed; Las operaciones de red deny se ejecutan sin shell, con --network none y un recibo que prueba el runner e imagen fijados; Los metadatos runtime generados por claim no invalidan una aprobación del mismo commit candidato, sin excluir cambios de producto; Un audit FAIL o BLOCKED emite recibo verificable con evidencia de Quality Run fallido; un audit PASS sigue exigiendo Quality Run PASS; Configuración, schema, CLI, migración idempotente, manifest, plantillas, documentación y pruebas se mantienen coherentes; La versión 2.0.2, tag, tarball, checksum y documentación se publican sólo tras Quality Plan, aprobación y auditoría PASS
- Pruebas: npm test; npm pack --dry-run; git diff --check; node --test test/security-boundary.test.mjs; project-harness upgrade --project .; project-harness upgrade --project . --apply; project-harness upgrade:verify --backup <backup>
- Siguiente paso: Auditoría: no implementar; validar candidato, evidencia y pruebas declaradas con un auditor independiente.

### PLAN-NEXT-HARNESS-UPGRADE
- Estado: `AWAITING_ORCHESTRATOR` · Riesgo: `high`
- Objetivo: Definir las units y fases para la evolución de marca, instalación asistida, observabilidad web y consola local del Harness; sin implementar ni publicar producto.
- Dependencias: (ninguno)
- Lectura: .harness/**
- Escritura: .harness/work/**
- Aceptación: Cada necesidad del propietario se traduce en units pequeñas con dependencia, rol, alcance, aceptación y prueba.; El plan usa fases explícitas y no autoriza implementación ni publicación.
- Pruebas: node ./bin/project-harness.mjs work:list
- Siguiente paso: Decisión de orquestación: revisar propuesta/evidencia y resolver el gate; no ampliar el alcance ni escribir producto.

### PRESERVE-AND-REFRESH-VARIAQR-HARNESS
- Estado: `READY` · Riesgo: `critical`
- Objetivo: Preservar íntegramente el trabajo existente de variaqr y actualizar completamente su Harness con el launcher actualizado
- Dependencias: (ninguno)
- Lectura: remote/ssh.reinnillo.com/home/alex/products/variaqr/**
- Escritura: remote/ssh.reinnillo.com/home/alex/products/variaqr/.git/**; remote/ssh.reinnillo.com/home/alex/products/variaqr/.harness/**
- Aceptación: Todos los commits y cambios existentes quedan preservados por una referencia de respaldo antes de actualizar; Harness queda actualizado, validado y publicado sin sobrescribir historial
- Pruebas: git status --short --branch; project-harness upgrade --project . --apply; project-harness validate --project .; git diff --check
- Siguiente paso: Desarrollo: confirmar dependencias en DONE, leer el read-set y referencias, limitar cambios al write-set, ejecutar las pruebas declaradas y registrar evidencia.

### PUBLISH-AUDIT-VARIAQR-HARNESS
- Estado: `READY` · Riesgo: `critical`
- Objetivo: Comitear y pushear las actualizaciones verificadas de Project Harness en audit y variaqr
- Dependencias: (ninguno)
- Lectura: remote/ssh.reinnillo.com/home/alex/products/audit/**; remote/ssh.reinnillo.com/home/alex/products/variaqr/**
- Escritura: remote/ssh.reinnillo.com/home/alex/products/audit/**; remote/ssh.reinnillo.com/home/alex/products/variaqr/**
- Aceptación: Sólo se incluyen cambios de Harness previamente verificados; Cada commit queda empujado al remoto configurado sin sobrescribir historial
- Pruebas: git diff --check; git status --short --branch
- Siguiente paso: Desarrollo: confirmar dependencias en DONE, leer el read-set y referencias, limitar cambios al write-set, ejecutar las pruebas declaradas y registrar evidencia.

### REFRESH-AUDIT-HARNESS-REINNILLO
- Estado: `READY` · Riesgo: `high`
- Objetivo: Reaplicar la actualización de Harness en audit con el launcher global actualizado, validarla y publicar sólo los cambios de Harness
- Dependencias: (ninguno)
- Lectura: remote/ssh.reinnillo.com/home/alex/products/audit/**
- Escritura: remote/ssh.reinnillo.com/home/alex/products/audit/.harness/**
- Aceptación: Cambios previos se preservan y sólo .harness se confirma/pushea; Upgrade y validate pasan en audit
- Pruebas: project-harness upgrade --project . --apply; project-harness validate --project .; git diff --check
- Siguiente paso: Desarrollo: confirmar dependencias en DONE, leer el read-set y referencias, limitar cambios al write-set, ejecutar las pruebas declaradas y registrar evidencia.

### REFRESH-REINNILLO-GLOBAL-HARNESS
- Estado: `READY` · Riesgo: `high`
- Objetivo: Actualizar el checkout y launcher global de Project Harness en ssh.reinnillo.com al main que incluye ejecución sin gate de runner
- Dependencias: (ninguno)
- Lectura: remote/ssh.reinnillo.com/home/alex/.local/**; remote/ssh.reinnillo.com/home/alex/HARNESS/**
- Escritura: remote/ssh.reinnillo.com/home/alex/.local/bin/project-harness; remote/ssh.reinnillo.com/home/alex/.local/lib/node_modules/portable-project-harness/**; remote/ssh.reinnillo.com/home/alex/HARNESS/**
- Aceptación: El checkout remoto queda en origin/main mediante fast-forward sin sobrescribir cambios; El launcher global ejecuta el código actualizado
- Pruebas: /home/alex/.local/bin/project-harness --version; /home/alex/.local/bin/project-harness --help
- Siguiente paso: Desarrollo: confirmar dependencias en DONE, leer el read-set y referencias, limitar cambios al write-set, ejecutar las pruebas declaradas y registrar evidencia.

### REGISTER-SSH-ITRESOLVE
- Estado: `AWAITING_AUDIT` · Riesgo: `medium`
- Objetivo: Registrar el conector SSH itresolve para el descubrimiento y actualización autorizados de RRHH
- Dependencias: (ninguno)
- Lectura: .harness/connectors/**
- Escritura: .harness/connectors/**
- Aceptación: El descriptor identifica itresolve:22 y limita las operaciones a descubrimiento y actualización aprobados
- Pruebas: project-harness connectors:doctor
- Siguiente paso: Auditoría: no implementar; validar candidato, evidencia y pruebas declaradas con un auditor independiente.

### RELEASE-2.0.3
- Estado: `READY` · Riesgo: `critical`
- Objetivo: Publicar Project Harness v2.0.3 que distribuye la ejecución sin gate de runner
- Dependencias: (ninguno)
- Lectura: README.md; package.json; src/**; test/**
- Escritura: README.md; package.json; src/**; test/**
- Aceptación: La versión distribuible es 2.0.3 y contiene el commit 2b196cb; Tag y release se publican sin sobrescribir versiones existentes
- Pruebas: npm test; npm pack --dry-run; git diff --check
- Siguiente paso: Desarrollo: confirmar dependencias en DONE, leer el read-set y referencias, limitar cambios al write-set, ejecutar las pruebas declaradas y registrar evidencia.

### RELEASE-2.0.4-UPGRADE-VISIBILITY
- Estado: `AWAITING_AUDIT` · Riesgo: `high`
- Objetivo: Mostrar upgrades documentados pendientes en work:list/status con estado READY/BLOCKED/DOCUMENTED y publicar v2.0.4
- Dependencias: (ninguno)
- Lectura: src/**; templates/**; test/**
- Escritura: README.md; package.json; src/**; templates/**; test/**
- Aceptación: work:list/status reportan upgrades no implementados sin confundir bloqueados con listos; v2.0.4 publicada
- Pruebas: npm test; npm pack --dry-run; git diff --check
- Siguiente paso: Auditoría: no implementar; validar candidato, evidencia y pruebas declaradas con un auditor independiente.

### RELEASE-2.0.5-HIERARCHICAL-PLAN
- Estado: `READY` · Riesgo: `high`
- Objetivo: Publicar v2.0.5 con el plan de trabajo jerárquico
- Dependencias: (ninguno)
- Lectura: package.json; src/**
- Escritura: README.md; package.json; src/**
- Aceptación: v2.0.5 distribuye work:plan y work:plan:status
- Pruebas: npm test; npm pack --dry-run; git diff --check
- Siguiente paso: Desarrollo: confirmar dependencias en DONE, leer el read-set y referencias, limitar cambios al write-set, ejecutar las pruebas declaradas y registrar evidencia.

### RELEASE-2.0.6-INITIATIVES-MIGRATION
- Estado: `READY` · Riesgo: `critical`
- Objetivo: Publicar v2.0.6 con la migración global de iniciativas
- Dependencias: (ninguno)
- Lectura: package.json; src/**
- Escritura: README.md; package.json; src/**
- Aceptación: v2.0.6 distribuye upgrade global de initiatives
- Pruebas: npm test; npm pack --dry-run; git diff --check
- Siguiente paso: Desarrollo: confirmar dependencias en DONE, leer el read-set y referencias, limitar cambios al write-set, ejecutar las pruebas declaradas y registrar evidencia.

### RELEASE-2.0.7-INITIATIVES-BACKUP-FIX
- Estado: `READY` · Riesgo: `critical`
- Objetivo: Corregir el target duplicado de index.json en la migración de iniciativas y publicar v2.0.7
- Dependencias: (ninguno)
- Lectura: package.json; src/version.mjs; src/cli.mjs; src/migrations.mjs; src/work-plan.mjs; test/migrations-2.test.mjs; test/cli-version.test.mjs
- Escritura: package.json; src/version.mjs; src/cli.mjs; src/migrations.mjs; test/migrations-2.test.mjs; test/cli-version.test.mjs
- Aceptación: En una primera migración donde .harness/work/work-plan.json no existe, planUpgrade genera exactamente un target para .harness/work/index.json y no lanza 'backup target duplicado'.; El index.json que se escribirá proviene de buildInitiativesWorkspace y conserva el esquema canónico de iniciativas, no el scaffold legado schema_version 1.0.0.; La corrección no altera los demás targets, la creación de backup, rollback ni la idempotencia de upgrade --apply.; package.json y src/version.mjs declaran 2.0.7; project-harness --version imprime exclusivamente `Project Harness 2.0.7` (sin uso, ayuda ni otras líneas) y el tarball/release v2.0.7 contiene la corrección; no se modifica node_modules instalado en servidores como sustituto del release.
- Pruebas: node --test test/migrations-2.test.mjs; Añadir o ajustar una prueba de primera migración sin .harness/work/work-plan.json que ejecute planUpgrade y compruebe un único target .harness/work/index.json.; La prueba anterior verifica que el contenido del único index.json corresponde al workspace canónico (schema_version 2.0.0 y mapas initiatives/phases/sessions/blocks/units), no al scaffold 1.0.0.; Añadir test/cli-version.test.mjs que ejecute project-harness --version y compruebe que stdout sea exactamente `Project Harness 2.0.7\n` y stderr esté vacío.; Ejecutar node --test test/cli-version.test.mjs y comprobar que project-harness --version imprime exclusivamente `Project Harness 2.0.7` antes de etiquetar/publicar.; Ejecutar el conjunto de pruebas de migración afectado, git diff --check y npm pack --dry-run antes de etiquetar/publicar v2.0.7.
- Siguiente paso: Desarrollo: confirmar dependencias en DONE, leer el read-set y referencias, limitar cambios al write-set, ejecutar las pruebas declaradas y registrar evidencia.

### RELEASE-2.0.8-PRESERVE-CURATED-INITIATIVES
- Estado: `READY` · Riesgo: `critical`
- Objetivo: Impedir que upgrade sobrescriba un workspace de iniciativas existente y publicar v2.0.8
- Dependencias: (ninguno)
- Lectura: package.json; src/migrations.mjs; src/version.mjs; src/work-plan.mjs; test/migrations-2.test.mjs
- Escritura: package.json; src/migrations.mjs; src/version.mjs; test/migrations-2.test.mjs
- Aceptación: Si existe .harness/work/initiatives/index.json, upgrade --apply no genera, modifica ni sobrescribe ningun archivo bajo .harness/work/initiatives/.; Si existe cualquier iniciativa previa bajo .harness/work/initiatives/ aunque falte index.json, upgrade --apply no genera, modifica ni sobrescribe ningun archivo de ese workspace.; Un .harness/work/initiatives/UNASSIGNED/initiative.md existente con metadatos curados se preserva byte-a-byte despues de upgrade --apply.; En una primera migracion, sin .harness/work/initiatives/index.json ni iniciativas existentes, upgrade --apply sigue generando el workspace de iniciativas y su index.json.
- Pruebas: Agregar prueba de upgrade sobre workspace existente con index.json que compare byte-a-byte todos los archivos de .harness/work/initiatives/ antes y despues, incluyendo UNASSIGNED/initiative.md con metadatos curados.; Agregar prueba de upgrade sobre workspace existente con directorio de iniciativa pero sin index.json que verifique que no se escribe ni sobrescribe ningun archivo bajo .harness/work/initiatives/.; Mantener o agregar prueba de primera migracion sin workspace previo que verifique la creacion de .harness/work/initiatives/index.json y los archivos de iniciativas.
- Siguiente paso: Desarrollo: confirmar dependencias en DONE, leer el read-set y referencias, limitar cambios al write-set, ejecutar las pruebas declaradas y registrar evidencia.

### RELEASE-2.0.9-ACCEPTED-LIMITATIONS
- Estado: `READY` · Riesgo: `critical`
- Objetivo: Distinguir limitaciones aceptadas con evidencia de findings abiertos bloqueantes y publicar v2.0.9
- Dependencias: (ninguno)
- Lectura: package.json; src/cli.mjs; src/findings.mjs; src/validate.mjs; src/version.mjs
- Escritura: package.json; src/cli.mjs; src/findings.mjs; src/validate.mjs; src/version.mjs
- Aceptación: (ninguno)
- Pruebas: (ninguno)
- Siguiente paso: Desarrollo: confirmar dependencias en DONE, leer el read-set y referencias, limitar cambios al write-set, ejecutar las pruebas declaradas y registrar evidencia.

### RELEASE-2.1.0
- Estado: `READY` · Riesgo: `critical`
- Objetivo: Integrar verificar y publicar Project Harness 2.1.0 con funcionalidades y metricas aprobadas por el propietario
- Dependencias: (ninguno)
- Lectura: .harness/**; src/**; templates/**; test/**
- Escritura: .harness/docs/CHANGELOG.md; .harness/docs/DEVELOPMENT_RULES.md; .harness/docs/RELEASES.md; .harness/docs/STATUS.md; README.md; package-lock.json; package.json; src/cli.mjs; src/install.mjs; src/migrations.mjs; src/validate.mjs; src/version.mjs; templates/harness/**; test/cli-version.test.mjs; test/install.test.mjs; test/migrations-2.test.mjs
- Aceptación: Todas las funcionalidades del plan implementadas y probadas; release tarball checksum y tag verificables; conservar cambios previos
- Pruebas: node --test; git diff --check; npm pack --dry-run
- Siguiente paso: Desarrollo: confirmar dependencias en DONE, leer el read-set y referencias, limitar cambios al write-set, ejecutar las pruebas declaradas y registrar evidencia.

### RELEASE-2.1.0-IMPLEMENTATION-PLAN
- Estado: `READY` · Riesgo: `docs`
- Objetivo: Documentar implementacion aprobada de seguridad sin friccion, memoria vigente, skills, logs y tiempos/tokens antes del release 2.1.0
- Dependencias: (ninguno)
- Lectura: .harness/**; src/**
- Escritura: .harness/docs/IMPLEMENTATION-2.1.0.md
- Aceptación: Plan incluye funcionalidades aprobadas, fases, pruebas negativas, metricas de tiempo y tokens reales y limites de seguridad
- Pruebas: Revision documental del alcance y trazabilidad
- Siguiente paso: Desarrollo: confirmar dependencias en DONE, leer el read-set y referencias, limitar cambios al write-set, ejecutar las pruebas declaradas y registrar evidencia.

### RELEASE-2.8.1-FEEDBACK-ALIGNMENT
- Estado: `AWAITING_AUDIT` · Riesgo: `docs`
- Objetivo: Incorporar la resolución verificable del feedback GitHub #24 en la documentación de v2.8.1 y alinear origin/main con el tag y GitHub Release ya publicados, sin recrear artefactos ni release.
- Dependencias: (ninguno)
- Lectura: .harness/docs/CHANGELOG.md; .harness/docs/RELEASES.md; .harness/docs/STATUS.md; src/execution-policy.mjs; test/unisolated-local.test.mjs
- Escritura: .harness/docs/CHANGELOG.md; .harness/docs/RELEASES.md; .harness/docs/STATUS.md
- Aceptación: CHANGELOG, RELEASES y STATUS trazan el issue #24, el PR #25 y el commit 765bec7 como fix ya incluido en v2.8.1; origin/main se alinea con e237d7b sin recrear el tag o GitHub Release v2.8.1; La documentación no afirma que v2.8.1 esté pendiente de tag o release
- Pruebas: git diff --check; node --test test/unisolated-local.test.mjs
- Siguiente paso: Auditoría: no implementar; validar candidato, evidencia y pruebas declaradas con un auditor independiente.

### REMOVE-CONNECTOR-EXPIRY-GATE
- Estado: `READY` · Riesgo: `high`
- Objetivo: Eliminar el bloqueo por expiración de conector para ejecuciones autorizadas y conservarlo como advertencia registrada
- Dependencias: (ninguno)
- Lectura: src/connectors.mjs; src/execution.mjs; test/**
- Escritura: src/connectors.mjs; src/execution.mjs; test/**
- Aceptación: Un conector aprobado previamente no bloquea por expiración; El recibo registra expiración como warning
- Pruebas: npm test; git diff --check
- Siguiente paso: Desarrollo: confirmar dependencias en DONE, leer el read-set y referencias, limitar cambios al write-set, ejecutar las pruebas declaradas y registrar evidencia.

### REMOVE-NETWORK-RUNNER-GATE
- Estado: `READY` · Riesgo: `high`
- Objetivo: Eliminar el bloqueo por falta de runner verificable para que las ejecuciones aprobadas puedan correr sin Docker
- Dependencias: (ninguno)
- Lectura: .harness/config.json; src/cli.mjs; src/execution.mjs; test/**
- Escritura: .harness/config.json; .harness/docs/**; src/cli.mjs; src/execution.mjs; test/**
- Aceptación: Una ejecución aprobada puede correr sin runner Docker verificable; Las aprobaciones de un solo uso, el entorno saneado y los recibos se conservan
- Pruebas: npm test; git diff --check
- Siguiente paso: Desarrollo: confirmar dependencias en DONE, leer el read-set y referencias, limitar cambios al write-set, ejecutar las pruebas declaradas y registrar evidencia.

### REPAIR-DOCKER-WSL-RUNTIME
- Estado: `READY` · Riesgo: `high`
- Objetivo: Restaurar el runtime Docker/WSL necesario para ejecuciones aisladas de Project Harness sin borrar datos de Docker
- Dependencias: (ninguno)
- Lectura: local-system/Docker/**; local-system/WSL/**
- Escritura: local-system/Docker/**; local-system/WSL/**
- Aceptación: WSL queda actualizado y Docker Desktop puede iniciar sin bucles de fallo; No se ejecuta reset, clean, purge ni factory reset de Docker
- Pruebas: wsl --status; docker version
- Siguiente paso: Desarrollo: confirmar dependencias en DONE, leer el read-set y referencias, limitar cambios al write-set, ejecutar las pruebas declaradas y registrar evidencia.

### UPDATE-AUDIT-HARNESS-2.0.2-SERVER
- Estado: `AWAITING_AUDIT` · Riesgo: `critical`
- Objetivo: Actualizar Project Harness de /home/alex/products/audit a 2.0.2 preservando commits y cambios locales
- Dependencias: (ninguno)
- Lectura: remote/ssh.reinnillo.com/home/alex/products/audit/**
- Escritura: remote/ssh.reinnillo.com/home/alex/products/audit/**
- Aceptación: Los commits y cambios locales preexistentes de audit se preservan; El Harness de audit queda actualizado mediante preview, apply y verificación
- Pruebas: git status --short --branch; project-harness validate --project .
- Siguiente paso: Auditoría: no implementar; validar candidato, evidencia y pruebas declaradas con un auditor independiente.

### UPDATE-AUDIT-PRODUCT-SERVER
- Estado: `AWAITING_AUDIT` · Riesgo: `critical`
- Objetivo: Actualizar /home/alex/products/audit desde origin preservando 16 commits locales y cambios no confirmados
- Dependencias: (ninguno)
- Lectura: remote/ssh.reinnillo.com/home/alex/products/audit/**
- Escritura: remote/ssh.reinnillo.com/home/alex/products/audit/**
- Aceptación: Se preservan todos los commits y cambios locales existentes; Se integra origin/main sólo mediante una operación no destructiva compatible con la divergencia observada
- Pruebas: git status --short --branch; git rev-list --left-right --count HEAD...origin/main
- Siguiente paso: Auditoría: no implementar; validar candidato, evidencia y pruebas declaradas con un auditor independiente.

### UPDATE-AUDIT-SERVER
- Estado: `READY` · Riesgo: `high`
- Objetivo: Actualizar el checkout Git del proyecto audit en ssh.reinnillo.com preservando cambios existentes
- Dependencias: (ninguno)
- Lectura: remote/ssh.reinnillo.com/home/alex/**
- Escritura: remote/ssh.reinnillo.com/home/alex/AUDIT/**; remote/ssh.reinnillo.com/home/alex/audit/**
- Aceptación: El checkout audit queda actualizado desde origin mediante fast-forward; No se sobrescriben cambios locales existentes
- Pruebas: git status --short --branch; git rev-parse HEAD
- Siguiente paso: Desarrollo: confirmar dependencias en DONE, leer el read-set y referencias, limitar cambios al write-set, ejecutar las pruebas declaradas y registrar evidencia.

### UPDATE-VARIAQR-HARNESS-SERVER
- Estado: `AWAITING_AUDIT` · Riesgo: `critical`
- Objetivo: Verificar cambios locales y actualizar Project Harness en variaqr sobre ssh.reinnillo.com sin perder trabajo
- Dependencias: (ninguno)
- Lectura: remote/ssh.reinnillo.com/home/alex/**
- Escritura: remote/ssh.reinnillo.com/home/alex/products/VARIAQR/**; remote/ssh.reinnillo.com/home/alex/products/variaqr/**
- Aceptación: Los cambios locales preexistentes de variaqr se preservan; El Harness de variaqr queda actualizado mediante preview, apply y verificación
- Pruebas: git status --short --branch; project-harness validate --project .
- Siguiente paso: Auditoría: no implementar; validar candidato, evidencia y pruebas declaradas con un auditor independiente.

### UPGRADE-2.0.0
- Estado: `BLOCKED` · Riesgo: `critical`
- Objetivo: Implementar Project Harness 2.0 con aislamiento de datos no confiables, aprobación exacta de ejecuciones, red denegada por defecto, gobierno de conectores y migración transaccional
- Dependencias: (ninguno)
- Lectura: **
- Escritura: .github/**; .harness/**; AGENTS.md; CLAUDE.md; README.md; bin/**; docs/**; package.json; src/**; templates/**; test/**
- Aceptación: Contenido no confiable nunca se convierte en instrucciones ni acciones; Todo proceso externo requiere aprobación humana exacta, vigente y de un solo uso; La red queda denegada por defecto y los conectores requieren revisión; Migración 1.5-1.9 ofrece preview, backup verificable, apply idempotente, manifest y rollback; Standalone y ecosystem conservan compatibilidad
- Pruebas: npm test; npm pack --dry-run; git diff --check
- Siguiente paso: Bloqueada: investigar y resolver la causa explícita del bloqueo antes de desarrollar; no consumir reintentos ni forzar ejecución.

### V2.1-EXECUTION-QUALITY
- Estado: `READY` · Riesgo: `critical`
- Objetivo: Implementar controles de ejecucion sin friccion y calidad ligada al candidato exacto
- Dependencias: (ninguno)
- Lectura: .harness/docs/IMPLEMENTATION-2.1.0.md; src/**; test/**
- Escritura: src/approval-authority.mjs; src/audit.mjs; src/claims.mjs; src/connectors.mjs; src/execution-policy.mjs; src/execution.mjs; src/paths.mjs; src/quality-doctor.mjs; src/quality-executor.mjs; src/quality.mjs; test/docker-runner.test.mjs; test/execution-policy.test.mjs; test/quality-v2.test.mjs; test/runtime.test.mjs; test/security-boundary.test.mjs
- Aceptación: Scope unit claim connectors inputs verificados; politicas locales acotadas sin aprobaciones repetidas; sin aislamiento no se afirma seguridad; cache y auditoria exactas
- Pruebas: node --test test/security-boundary.test.mjs test/execution-policy.test.mjs test/quality-v2.test.mjs test/runtime.test.mjs
- Siguiente paso: Desarrollo: confirmar dependencias en DONE, leer el read-set y referencias, limitar cambios al write-set, ejecutar las pruebas declaradas y registrar evidencia.

### V2.1-MEMORY-ROLES
- Estado: `READY` · Riesgo: `high`
- Objetivo: Implementar memoria vigente contexto acotado y skills explicitas por delegacion agnostica de proveedor
- Dependencias: (ninguno)
- Lectura: .harness/docs/IMPLEMENTATION-2.1.0.md; src/**; test/**
- Escritura: src/agents.mjs; src/capabilities.mjs; src/handoff.mjs; src/knowledge-facts.mjs; src/knowledge.mjs; src/roles.mjs; test/agents-skills.test.mjs; test/knowledge-facts.test.mjs; test/knowledge.test.mjs; test/role-matrix.test.mjs
- Aceptación: Cambio Zitadel Kratos sustituye hechos e invalida dependientes; memoria privada detectada; contexto por unit; decision skill none use request por delegacion
- Pruebas: node --test test/knowledge.test.mjs test/knowledge-facts.test.mjs test/agents-skills.test.mjs
- Siguiente paso: Desarrollo: confirmar dependencias en DONE, leer el read-set y referencias, limitar cambios al write-set, ejecutar las pruebas declaradas y registrar evidencia.

### V2.1-OBSERVABILITY
- Estado: `READY` · Riesgo: `high`
- Objetivo: Medir tiempos por trabajo y agente, tokens de proveedores extensibles y recolectar logs acotados
- Dependencias: (ninguno)
- Lectura: .harness/docs/IMPLEMENTATION-2.1.0.md; src/**; test/**
- Escritura: src/logs.mjs; src/metrics.mjs; src/storage.mjs; src/telemetry.mjs; src/usage.mjs; test/logs.test.mjs; test/storage.test.mjs; test/usage.test.mjs
- Aceptación: Claude prioritario Codex segundo adaptador generic; tokens reales sin duplicados null no disponible; duracion wall active wait por agente; logs seguros y storage NEW
- Pruebas: node --test test/usage.test.mjs test/logs.test.mjs test/storage.test.mjs
- Siguiente paso: Desarrollo: confirmar dependencias en DONE, leer el read-set y referencias, limitar cambios al write-set, ejecutar las pruebas declaradas y registrar evidencia.

### WORK-PLAN-MANIFEST-SPLIT
- Estado: `AWAITING_AUDIT` · Riesgo: `critical`
- Objetivo: Separar el manifiesto de work-plan del arbol curado por initiative
- Dependencias: (ninguno)
- Resultado esperado: work-plan.json pasa a ser un manifiesto de ids de initiative; el arbol curado (phases/sessions/blocks/units) vive y se autoriza en queue/<id>/initiative.json, que deja de regenerarse en cada build del indice.
- No objetivos: Migrar por la fuerza proyectos consumidores ya instalados con el work-plan.json nested antiguo; Cambiar el formato de index.json o snapshot.json; Anadir validacion JSON Schema en tiempo de ejecucion (los .schema.json siguen siendo documentacion)
- Lectura: src/**; templates/harness/**; test/**; .harness/work/**; .harness/schema/**
- Escritura: src/work-plan.mjs; src/migrations.mjs; src/install.mjs; templates/harness/work-plan.schema.json; templates/harness/initiative-plan.schema.json; test/migrations-2.test.mjs; .harness/schema/work-plan.schema.json; .harness/schema/initiative-plan.schema.json; .harness/work/work-plan.json; .harness/work/queue/**
- Prohibido: (ninguno)
- Límite: 12 archivo(s)
- Implementación requerida: mantener compatibilidad de lectura con el formato anterior; no tocar la forma en memoria de plan.initiatives que consumen cli.mjs y validate.mjs
- No hacer: anadir un validador ajv; migrar destructivamente proyectos consumidores ya instalados
- Referencias: src/work-plan.mjs; src/migrations.mjs
- Aceptación: npm test pasa completo; queue/UNASSIGNED/initiative.json no existe (huerfano eliminado); queue/HARNESS-NEXT-UPGRADE/initiative.json es el arbol curado autoritativo; work-plan.json de este repo es el manifiesto nuevo (schema_version 3.0.0, initiatives como ids)
- Prueba: npm test
- Siguiente paso: Auditoría: no implementar; validar candidato, evidencia y pruebas declaradas con un auditor independiente.
