# Project Harness

Harness independiente y multiplataforma para montar continuidad operativa, documentación y gobierno
de cambios en proyectos nuevos, existentes o en producción.

`1.1.0` no contiene código ni supuestos de VariaQR o Renn. Renn puede consumirlo como CLI; cualquier
otro agente, CI o persona puede usar el mismo contrato.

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
- Salud global separada formalmente del veredicto del candidato.
- Findings tipados con seguimiento relacionado, destino responsable y relación bidireccional.
- Auditor independiente con recibo ligado a commit, tree, quality plan y evidencia.
- Cierre con preview, CAS, claim vigente, audit PASS para alto riesgo y recibo publicado último.
- Uninstall generated-only preserva archivos modificados por humanos.

## Instalación

```bash
npm pack
npm install --global ./portable-project-harness-1.1.0.tgz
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
project-harness generate --project /repo
```

Claims vencidos se mueven a `.harness/runtime/recovery/`; no se heredan silenciosamente.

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
└─ runtime/        # claims, history, quality, auditoría y proposals; ignorado por Git
```

Consulta [arquitectura](docs/ARCHITECTURE.md), [seguridad](docs/SECURITY.md),
[operación](docs/OPERATIONS.md) y [pruebas](docs/TESTING.md).
