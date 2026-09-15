# Desarrollo activo de Nilo

Este expediente contiene sólo trabajo vigente de producto. Releases históricos, mantenimiento remoto y migraciones superadas se retiraron; permanecen trazables en Git.

| Fase | Units | Propósito |
| --- | ---: | --- |
| `NILO-CODE-FLOW-HARDENING` | 7 | Flujo de units de código verificable y sin falsos positivos |
| `NILO-EXECUTION-SECURITY` | 4 | Ejecuciones ligadas a aprobaciones y límites verificables |
| `NILO-AGENTS-OPERATIONS` | 4 | Roles, memoria, skills, observabilidad y revisión pasiva |
| `NILO-DISTRIBUTION-DOCUMENTATION` | 4 | Distribución privada, feedback y documentación futura |
| **Total** | **19** | Ordenar por dependencias dentro de cada fase |

## NILO-CODE-FLOW-HARDENING

Endurece el camino planner → developer → auditor → cierre. Las entradas JSON de CLI no pueden contaminar el diff; las units de código deben tener contrato completo y el auditor sólo evalúa un candidato persistido y acotado.

- `CODE-UNIT-PLANNER-CONTRACT-DISTRIBUTION` — `DONE`: schema y contrato se distribuyen antes de exigirlos.
- `CODE-UNIT-SCHEMA-DISTRIBUTION` — `DONE`: el schema referenciado se instala con las code units.
- `CODE-UNIT-PLANNER-CONTRACT` — `DONE`: rechaza code units incompletas antes de persistirlas.
- `CODE-UNIT-GLOB-HARDENING` — `DONE`: cierra bordes de globs y de alcance de repositorio completo.
- `CODE-RUN-PERSISTED-UNIT-ONLY` — `DONE`: inicia code runs sólo desde units persistidas.
- `CODE-CLI-INPUT-ISOLATION` — `DONE`: excluye los JSON de entrada de CLI del diff candidato sin ocultar cambios reales.
- `CODE-RUN-AUDIT-INTEGRITY` — `DONE`: certifica concurrencia de auditoría y redacción de credenciales.

Pruebas: `node --test test/code-run.test.mjs`; `node --test test/unit-definition.test.mjs`; `git diff --check`.

## NILO-EXECUTION-SECURITY

Garantiza que cada proceso corresponde al binario, argumentos, scope y grant aprobados. Los carriles locales deben declarar honestamente qué integridad pueden sostener; no se reabre una puerta por compatibilidad.

- `CODE-GRANT-SCOPE-LOCAL-LANES` — `DONE`: el carril local no aislado exige grant externo firmado y ligado al hash de la operación.
- `CODE-NPM-BINDING-VERIFY-ORDER` — `DONE`: verifica `npm_cli` incluso si el hash del ejecutable está ausente.
- `CODE-WINDOWS-CMD-EXECUTION` — `DONE`: ejecuta `npm.cmd` con `node.exe` sin shell ni `spawn EINVAL`.
- `REMOVE-CONNECTOR-EXPIRY-GATE` — `DONE`: la expiración queda como warning y recibo no verificado, sin revocar una aprobación vigente.

Pruebas: `node --test test/security-boundary.test.mjs`; pruebas directas de ejecución; `git diff --check`.

## NILO-AGENTS-OPERATIONS

Hace gobernables a los agentes y observable la operación: roles acotados, memoria sustituible, skills con aprobación y métricas sin inventar datos.

- `V2.1-MEMORY-ROLES` — `DONE`: memoria vigente, contexto por unit, perfiles de rol y skills explícitas con aprobación.
- `V2.1-OBSERVABILITY` — `DONE`: logs acotados y sin contenido crudo persistido; duración y uso se registran por proveedor.
- `V2.1-EXECUTION-QUALITY` — `DONE`: Quality Plans, recibos y evidencia se ligan al candidato exacto y al actor autorizado.
- `HARNESS-PASSIVE-SECURITY-REVIEW` — `DONE`: revisión de lectura completada tras las tres anteriores; sin fixes implementados por esta unit.

Verificación: `node --test` — 334 pass, 0 fail (2026-09-15); revisión pasiva de límites de ejecución, secretos, logs y persistencia. No usar runtime real como fixture mutable.

## NILO-DISTRIBUTION-DOCUMENTATION

Prepara distribución entendible sin publicar todavía. Separa instrucciones actuales de historia de releases y deja la guía arquitectónica integral para cuando terminen las actualizaciones de Nilo.

- `DOC-PRIVATE-ORG-UPDATES` — `DONE`: instalación, verificación, actualización y recuperación con artefactos privados.
- `DOCUMENT-PRIVATE-RELEASE-UPDATES` — `DONE`: recorrido de release privado y token de sólo lectura sin distribuir credenciales.
- `GH-FEEDBACK-TRIAGE` — `DONE`: clasificación y vínculo con units sin implementar ni publicar producto.
- `NILO-PRODUCT-ARCHITECTURE-DOCUMENTATION-WRITE` — `DONE`: guía integral distribuida y enlazada desde README.

Verificación: enlaces y rutas de documentos; `node --test test/install.test.mjs test/distribution-documentation.test.mjs`; `git diff --check`.
