# Project Harness

Harness independiente y multiplataforma para montar continuidad operativa, documentación y gobierno
de cambios en proyectos nuevos, existentes o en producción.

La versión `1.9.0` conserva las sesiones gobernadas de 1.8 y añade storage universal con intake automático,
deduplicación e investigación preliminar de sólo lectura. Cada chat sigue iniciando como `orchestrator`, registra
delegaciones reales, incorpora `product-designer` y `frontend-developer`, y gobierna descubrimiento,
revisión, aprobación e instalación de skills mediante `skill-curator`. Si el proveedor no permite
subagentes, el Harness exige `DELEGATION-BLOCKED` en lugar de simular independencia.

La versión `1.7.0` añadió un contrato operativo obligatorio para agentes. Claude y Codex deben cargar
el contexto del Harness antes de investigar o editar, publicar una confirmación visible
`HARNESS-READY`, trabajar dentro de una unit y cerrar con evidencia. También define dónde documentar:
estado y evidencia en el proyecto, conocimiento exclusivo en `PROJECT` y contratos compartidos sólo
mediante propuestas `ECOSYSTEM` aprobadas.

`1.9.0` no contiene código ni supuestos de un producto concreto. Cualquier proyecto, agente, CI o
persona puede consumirlo como CLI y usar el mismo contrato.

## Garantías

- Node.js puro; no requiere Bash, Redis, Docker ni un proveedor de modelos.
- Bootstrap sin Git y gobierno transaccional con Git.
- Dry-run por defecto en desinstalación y cierre.
- Nunca reemplaza documentación/configuración existente durante el montaje.
- Si `docs/` no existe, crea el catálogo completo allí.
- Si `docs/` ya existe, lo preserva byte a byte y crea el catálogo en `.harness/docs/`.
- Filesystem local, volumen Docker y filesystem de un VPS comparten el mismo core.
- Work-items con read/write-set, claims con TTL/heartbeat y rechazo de colisiones.
- Historial idempotente por run/rol/resultado y continuidad por rol.
- Calidad derivada del diff Git; los comandos sólo salen de la configuración del proyecto.
- Quality Plan V2 ejecutable con impact map, presupuesto explicable, DAG seguro y evidencia incremental.
- Telemetría temporal automática y métricas históricas por rol, riesgo, categoría, cache y ciclo.
- Salud global separada formalmente del veredicto del candidato.
- Findings tipados con seguimiento relacionado, destino responsable y relación bidireccional.
- Rol `security-adversary` L5 con modo pasivo, autorización activa, ownership y retest post-auditoría.
- Auditor independiente con recibo ligado a commit, tree, quality plan y evidencia.
- Cierre con preview, CAS, claim vigente, audit PASS para alto riesgo y recibo publicado último.
- Uninstall generated-only preserva archivos modificados por humanos.
- Registro de conocimiento Harness-only con modos `standalone` y `ecosystem`, descubrimiento desde
  descendientes, importación verificable y adapters sin memoria privada del proveedor.
- Storage universal PROJECT/ECOSYSTEM para hallazgos, errores, logs e investigaciones; intake automático
  programable, deduplicación, cuarentena e investigación preliminar de sólo lectura.
- Orchestrator automático por sesión, delegaciones verificables y fallback honesto sin subagentes.
- Diseño UI/UX separado de implementación frontend y auditoría.
- Skills con inventario primero, revisión de supply chain, aprobación humana, hashes y mirrors sin overwrite.

## Instalación

```bash
npm pack
npm install --global ./portable-project-harness-1.9.0.tgz
project-harness --help
```

También puede ejecutarse sin instalación global:

```bash
node /ruta/project-harness/bin/project-harness.mjs init --project /ruta/proyecto --dry-run
```

## Montaje seguro

```bash
project-harness init --project /ruta/proyecto --name MiProyecto --dry-run
project-harness init --project /ruta/proyecto --name MiProyecto
project-harness doctor --project /ruta/proyecto
project-harness validate --project /ruta/proyecto
```

`mount` es alias de `init`. El perfil predeterminado `standard` crea los 36 documentos del catálogo;
`minimal` crea sólo índice, proyecto, estado, reglas y pruebas.

```bash
project-harness docs:ensure --project /ruta/proyecto
```

## Flujo de work-items

```bash
project-harness work:add --project /repo --id WORK-001 \
  --goal "Implementar el cambio con compatibilidad y rollback" \
  --risk high --read "src/**" --write "src/feature/**" \
  --accept "La regresión queda cubierta" --test "npm test"

project-harness claim --project /repo --id WORK-001 --owner dev-01 --role developer
project-harness heartbeat --project /repo --id WORK-001 --claim-id UUID --owner dev-01
project-harness history:record --project /repo --id WORK-001 --role developer \
  --outcome COMPLETED --agent-id dev-01 --run-id run-dev-01 --evidence "npm test PASS"
project-harness release --project /repo --id WORK-001 --claim-id UUID --owner dev-01
```

Una tarea de planificación puede ser reclamada por el agente `planner`. Al reportar `COMPLETED`,
queda en `AWAITING_ORCHESTRATOR` para aprobación humana u orquestada:

