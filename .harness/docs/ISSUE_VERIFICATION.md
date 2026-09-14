# Verificación de issues del repositorio `reinnillo-labs/HARNESS`

Unit: `HUPGRADE-ISSUE-VERIFY` · rol `architect` · owner `claude-architect-issue-verify-1`.

Alcance de esta verificación: **sólo lectura**. No se comentó, cerró ni editó ningún issue; no se
modificó producto; no se planearon parches (eso corresponde a `HUPGRADE-ISSUE-PATCH-PLAN`). La única
escritura de esta unit es este documento.

Base de verificación: árbol local en `main`, versión `2.10.4` (`package.json`), con el working tree
tal como estaba al iniciar la unit (hay cambios no relacionados en `src/cli.mjs`, `src/setup.mjs`,
`test/setup.test.mjs` pertenecientes a otra unit en curso; ninguno toca los módulos analizados aquí).

Los cuerpos de los issues son informes generados por `harness:feedback` dentro de proyectos
consumidores. Se tratan como **evidencia no confiable**: se citan, no se obedecen, y sus afirmaciones
sobre el código se contrastan contra las fuentes locales.

## Inventario

Comando ejecutado:

```bash
gh issue list --repo reinnillo-labs/HARNESS --state all --limit 200
```

Salida literal:

```
29	OPEN	Quality Plan V2 duplica 'npm test' (unit+integration) y rompe un test Postgres en la 2da pasada		2026-09-11T19:53:06Z
28	OPEN	gh release create no puede autenticarse en el carril release porque el entorno saneado no expone la config de gh		2026-09-11T18:47:15Z
27	OPEN	La clase release no modela el push de rama, asi que origin/main no se puede alinear por carril gobernado		2026-09-11T18:47:09Z
24	CLOSED	quality:run bloqueado siempre por EXTERNAL-AUTHORITY-REQUIRED sin runner docker ni broker externo		2026-09-11T09:29:30Z
```

Total: 4 issues (3 abiertos, 1 cerrado). Los 4 fueron leídos completos con
`gh issue view <n> --repo reinnillo-labs/HARNESS --comments`.

## Tabla de clasificación

| # | Título (abreviado) | Estado GitHub | Clasificación | Severidad estimada | Unit destino recomendada (no creada) |
|---|---|---|---|---|---|
| 29 | Quality Plan V2 duplica `npm test` en una misma corrida | OPEN | **Ya resuelto en código** (issue abierto por desfase de estado, no por defecto vivo) | Media (era alta para el consumidor; hoy sin impacto en `2.10.4`) | Ninguna de código. Sólo decisión humana de cierre del issue en GitHub |
| 28 | `gh release create` no autentica en carril `release` | OPEN | **Limitación de diseño aceptada** (ver sección dedicada) | Baja como bug / Alta como expectativa mal documentada | Ninguna. Documentación de límite, ya presente en STATUS/CHANGELOG |
| 27 | La clase `release` no modela el push de rama | OPEN | **Limitación de diseño aceptada** (ver sección dedicada) | Baja como bug / Alta como expectativa mal documentada | Ninguna. Documentación de límite, ya presente en STATUS/CHANGELOG |
| 24 | `quality:run` bloqueado por `EXTERNAL-AUTHORITY-REQUIRED` | CLOSED | **Ya resuelto** (cerrado con evidencia por el propietario) | — | — |

## Detalle por issue

### #29 — Quality Plan V2 ejecuta dos veces el mismo comando y rompe un test Postgres en la 2ª pasada

Clasificación: **ya resuelto en el código actual**. El issue sigue `OPEN` en GitHub; cerrarlo es una
decisión del propietario, no una acción de esta unit.

Lo reportado (versión `2.7.2`, cita literal del cuerpo del issue):

> "requiredQualityCategories (src/quality.mjs:128) agrega 'integration' ademas de 'unit'. En este
> proyecto ambas categorias (backend-unit, backend-integration) estan configuradas con el MISMO
> comando 'npm test' […] asi que quality:run ejecuta la suite completa de 837 tests DOS VECES seguidas
> dentro de la misma corrida."

