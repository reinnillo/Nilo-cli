# Project Harness — estado

```text
DOC-ID: DOC-STATUS
STATUS: RELEASED
OWNER: harness-maintainer
LAST-VERIFIED: 2026-08-30
```

## CURRENT

- Unit: `UPGRADE-2.0.0`.
- Riesgo: critical.
- Objetivo: cerrar prompt injection indirecta desde logs y saldar deuda de release, migración y autoridad.
- Baseline: 1.9.0, commit `7726782`, 74 pruebas PASS antes del cambio.
- Release `v2.0.0` publicado en GitHub desde el commit `8b86ed9`, con tarball y checksum verificables.

## RESULTADOS REALES

- `npm test`: PASS, 90/90 (baseline 74/74).
- Pruebas específicas 2.0 y matriz de roles: PASS, 16 nuevas.
- `npm pack --dry-run`: PASS, documentación canónica `.harness/docs` incluida.
- `git diff --check`: PASS.
- `project-harness validate`: PASS; warning esperado porque la red restringida carece de runner externo.
- Migración: preview puro, backups SHA-256 verificados, apply, manifest, idempotencia, corrupción rechazada y rollback probados.
- Compatibilidad: standalone y ecosystem probados; config persistente sin rutas absolutas.
- Coordinación: 11 roles, 11 prompts, 22 profiles Claude/Codex; matriz incompleta fuerza `READ_ONLY`.

## DECISIONES APROBADAS

- Upgrade mayor 2.0.0.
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
