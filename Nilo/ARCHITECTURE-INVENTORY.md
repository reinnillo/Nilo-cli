# Inventario de `src` antes de la reorganización

Fecha: 2026-09-15. Este inventario es una vista técnica derivada; la autoridad
del producto sigue siendo `knowledge/` y el estado instalado sigue siendo
`.Nilo/`.

## Evidencia de acoplamiento previa

`test/quality-v2.test.mjs` pasa contra el árbol plano. El recorrido estático
mostró `quality-executor -> execution -> install`; por tanto el ejecutor de
calidad conoce ejecución y ésta conoce instalación. No hay ciclos de ESM
detectados en el grafo actual, pero esa dirección hace difícil imponer límites.
También `agents -> work-items -> roles` concentra agentes, gobierno del trabajo
y roles en la misma capa plana.

## Inventario

| Módulos | Responsabilidad | Estado `.Nilo` leído/escrito | Consumidores CLI / pruebas | Riesgo de acoplamiento |
| --- | --- | --- | --- | --- |
| `cli` | Parseo, despacho y presentación de todos los comandos | indirecto | `bin/nilo`, `install`, `setup` | importa todos los dominios |
| `paths`, `files`, `json`, `lock`, `git` | paths seguros, I/O, JSON/hash, locks y Git | cualquier ruta del estado | casi todos los dominios | infraestructura plana reutilizada sin frontera |
| `version` | versión del producto | manifiesto indirecto | `--version`, instalación, pruebas release | usado como utilidad transversal |
| `catalog`, `templates` | catálogo y render de plantillas | plantillas de instalación | init/upgrade | estaba mezclado con instalación |
| `install`, `uninstall`, `setup`, `migrations`, `legacy-migration` | ciclo de vida, setup, upgrade y compatibilidad | árbol instalado, manifest, runtime/upgrades | init, setup, uninstall, upgrade, legacy:migrate | ejecución y calidad importaban instalación |
| `doctor`, `filesystem-doctor`, `validate`, `package-verify` | diagnóstico, esquema, empaquetado y límites | config, manifest y filesystem | doctor, validate, filesystem:doctor, npm | validación mezclada con comandos y packaging |
| `knowledge`, `knowledge-facts`, `exploration` | conocimiento estructurado, hechos, exploración y vistas humanas | knowledge, docs, context lock | knowledge:*, context, project:explore | dependencias desde instalación y agentes |
| `roles`, `role-requirements`, `agents`, `capabilities`, `connectors` | roles, sesiones, delegaciones, capacidades e integraciones | roles, prompts, ownership, runtime/agents, capabilities, connectors | roles:*, agents:*, session:*, delegation:*, skills:*, connectors:* | agentes dependían directamente del trabajo |
| `work-items`, `work-plan`, `unit-definition`, `unit-storage`, `claims`, `history`, `handoff` | unidades, plan, ownership temporal, historial y handoff | work, claims, history, sessions | work:*, claim, heartbeat, release, history:* | usa roles/knowledge y era consumido por agentes, calidad y ejecución |
| `execution`, `execution-policy`, `code-run`, `code-unit`, `workspace-graph` | propuestas, política, runners, unidades de código y grafo de workspace | runtime/execution, code-runs, work | execution:*, code:*, context:build | `execution -> install` y `quality-executor -> execution` |
| `quality`, `quality-coverage`, `quality-executor`, `quality-validations`, `quality-doctor` | planes, validaciones, cobertura, runner y diagnóstico de calidad | runtime/quality, config | quality:* | cruza trabajo, ejecución e instalación |
| `storage`, `telemetry`, `logs`, `metrics`, `usage`, `harness-feedback` | storage, señales, telemetría, logs, métricas y uso | storage, telemetry, runtime | storage:*, logs:*, metrics, usage:*, feedback | storage dependía de conocimiento y migraciones |
| `findings`, `receipts`, `audit`, `close`, `security`, `approval-authority` | hallazgos, receipts, auditoría, cierre y autorización | runtime/findings, security, sessions | finding:*, audit:*, close*, security:* | auditoría conoce trabajo, roles, historial y halloff |
| `consumer-status`, `dashboard` | modelo de estado público y dashboard | lectura de work/config | status:consumer, dashboard | dashboard dependía del consumidor; no debe ser dependencia de instalación |

Las pruebas con cobertura directa están en `test/`: cada familia conserva el
prefijo del módulo (`quality-*.test`, `work-*.test`, `knowledge*.test`,
`agents-skills.test`, `runtime.test`, `storage.test`, `install.test`,
`dashboard.test`, etc.). La prueba arquitectónica añadida con la reorganización
convierte estos límites en una regla ejecutable.

## Estructura objetivo justificada

`cli/` contiene sólo borde de proceso; `core/` sólo infraestructura y
contratos de ruta; los demás directorios agrupan las familias de la tabla. No
se crea `exploration/` separado: su única autoridad es conocimiento y no tiene
suficientes módulos para una frontera propia. Tampoco se crea un directorio
vacío de UI adicional: `ui/` tiene dashboard y consumer status.