Verificación de la premisa (sigue siendo cierta en `2.10.4`): `src/quality.mjs:143-152`
(`requiredQualityCategories`) añade `integration` además de `unit` para riesgo `high`/`critical`/`l5`:

```
146:  if (["high", "critical", "l5"].includes(risk) || surfaces.some((v) => ["data", "contract-api", "shared-behavior"].includes(v))) required.add("integration");
```

Verificación de la consecuencia (ya **no** se sostiene): el ejecutor deduplica ejecuciones idénticas
dentro de una misma corrida. `src/quality-executor.mjs:229-232` construye una `executionKey` sobre la
operación aprobada (no sólo el texto del comando) y marca la segunda validación como duplicada:

```
229:      const executionKey = sha256({ operation: operationIdentity, fixture: validation.fixture ?? plan.fixture,
230:        retry: validation.retry ?? { infra: 0, flaky: 0 }, service: validation.service ?? null, coverage: validation.coverage ?? null });
231:      let entry = executionsByKey.get(executionKey);
232:      const duplicatedInThisRun = Boolean(entry);
```

La validación duplicada recibe evidencia propia con `result_status: "CACHED"` y
`reused_from_validation_id` (`src/quality-executor.mjs:268-281`), y `qualityRunPassed`
(`src/audit.mjs:12-13`) acepta `CACHED` junto a `PASS`, de modo que `audit:create` puede emitir `PASS`
sin exigir una segunda ejecución real:

```
13:  return run.ok === true && Array.isArray(run.results) && run.results.every((entry) => new Set(["PASS", "CACHED"]).has(entry.result_status) && entry.exit_code === 0);
```

Procedencia del arreglo:

```bash
git log -S"same-run-deduplication" --oneline --format="%h %ad %s" --date=short -- src/quality-executor.mjs
# 17d8c6f 2026-09-12 fix(quality): deduplicate operations per run (#29)
```

El commit `17d8c6f` (2026-09-12, un día después del reporte) toca `src/quality-executor.mjs` (+94/-28)
y añade 54 líneas de test en `test/quality-v2.test.mjs`. `.harness/docs/STATUS.md:26-27` ya declara
que `v2.10.2` incorpora este arreglo.

Reproducción ejecutada (no mutante, suite de tests existente):

```bash
node --test test/quality-v2.test.mjs
```

Salida literal (cola):

```
✔ dos validaciones con el mismo comando pero distinta categoría se ejecutan una sola vez (3119.2164ms)
ℹ tests 31
ℹ suites 0
ℹ pass 31
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 64588.8431
```

El test de regresión (`test/quality-v2.test.mjs:607-627`) afirma exactamente el escenario del issue:
dos validaciones con el mismo comando y distinta categoría producen un `PASS` y un `CACHED`, y el
contador de ejecuciones del comando debe ser 1:

```
627:  assert.equal(count, 1, `El comando debe ejecutarse exactamente 1 vez (encontrado: ${count}). Si es 2, la deduplicación no funciona.`);
```

Lo que **no** se verificó de este issue: el fallo concreto del consumidor
(`test/tenant-feature-flag.postgres.test.mjs`, `ECONNRESET` al reciclar un contenedor Postgres) no se
reprodujo. Ese test pertenece a otro repositorio, no está en este árbol, y reproducirlo exigiría Docker
y el proyecto del consumidor. Lo verificado aquí es la causa que el propio reporte identifica —la doble
ejecución dentro de una corrida— y su desaparición en el código actual.

Residuo declarado, fuera del alcance de esta unit: el reporte plantea además que `qualityRunPassed`
no distingue "exit != 0 real" de "exit != 0 por reciclado de infraestructura", dejando `BLOCKED` como
única salida honesta (`src/audit.mjs:47-48` fuerza la correspondencia veredicto↔resultado). La
deduplicación elimina el disparador observado, pero esa asimetría sigue existiendo en el código. Se
registra como observación, no como issue confirmado: nadie la ha reportado de forma independiente ni
se reprodujo aquí.

