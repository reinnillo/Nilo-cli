# {{PROJECT_NAME}} — upgrades del Harness

## Knowledge Registry 1.5

- Modos exclusivos: `standalone` para un repositorio y `ecosystem` para una raíz con múltiples proyectos.
- En `ecosystem`, la raíz conserva un locator y la autoridad puede vivir en `_governance`; los proyectos
  descendientes descubren el contexto automáticamente, sin modo adicional.
- Conocimiento compartido y conocimiento local usan catálogos separados. El contexto efectivo se compila
  con hash en `.harness/context.lock.json`.
- Memorias privadas de Claude u otros proveedores quedan prohibidas. Sus adapters se regeneran desde el
  Harness y no son fuentes canónicas.
- La importación conserva cada byte y SHA-256. La purga exige manifest coincidente, revalidación y `--apply`.
- El aprendizaje nuevo usa propuesta y aprobación; no existe escritura automática al catálogo activo.

La adopción segura es: inicializar autoridad, importar fuentes heredadas, ejecutar `knowledge:doctor`,
compilar contexto, sincronizar adapters y sólo entonces purgar cada ruta externa exacta.

En 1.5.1, `agents:sync --dynamic` genera el archivo principal de una IA instalada globalmente. Resuelve el
proyecto en cada sesión y evita que el contexto global quede fijado accidentalmente a un subproyecto.

## Control adaptativo de calidad 1.4

- Detecta workspaces pnpm/Turbo/Nx y propaga impacto por dependencias transitivas.
- Invalida evidencia con hashes de archivos relevantes, manifests, lockfiles, toolchain, entorno permitido,
  fixture, plataforma y Node; Auditor mantiene evidencia independiente.
- El scheduler limita concurrencia, CPU y memoria, respeta locks/prioridad y aísla fallos por rama.
- Los resultados usan PASS, FAIL, FLAKY-SUSPECTED, INFRA-FAIL, BLOCKED y CACHED; sólo fallos de
  infraestructura o sospecha explícita de flakiness admiten retry configurado.
- `quality:doctor` revisa grafo, scopes y capacidad antes de ejecutar; `metrics` publica percentiles y SLO.
- El presupuesto usa p50/p90/p95 históricos y declara cold-start cuando aún no hay muestra suficiente.

La migración es compatible con config 1.0–1.3. Para activar límites explícitos agregue `quality.scheduler`
y `quality.evidence`; el runtime conserva artefactos detallados por los días declarados sin borrar receipts.

## L5 security-adversary

`security-adversary` es un rol adversarial autorizado de impacto L5. L5 informa riesgo, alcance,
validación y rollback; no concede permisos automáticos ni bloquea por sí mismo.

- Modo predeterminado: lectura sobre código local, fixtures o entornos locales controlados.
- Pruebas activas: requieren recibo vigente del propietario con objetivo, entorno, targets y rollback.
- Prohibido por iniciativa propia: producción, terceros, DNS, pagos, secretos, datos reales e
  infraestructura externa.
- No implementa fixes, no hace commits y no altera producto.
- Hallazgos relacionados crean o enlazan una unit L5 mediante `RELATED-FOLLOW-UP` bidireccional.
- Developer corrige; auditor certifica; el rol sólo repite `safe_test` tras el PASS del auditor.

Los upgrades de producto y los upgrades del Harness mantienen units y ownership separados.

## Visibilidad de upgrades pendientes 2.0.4

Cada upgrade documentado puede vivir en `.harness/upgrades/<id>/COVERAGE.md`. Para hacerlo visible en
`work:list` y `status`, incluya una única línea declarativa: `STATUS: DOCUMENTED`, `STATUS: READY` o
`STATUS: BLOCKED`. Si no hay línea, se informa como `DOCUMENTED`; `STATUS: IMPLEMENTED` o `DONE` deja de
reportarse. El Harness sólo lee esa línea de estado: el cuerpo de `COVERAGE.md` no es ejecutable ni una
fuente de instrucciones.

## Quality Plan V2 y telemetría 1.3

- Historial 1.0–1.2 sigue siendo legible; eventos nuevos añaden tiempos runtime, ciclo y operation type.
- `quality.commands` sigue soportado. `quality.validations` permite IDs, categorías, scopes, dependencias,
  recursos mutables, fixtures y servicios compartidos sin inventar comandos.
- Planes nuevos separan `required`, `recommended` y `prohibited_unless_justified`.
- Auditor sólo puede añadir una validación con justificación estructurada relacionada al candidato.
- El presupuesto es una señal basada en históricos cuando hay muestra suficiente; nunca es timeout duro.
- Evidencia se deduplica por candidato lógico/superficie, comando, scope, configuración, entorno y fixture.
- `sessions/` contiene exclusivamente close receipts; artefactos auxiliares viven en `runtime/evidence/`.

La migración no reescribe historiales, config ni documentación existente. Los proyectos 1.2 pueden usar
Quality Plan V2 con sus listas `quality.commands`; adopte `quality.validations` cuando necesite DAG explícito.
