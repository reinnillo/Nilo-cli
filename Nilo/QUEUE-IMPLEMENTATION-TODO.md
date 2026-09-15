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

- `CODE-UNIT-PLANNER-CONTRACT-DISTRIBUTION` — `READY`: distribuir schema y contrato antes de exigirlo.
- `CODE-UNIT-SCHEMA-DISTRIBUTION` — `READY`: instalar el schema referenciado por las code units.
- `CODE-UNIT-PLANNER-CONTRACT` — `READY`, depende de las dos anteriores: rechazar code units incompletas antes de persistirlas.
- `CODE-UNIT-GLOB-HARDENING` — `READY`: cerrar bordes de globs y de alcance de repositorio completo.
- `CODE-RUN-PERSISTED-UNIT-ONLY` — `READY`: iniciar code runs sólo desde units persistidas.
- `CODE-CLI-INPUT-ISOLATION` — `READY`: excluir `--response`, `--check-results`, `--diagnosis` y `--unit` del diff candidato sin ocultar cambios reales.
- `CODE-RUN-AUDIT-INTEGRITY` — `AWAITING_AUDIT`: certificar concurrencia de auditoría y redacción de credenciales.

Pruebas: `node --test test/code-run.test.mjs`; `node --test test/unit-definition.test.mjs`; `git diff --check`.

## NILO-EXECUTION-SECURITY

Garantiza que cada proceso corresponde al binario, argumentos, scope y grant aprobados. Los carriles locales deben declarar honestamente qué integridad pueden sostener; no se reabre una puerta por compatibilidad.

- `CODE-GRANT-SCOPE-LOCAL-LANES` — `READY`: ligar carriles locales al hash del grant firmado.
- `CODE-NPM-BINDING-VERIFY-ORDER` — `READY`: verificar `npm_cli` antes de retornos tempranos.
- `CODE-WINDOWS-CMD-EXECUTION` — `BLOCKED`: resolver `spawn EINVAL` sin shell; no ejecutar sin diagnóstico de Windows.
- `REMOVE-CONNECTOR-EXPIRY-GATE` — `READY`: convertir expiración en warning registrado, no bloqueo de una aprobación vigente.

Pruebas: `node --test test/security-boundary.test.mjs`; pruebas directas de ejecución; `git diff --check`.

## NILO-AGENTS-OPERATIONS

Hace gobernables a los agentes y observable la operación: roles acotados, memoria sustituible, skills con aprobación y métricas sin inventar datos.

- `V2.1-MEMORY-ROLES` — `READY`: memoria vigente, contexto por unit y skills explícitas.
- `V2.1-OBSERVABILITY` — `READY`, depende de roles: logs seguros, duración y uso por proveedor.
- `V2.1-EXECUTION-QUALITY` — `READY`, depende de ejecución segura: calidad ligada al candidato exacto.
- `HARNESS-PASSIVE-SECURITY-REVIEW` — `READY`: revisión de lectura tras las tres anteriores; no implementa fixes.

Pruebas: suites de knowledge, agents, usage, logs, storage y quality; no usar runtime real como fixture mutable.

## NILO-DISTRIBUTION-DOCUMENTATION

Prepara distribución entendible sin publicar todavía. Separa instrucciones actuales de historia de releases y deja la guía arquitectónica integral para cuando terminen las actualizaciones de Nilo.

- `DOC-PRIVATE-ORG-UPDATES` — `READY`: instalación y actualización para organizaciones privadas.
- `DOCUMENT-PRIVATE-RELEASE-UPDATES` — `READY`: recorrido privado con token de sólo lectura.
- `GH-FEEDBACK-TRIAGE` — `READY`: clasificar feedback y vincularlo a units; no implementar producto.
- `NILO-PRODUCT-ARCHITECTURE-DOCUMENTATION-WRITE` — `READY`, depende de cerrar las demás fases: crear guía humana integral y enlazarla desde README.

Pruebas: validar enlaces y rutas; `node --test test/install.test.mjs`; `git diff --check`.