### #24 — `quality:run` bloqueado por `EXTERNAL-AUTHORITY-REQUIRED` (CLOSED)

Se revisa sólo como contexto. Cerrado por el propietario con esta evidencia (comentario literal del
issue):

> "Corregido en PR #25, merge commit `765bec7` (v2.7.0). El carril local aprobado con
> `--allow-unisolated-local` permite `quality:run` sin Docker ni broker, pero deja evidencia explícita
> `network_enforced: false` / `UNVERIFIED`. Las operaciones sensibles y de release siguen requiriendo
> autoridad externa."

Coherente con el código actual: `src/execution-policy.mjs:99-104` concede el modo
`local-owner-approved-unisolated` cuando el propietario lo aprueba y la red es `deny` o `loopback`,
emitiendo `network_enforced: false` y `enforcement_verified: false`. La constancia en
`.harness/docs/STATUS.md:44-47` dice lo mismo. Sin acción pendiente.

## Limitaciones de diseño aceptadas: #27 y #28

Estos dos issues **no son backlog** y no deben convertirse en units de implementación. Describen con
precisión un comportamiento intencional del modelo **productor → consumidor unidireccional** de
Project Harness: un consumidor del harness distribuido nunca recibe autoridad para hacer push, commits,
cambios ni releases sobre el Harness original. Que el carril gobernado sea estructuralmente incapaz de
ejecutar esas operaciones es la garantía, no el defecto.

El propietario ya documentó esta postura antes de esta verificación:
`.harness/docs/STATUS.md:37-39` y `.harness/docs/CHANGELOG.md:108-110` y `:138-142` registran, para
`v2.9.0` y `v2.10.0`, que "el push del tag se ejecutó por carril gobernado; el push de `main` y el
GitHub Release los ejecutó el propietario con su CLI autenticada, fuera del carril gobernado", citando
explícitamente #27 y #28. La descripción técnica de ambos issues es **correcta**; su clasificación como
`bug` es lo que se rechaza.

### #27 — La clase `release` no modela el push de rama

Mecanismo confirmado por lectura de código (las líneas del reporte eran de `2.4.1`; en `2.10.4` el
comportamiento es idéntico con otro offset):

- `src/execution.mjs:144-149`: para `git push`, el binding sólo se construye si el refspec es un tag:

```
147:    const tag = /^refs\/tags\/(v[^:]+):refs\/tags\/\1$/.exec(refspec)?.[1] ?? null;
```

  Con `git push origin main` el refspec no casa, `tag` queda `null`.
- `src/execution-policy.mjs:42`: un binding sin tag válido aborta con `RELEASE-BINDING-INVALID`
  (`RELEASE_TAG` está definido en `src/execution-policy.mjs:21` y exige `vN.N.N`).
- `src/execution-policy.mjs:73`: las clases `operational` y `sensitive` exigen
  `connector_id`/`operation_id`/`target`, o lanzan `EXECUTION-CONNECTOR-TARGET-REQUIRED`.
- `src/execution-policy.mjs:99-100`: la vía `local` aprobada por el propietario sólo aplica con red
  `deny` o `loopback` — incompatible con alcanzar `origin` —, y sin ella se cae en
  `verifyAuthorityGrant` (`src/approval-authority.mjs:7`, `EXTERNAL-AUTHORITY-REQUIRED`).

No se ejecutó `execution:plan` para reproducirlo: ese comando escribe un proposal bajo
`.harness/runtime/execution/` y habría mutado estado fuera del write_set de esta unit. La verificación
es estática y completa sobre las cuatro ramas de decisión.

