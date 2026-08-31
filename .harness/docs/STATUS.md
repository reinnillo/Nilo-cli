# Project Harness — estado

```text
DOC-ID: DOC-STATUS
STATUS: RELEASED
OWNER: harness-maintainer
LAST-VERIFIED: 2026-08-30
```

## CURRENT

- Unit: `PATCH-2.0.1`.
- Riesgo: critical.
- Objetivo: cerrar replay de approvals, escapes de rollback, runs de storage sin límites y bloqueo de roles
  posteriores a implementación.
- Baseline: 1.9.0, commit `7726782`, 74 pruebas PASS antes del cambio.
- Release `v2.0.0` publicado en GitHub desde el commit `8b86ed9`, con tarball y checksum verificables.
- `2.0.1` es candidato local; todavía no tiene commit, tag, push ni publicación.

## RESULTADOS REALES

- `npm test`: PASS, 108/108.
- Suites específicas lifecycle: runtime PASS 20/20 y migraciones 2.x PASS 9/9; foco execution/migrations/storage PASS;
  containment rollback PASS 8/8.
- `npm pack --dry-run`: PASS, `portable-project-harness@2.0.1`, 152 archivos,
  125096 bytes (506005 bytes sin comprimir).
- Pruebas específicas 2.0 y matriz de roles: PASS, 16 nuevas.
- `git diff --check`: PASS.
- `project-harness validate`: PASS; warning esperado porque la red restringida carece de runner externo.
- Migración: preview puro, backups SHA-256 verificados, apply, manifest, idempotencia, corrupción rechazada y rollback probados.
- Compatibilidad: standalone y ecosystem probados; config persistente sin rutas absolutas.
- Coordinación: 11 roles, 11 prompts, 22 profiles Claude/Codex; matriz incompleta fuerza `READ_ONLY`.
- Migración local 2.0.1: preview, apply, backup verificado con 60 entries y segundo apply
  `idempotent: true`. Backup: `.harness/runtime/upgrades/2.0.1/2026-08-30T22-46-18-263Z-2e0803b7790b`.
- Approval queda `RESERVED`/`EXECUTING` antes del spawn; error incierto y reserva huérfana terminan
  `FAILED_UNCERTAIN`, sin replay.
- Rollback verifica binding al proyecto, autoridades, schema, traversal y symlink/junction.
- Storage registra uso, truncamiento y backpressure para seis límites configurables por run.
- Findings ciclo 2: drift de `UNRELATED-EVIDENCE` queda como warning no bloqueante en API, CLI,
  validate, auditoría y cierre; integridad estructural y drift directo/relacionado siguen bloqueando.
- Regresión L5 explícita: `assignedRole: developer` no bloquea a `security-adversary` desde
  `AWAITING_SECURITY_RETEST`.
- Findings DIRECT usan wrapper lifecycle firmado sin reescribir el body. `OPEN` admite audit FAIL y
  bloquea PASS/validate/close; `finding:resolve` exige auditor, candidato limpio nuevo, plan READY,
  run PASS y evidencia nueva exactos. Drift histórico tras RESOLVED es warning; drift del retest bloquea.
- Recovery de claims vencidos restaura `previous_status` antes de admitir un nuevo claim.
- Migración lifecycle local: preview, backup
  `.harness/runtime/upgrades/2.0.1/2026-08-31T14-59-22-813Z-3bab30427368`, apply y segundo apply
  `idempotent: true`; bodies/hashes históricos preservados. Reconciliación posterior excluyó findings
  runtime mutables del manifest gestionado, con backup
  `.harness/runtime/upgrades/2.0.1/2026-08-31T15-03-38-608Z-3a7f0cb4a29e`; reconciliación final
  `.harness/runtime/upgrades/2.0.1/2026-08-31T15-07-02-586Z-9888334d9e94` y segundo apply no-op.
- `project-harness validate` queda intencionalmente bloqueado por findings DIRECT históricos en estado
  `OPEN`; el auditor debe resolverlos contra el candidato/Quality Run exactos. `UNRELATED-EVIDENCE`
  conserva únicamente warnings.

## DECISIONES APROBADAS

- Upgrade mayor 2.0.0.
- Patch 2.0.1 preparado como versión nueva sin sobrescribir 2.0.0.
- Datos externos separados de instrucciones.
- Aprobación humana exacta para procesos externos.
- Red deny-by-default y fallo cerrado sin enforcement.
- Registro obligatorio de conectores.
- Migración universal verificable e idempotente.

## BLOCKED

- Auditoría independiente no disponible en esta sesión (`DELEGATION-BLOCKED`).
- GitHub Actions no inició jobs por un bloqueo de facturación/spending limit de la cuenta; no es un fallo
  de pruebas. La suite local completa permanece en 90/90 PASS.
- npm no está autenticado en esta máquina. Ese canal requiere `npm login` y verificación posterior del
  registro; el canal GitHub Release ya está publicado.