```bash
project-harness claim --project /repo --id PLAN-001 --owner planner-01 --role planner
project-harness history:record --project /repo --id PLAN-001 --role planner \
  --outcome COMPLETED --run-id run-plan-01 --agent-id planner-01 \
  --evidence "Plan maestro y criterios de aceptación documentados"
```

Alto/crítico continúa por auditor y orquestador. Docs/low/medium vuelve directamente al orquestador.

## Security adversary L5

`security-adversary` descubre y demuestra riesgos; no implementa correcciones ni modifica producto. Una
unit L5 declara modo, fase, superficies, rollback y una `safe_test` incluida en sus pruebas:

```bash
project-harness work:add --project /repo --id SEC-001 \
  --goal "Comprobar aislamiento entre tenants" --risk l5 \
  --security-mode passive --security-phase discovery \
  --surface authorization --surface tenant-isolation \
  --rollback "Detener la prueba y restaurar los fixtures locales" \
  --safe-test "npm run test:security:tenant" --test "npm run test:security:tenant"

project-harness claim --project /repo --id SEC-001 \
  --owner red-01 --role security-adversary
```

El modo `passive` sólo admite lectura, código local, fixtures o entornos locales controlados. Para una
prueba `active`, el propietario debe emitir antes una autorización explícita, limitada y vigente:

```bash
project-harness security:authorize --project /repo --id SEC-001 \
  --authorized-by owner@example.com --objective "Validar el webhook aislado" \
  --environment local-fixture --target http://127.0.0.1:4173 \
  --rollback "Detener fixture y descartar sus datos sintéticos" \
  --expires-at 2026-08-26T22:00:00.000Z

project-harness claim --project /repo --id SEC-001 \
  --owner red-01 --role security-adversary \
  --security-authorization .harness/runtime/security/authorizations/AUTHORIZATION.json
```

La autorización no es transferible, no concede permiso automático y no amplía targets. El rol nunca
inicia pruebas contra producción, terceros, DNS, pagos, secretos, datos reales o infraestructura externa.
Un hallazgo crea o enlaza una unit L5 mediante `RELATED-FOLLOW-UP`. Developer corrige, auditor certifica
y `security-adversary` únicamente repite la misma `safe_test` después del PASS.

## Calidad, auditoría y cierre

Configure primero los comandos permitidos por riesgo en `.harness/config.json`; el harness nunca
ejecuta texto aportado por el work-item.

Developer y auditor validan sólo el diff candidato y los criterios de aceptación directos.
`project-harness validate` comprueba salud global con `candidate_effect: none`; su fallo no bloquea ni
amplía la unit salvo que demuestre un incumplimiento directo.

```bash
project-harness finding:add --project /repo --id WORK-001 --finding-id FIND-001 \
  --classification RELATED-FOLLOW-UP --summary "Fallo relacionado fuera del candidato" \
  --causality "La integración compartida expone el fallo en otra superficie" \
  --path src/shared/integration.js --evidence .harness/runtime/evidence/finding.txt \
  --target-id WORK-002
```

`RELATED-FOLLOW-UP` exige una unit destino existente y crea la relación bidireccional automáticamente.
`UNRELATED-EVIDENCE` conserva evidencia sin abrir deuda. Sólo `DIRECT-CANDIDATE` puede justificar FAIL.

```bash
project-harness quality:plan --project /repo --id WORK-001 --base BASE_SHA --head HEAD
project-harness quality:run --project /repo \
  --quality-plan .harness/runtime/quality/plans/WORK-001.json \
  --role auditor --run-id run-audit-01
project-harness claim --project /repo --id WORK-001 --owner audit-01 --role auditor
project-harness audit:create --project /repo --id WORK-001 --auditor-agent audit-01 \
  --verdict PASS --run-id run-audit-01 \
  --quality-plan .harness/runtime/quality/plans/WORK-001.json \
  --evidence .harness/runtime/evidence/audit.txt

project-harness claim --project /repo --id WORK-001 --owner owner-01 --role orchestrator
project-harness close:prepare --project /repo --id WORK-001 --owner owner-01 \
  --claim-id UUID --audit-receipt .harness/runtime/audits/WORK-001/run-audit-01.json
project-harness close --project /repo --proposal .harness/runtime/proposals/PROPOSAL.json
project-harness close --project /repo --proposal .harness/runtime/proposals/PROPOSAL.json --apply
```

## Diagnóstico y recuperación

```bash
project-harness doctor --project /repo
project-harness validate --project /repo
project-harness status --project /repo
project-harness context --project /repo
project-harness claims --project /repo
project-harness history --project /repo --id WORK-001
project-harness metrics --project /repo
project-harness generate --project /repo
```

Claims vencidos se mueven a `.harness/runtime/recovery/`; no se heredan silenciosamente.

## Conocimiento y memoria

Un repositorio independiente usa `standalone`. Un conjunto de proyectos bajo una raíz común usa
`ecosystem`; la raíz contiene sólo el locator y la autoridad vive en la subcarpeta indicada:

```bash
project-harness knowledge:init --mode standalone --project /repo
project-harness knowledge:init --mode ecosystem --project /var/www/ITResolve \
  --ecosystem-id itresolve --governance-root _governance
project-harness knowledge:survey --project /var/www/ITResolve/RRHH
project-harness knowledge:reconcile --project /var/www/ITResolve/RRHH
project-harness context:build --project /var/www/ITResolve/RRHH
project-harness agents:sync --project /var/www/ITResolve/RRHH
project-harness agents:sync --project /var/www/ITResolve/RRHH \
  --target /home/alexander/CLAUDE.md --dynamic
```

No existe un tercer modo para miembros. Un proyecto descendiente descubre el locator del ecosistema y
combina el catálogo compartido con su catálogo `PROJECT` local. El contrato global tiene precedencia y el
proyecto sólo lo extiende: una contradicción nunca se resuelve silenciosamente. `knowledge:reconcile`
detecta documentos sombra y colisiones de autoridad en todos los proyectos instalados.

La primera inicialización `ecosystem` ejecuta además un reconocimiento seguro de toda la raíz. El survey
clasifica evidencia de permisos, arquitectura, APIs, datos, infraestructura, notificaciones, seguridad y
pruebas; excluye secretos, volúmenes, builds y memoria de proveedores, y no activa contenido sin aprobación.
`context:build` usa la unit activa para recuperar automáticamente las referencias y rutas de evidencia
relevantes, de modo que un proyecto miembro hereda conocimiento global operativo, no sólo un índice.

Los contratos normativos nuevos incluyen un bloque `HARNESS-CONTRACT` JSON con `scope`, `inherits` y
`claims`. Un contrato `PROJECT` debe declarar herencia `ECOSYSTEM` y no puede cambiar una autoridad global.
`CLAUDE.md` y adapters equivalentes sólo apuntan al contexto compilado; `.claude/memory` queda prohibido.

Para una instalación global de Claude, su `CLAUDE.md` principal debe usar `--dynamic`: determina la raíz
del proyecto actual y nunca queda ligado al proyecto desde el cual fue generado.

La migración conserva una copia cruda y un manifest con SHA-256 antes de permitir la purga explícita:

```bash
project-harness knowledge:import --project /var/www/ITResolve/RRHH \
  --source /var/www/ITResolve/.claude/memory --label legacy-memory --scope ECOSYSTEM
project-harness knowledge:doctor --project /var/www/ITResolve/RRHH
project-harness memory:purge --project /var/www/ITResolve/RRHH \
  --source /var/www/ITResolve/.claude/memory --label legacy-memory --apply
```

El conocimiento nuevo entra primero como propuesta y sólo se publica con aprobación explícita:

```bash
project-harness knowledge:propose --project /repo --source /tmp/note.md --scope PROJECT --kind API
project-harness knowledge:approve --project /repo --proposal .harness/runtime/knowledge-proposals/UUID/proposal.json --apply
```

## Storage universal y automatización

El storage no depende de tickets ni de un proveedor. Cualquier persona, agente o conector puede enviar
una señal al inbox del proyecto o del ecosistema:

```bash
project-harness storage:init --project /repo
project-harness storage:upgrade --project /repo --apply # instalaciones anteriores a 1.9
project-harness storage:submit --project /repo --kind error --risk L3 \
  --summary "El worker agota el timeout" --source-kind human --source-reference chat
project-harness storage:run --project /repo
project-harness storage:list --project /repo --status NEW
project-harness storage:update --project /repo --id SIG-20260829-00000000 --status RESOLVED --reason "verificado"
```

Para supervisión continua, ejecute `storage:watch` bajo systemd, Task Scheduler, Docker, CI o el supervisor
preferido. El watcher hace un run inmediato y después respeta el intervalo:

```bash
project-harness storage:watch --project /repo --interval-seconds 60
```

El procesamiento automático valida, enmascara secretos, deduplica y hace investigación preliminar de sólo
lectura. El siguiente preflight incorpora los registros abiertos al contexto. Ninguna señal crea una unit
ejecutable ni concede autorización.

## Desinstalación segura

```bash
project-harness uninstall --project /repo
project-harness uninstall --project /repo --apply
```

Sólo se eliminan archivos cuyo hash coincide con el manifest de instalación. Cualquier archivo
modificado se conserva junto con el manifest que demuestra su procedencia. Queue, history, evidence y
receipts no se destruyen como efecto secundario.

## Layout

```text
.harness/
├─ config.json
├─ manifest.json
├─ CURRENT.json
├─ HANDOFF.md
├─ schema/
├─ queue/
├─ sessions/
├─ prompts/        # contratos de developer, auditor, orchestrator y security-adversary
├─ profiles/       # perfiles equivalentes para Claude y Codex
├─ knowledge/      # catálogo local o autoridad del modo standalone
└─ runtime/        # claims, telemetría, evidencia, quality runs, auditoría y proposals; ignorado por Git
```

Consulta [arquitectura](docs/ARCHITECTURE.md), [seguridad](docs/SECURITY.md),
[operación](docs/OPERATIONS.md) y [pruebas](docs/TESTING.md).