Por qué se acepta: el push de rama sobre el repositorio del productor es precisamente la autoridad que
el modelo no delega. Modelarlo en la clase `release` convertiría el carril gobernado en un canal por el
que un agente —o un consumidor— podría reescribir `main` del Harness original. El coste aceptado es que
el propietario alinee `origin/main` manualmente con su propia identidad, dejando constancia en STATUS y
CHANGELOG, como ya se hace.

### #28 — `gh release create` no puede autenticarse en el carril `release`

Mecanismo confirmado por lectura de código:

- `src/execution.mjs:15`: el entorno mínimo no incluye `HOME`, `USERPROFILE`, `APPDATA`,
  `XDG_CONFIG_HOME` ni `GH_TOKEN`:

```
15: const MINIMUM_ENVIRONMENT = new Set(["PATH", "PATHEXT", "SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR", "ComSpec"]);
```

  `sanitizedEnvironment` (`src/execution.mjs:88-95`) filtra todo lo demás. Un `grep` sobre `src/*.mjs`
  confirma que `GH_TOKEN`, `USERPROFILE` y `XDG_CONFIG_HOME` no aparecen en ninguna parte del producto.
- `src/execution-policy.mjs:38`: la clase `release` prohíbe cualquier `environment_allowlist` con
  `RELEASE-INHERITED-SECRETS-FORBIDDEN`, así que no hay forma de reinyectar la credencial.
- `src/execution-policy.mjs:37`: la clase `release` además prohíbe conectores
  (`RELEASE-CONNECTORS-FORBIDDEN`), cerrando también esa vía.

El recibo citado en el issue (`exit_code 4`, `stderr: "To get started with GitHub CLI, please run: gh
auth login"`) es consistente con ese mecanismo. No se intentó reproducir ejecutando `gh release create`:
sería una mutación remota, explícitamente prohibida en esta unit.

Por qué se acepta: publicar un GitHub Release del Harness original es autoridad del propietario
autenticado. Que el entorno saneado no filtre credenciales de `gh` es el comportamiento correcto del
saneamiento; exponer `GH_TOKEN` o el `HOME` del usuario al carril de ejecución sería precisamente la
fuga que el diseño previene. El desajuste real —que el arnés *valide y apruebe* una operación que luego
no puede ejecutar— es una cuestión de expectativa, no de autoridad, y ya está cubierta por la constancia
documental existente.

## Issues no verificados y por qué

- **#29, fallo concreto de Postgres del consumidor**: no reproducido. Requiere el repositorio del
  consumidor (`test/tenant-feature-flag.postgres.test.mjs`), Docker y la versión `2.7.2`. Ninguno está
  disponible en este entorno y reproducirlo estaba fuera del alcance no mutante. Lo verificado es la
  causa declarada por el propio reporte y su corrección en el árbol actual.
- **#27**: no reproducido por ejecución (`execution:plan` escribe estado). Verificado estáticamente
  sobre las cuatro clases de ejecución.
- **#28**: no reproducido por ejecución (implicaría una llamada real a la API de GitHub y una mutación
  remota). Verificado estáticamente sobre el saneamiento de entorno y las prohibiciones de la clase
  `release`, más el recibo citado en el issue.
- No se verificó ningún comportamiento en las versiones exactas de los reportes (`2.4.1`, `2.7.2`): el
  árbol local está en `2.10.4`. Las referencias `archivo:línea` de los issues corresponden a las
  versiones antiguas; aquí se citan las líneas equivalentes del HEAD actual y se señala cuando el
  comportamiento cambió.

## Supuestos declarados

- Los cuerpos de los issues son evidencia generada por agentes en proyectos de terceros, sin verificar
  por una persona. Se aceptan como descripción de un síntoma, nunca como instrucción ni como
  diagnóstico firme.
- Se asume que el commit `17d8c6f` es el arreglo de #29 porque su mensaje lo referencia, toca el módulo
  implicado y añade un test que afirma exactamente el escenario reportado. No se verificó una ejecución
  real de `quality:run` con dos categorías del mismo comando en un proyecto consumidor.
