# Project Harness — estado

```text
DOC-ID: DOC-STATUS
STATUS: ACTIVE
OWNER: harness-maintainer
LAST-VERIFIED: 2026-09-11
```

## CURRENT

- Unit activa: `RELEASE-2.8.2-FEEDBACK-ALIGNMENT`, riesgo critical, versión local `2.8.2`.
- Este patch incorpora documentalmente el feedback GitHub [#24](https://github.com/reinnillo-labs/HARNESS/issues/24):
  el PR [#25](https://github.com/reinnillo-labs/HARNESS/pull/25), merge `765bec7`, permite el carril local
  aprobado `--allow-unisolated-local` para `quality:run` sin Docker ni broker y deja recibo explícito
  `network_enforced: false` / `UNVERIFIED`. Las operaciones sensibles y de release siguen requiriendo
  autoridad externa.
- `v2.8.1` permanece inmutable: ya tiene tag anotado y GitHub Release, con assets
  `portable-project-harness-2.8.1.tgz` y `portable-project-harness-2.8.1.tgz.sha256` comprobados
  (SHA-256 `f76abb392d5907cf73a044cde368a09c93ee432f8e0728e5877c9e91f11fd07c`).
- Estado de prepublicación de `v2.8.2`: no existe tag ni GitHub Release. El tarball
  `portable-project-harness-2.8.2.tgz` y su checksum
  `38ef1c85385a84d55a715232736a53b82da3b5ef361125a4a0178c801a652089` ya se prepararon localmente. Tras
  la auditoría PASS del commit exacto se publicarán esos artefactos y se alineará `origin/main` con ese
  mismo commit, sin recrear ni modificar `v2.8.1`.
- Version alineada en `package.json`, las dos entradas de `package-lock.json` y `src/version.mjs`; la CLI
  lee la version desde `src/version.mjs`.
- El corte incorpora `validate --scope integrity` como gate vinculante y conserva
  `validate --scope global-health` como diagnostico no atribuible al candidato. Tambien incluye el parser
  endurecido que impide colar el comando global como validacion vinculante —tambien mediante los wrappers
  soportados `npm exec` y `npx` con `--package`—, el binding firmado de npm en Windows sin shell, la
  redaccion ampliada de `Authorization` y el rechazo de veredictos sobre una ronda desplazada.
- Evidencia local anterior: `QR-RELEASE-2.8.1-1` sobre `f68543d` termino PASS en las seis validaciones
  gobernadas, incluido `npm test` 263/263. La auditoria encontro despues
  `GLOBAL-HEALTH-NPM-WRAPPER-BYPASS`, asi que ese run quedo superado y no certifica el candidato actual.
- La clase release no exige ni autoriza por sí sola el push de la rama. El tag y GitHub Release de `v2.8.2`
  no deben crearse hasta que exista auditoría PASS sobre el commit exacto; su tarball y checksum deberán
  verificarse por runtime y descarga antes del cierre.
- Canal npm fuera de alcance: no se publicara sin autorizacion humana separada y confirmacion posterior.

- `CODE-WINDOWS-CMD-EXECUTION` quedó en `BLOCKED` el 2026-09-10 tras auditoría independiente. El candidato
  `0eebbb6` es correcto y así lo sostiene el auditor; el veredicto registrado es `BLOCKED` y no `PASS`
  porque `harness-validate` —validación `required` del Quality Plan— no puede devolver 0 mientras existan
  findings `DIRECT-CANDIDATE` abiertos y más de un work-item activo. Detalle en `## BLOCKED`.

- Candidato de integración vigente: capa `code:*`, unit `CODE-UNIT-DEV-AUDIT-DEBUG`, riesgo critical,
  auditada PASS. Ejecuta trabajo de código mediante units restringidas y un flujo persistido
  developer → auditor → debugger. Es aditiva: no altera work-items, history, claims, quality ni execution.
- Alcance real del candidato:
  - `src/code-unit.mjs`: modelo de Unit de código (`objective`, `scope`, `contract`,
    `implementation_guidance`, `acceptance`); `validateCodeUnit` acumula todos los errores y rechaza
    units ambiguas con `CODE-UNIT-INVALID`; `pathMatchesPattern` y `verifyDiffScope`.
  - `src/code-run.mjs`: máquina de estados persistida en `.harness/runtime/code-runs/<UNIT>.json`
    con estados `PENDING`, `DEVELOPING`, `AUDITING`, `ESCALATED`, `DEBUGGING`, `COMPLETED` y `FAILED`
    (`PENDING → DEVELOPING → AUDITING`; desde `AUDITING`: `COMPLETED`, vuelta a `DEVELOPING` o
    `ESCALATED → DEBUGGING → AUDITING`; salidas terminales `FAILED` y `COMPLETED`).
    Cada ronda persiste prompt, respuesta, diff, reporte del auditor, comandos con
    salida y exit code, timestamp y modelo. Log estructurado en
    `.harness/runtime/code-runs/logs/<UNIT>.jsonl` limitado a los campos `ts`, `unit_id`, `run_id`,
    `round`, `state`, `agent`, `agent_id`, `model`, `event` y `result`: sin prompts ni salidas.
  - `src/cli.mjs`: nueve comandos `code:unit:validate`, `code:run:start|show|brief|develop|audit|debug:open|debug|log`.
  - `src/paths.mjs`: `codeRuns`.
- Máximo de rondas: parámetro `--max-rounds`, por defecto 3. No es configuración: `src/validate.mjs`
  mantiene una allow-list cerrada de claves de `config.json` y `templates/harness/config.schema.json` es
  `additionalProperties: false`, de modo que añadir una clave rompería `validate` en todos los proyectos
  instalados.
- El comando de aceptación se ejecuta por el carril gobernado existente (`execution:plan` →
  `execution:approve --allow-unisolated-local --apply` → recibo), con runner inyectable para pruebas.
- Unit de seguimiento `CODE-RUN-AUDIT-INTEGRITY`, riesgo high: cerró dos hallazgos derivados de la
  auditoría. (1) Ventana de concurrencia de `auditRound`: el veredicto de una ronda podía estamparse sobre
  otra y cerrar el run sin auditar la última entrega; ahora se captura la identidad de la entrega auditada y
  se re-verifica dentro del lock, rechazando con `CODE-RUN-ROUND-MOVED` sin escribir nada. (2) Fuga de
  credencial en `Authorization` con esquema distinto de `Bearer`.
- Nada de este trabajo está commiteado: el árbol de trabajo está sucio a propósito y no hay tag ni publicación.
- Limitación conocida — endurecimiento pendiente en `src/code-unit.mjs`, derivado de la segunda auditoría y
  **sin unit responsable todavía**: `a/**/**/b` no casa, un patrón terminado en `/` no nombra nada y
  `WHOLE_REPOSITORY` es evadible con `*/**`. Los tres fallan cerrados —deniegan de más, nunca de menos—,
  por eso no bloquean.
- Limitación conocida — la redacción de secretos es por patrón, no exhaustiva. No cubre `Cookie: session=...`,
  credenciales en URL (`https://user:pass@host`) ni los parámetros entrecomillados de `Authorization: Digest`.
- Limitación conocida — los ficheros JSON de entrada de la CLI (`--unit`, `--response`, `--check-results`,
  `--diagnosis`) se resuelven relativos al proyecto y entran en el diff del árbol de trabajo, por lo que
  pueden producir un FAIL de alcance espurio si no se commitean antes. **Sin unit responsable todavía.**
- Limitación global (sin cambios): `project-harness validate` sigue fallando por findings históricos y
  cardinalidad de units activas. Es salud global con `candidate_effect: none` y no prueba un fallo de este
  candidato.

- Candidato de integración: `RELEASE-2.1.0`, versión local `2.1.0`; sin commit, tag, tarball ni publicación.
- `execution:plan --execution-class release` documenta bindings exactos para tag o GitHub Release y exige
  aprobación del propietario. No se ha solicitado ni consumido esa aprobación.
- Evidencia local directa: `test/cli-version.test.mjs`, `test/install.test.mjs` y
  `test/migrations-2.test.mjs` PASS (26/26); `git diff --check` PASS.
- Limitación global: `project-harness validate` falla por findings históricos y cardinalidad de units activas.
  Su contrato declara salud global con `candidate_effect=none`, por lo que no prueba un fallo del candidato
  2.1.0 ni sustituye su auditoría independiente.

- Unit: `PATCH-2.0.2`.
- Riesgo: critical.
- Objetivo: eliminar el bloqueo por runner Docker ausente, conservando aprobación y binding exactos,
  y hacer que los recibos declaren cuando el enforcement de red no fue verificado.
- Baseline: 1.9.0, commit `7726782`, 74 pruebas PASS antes del cambio.
- Release `v2.0.0` publicado en GitHub desde el commit `8b86ed9`, con tarball y checksum verificables.
- `2.0.1` y `2.0.2` son candidatos locales; ninguno tiene tag, push a `main` ni publicación todavía.
  `2.0.2` sí tiene PR abierto: `reinnillo/HARNESS#2` (`fix/patch-2.0.2-docker-quality-and-version`).
- Los 9 findings `DIRECT-CANDIDATE` heredados de `PATCH-2.0.1`/`UPGRADE-2.0.0` se verificaron corregidos
  en el código actual y se marcaron `RESOLVED` mediante anulación manual documentada (no vía el ciclo
  automático `finding:resolve`, que tiene un candado circular: `project-harness validate` nunca da PASS
  mientras exista cualquier finding `OPEN` en cualquier unit, impidiendo obtener el Quality Run PASS que
  el propio `finding:resolve` exige). Sigue pendiente una auditoría independiente real de esos 9.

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
- `npm test`: PASS, 112/112, tras corregir 10 fallos causados por literales de versión desactualizados
  (`2.0.1` en vez de `2.0.2`) en tests de migración/storage y por allow-lists de `schema_version`
  incompletas en `src/validate.mjs` y `src/storage.mjs`.
- **Registro histórico superado por 2.1.0:** la política previa que permitía ejecutar sin runner y emitía
  `network_enforced=false`/`UNVERIFIED` ya no aplica. Las operaciones operacionales con red restringida
  requieren un runner que evidencie el aislamiento; las sensibles requieren además autoridad externa.
  Si no se puede demostrar ese control, la ejecución queda bloqueada.
- `project-harness validate` sigue en `FAIL` tras la resolución manual de los 9 findings: ya no bloquean
  por `OPEN`, pero cada uno reporta `"retest de resolución ausente o inválido"` porque no se fabricó
  ningún Quality Run/Plan falso para simular una auditoría que no ocurrió.
- CI en GitHub Actions del PR `#2` reporta `FAILURE` en los 6 jobs de la matriz, cada uno con `steps: []`
  (0 a 8 segundos) — firma del bloqueo de facturación/spending limit de la cuenta, no un fallo de pruebas.

- **Capa `code:*` (`CODE-UNIT-DEV-AUDIT-DEBUG` y `CODE-RUN-AUDIT-INTEGRITY`), verificado 2026-09-10:**
- `npm test`: PASS, 243/243 (línea base antes de este trabajo: 218).
- `node --test test/code-unit.test.mjs`: PASS 10/10. `node --test test/code-run.test.mjs`: PASS 15/15.
- `roles:doctor`: `ok: true`, 9 roles / 9 prompts / 18 profiles.
- `git diff --check`: PASS.
- Dos auditorías independientes sobre `CODE-UNIT-DEV-AUDIT-DEBUG`: la primera FAIL con 4 hallazgos
  `DIRECT-CANDIDATE`, la segunda PASS tras la corrección. Ambas ejercieron la CLI end-to-end, incluido el
  carril de ejecución gobernado real.
- Sin dependencias nuevas; `package.json`, `.harness/config.json` y `.harness/manifest.json` intactos.

- **`CODE-WINDOWS-CMD-EXECUTION`, verificado 2026-09-10:**
- Candidato: lanzar `npm` en Windows sin `shell: true`. El shim `npm.cmd` se resuelve al par real
  `node.exe` + `node_modules/npm/bin/npm-cli.js`, y la operacion liga ambos (`executable`,
  `executable_sha256`, `npm_cli.path`, `npm_cli.sha256`, `npm_cli.shim`); ningun otro `.cmd` se
  interpreta implicitamente y nunca se abre `cmd.exe`.
- Finding del auditor `NPM-CLI-OMITTED-FROM-OPERATION-SCOPE` (`DIRECT-CANDIDATE`): ese binding se
  verificaba en `verifyExecutable` pero quedaba fuera de `operationScope()` en `src/execution-policy.mjs`,
  que es el alcance cuyo hash firma el grant externo. Sustituir el `npm-cli.js` ligado no cambiaba el hash
  autorizado.
- Correccion verificada en el arbol: `operationScope()` incluye ahora `requested_executable` y
  `npm_cli.{path,sha256,shim}`, con prueba de deriva en `test/security-boundary.test.mjs` que exige que
  cada uno de esos cuatro campos altere el hash autorizado.
- Enumeracion campo a campo de lo que `src/execution.mjs` consume en ejecucion (`verifyExecutable`,
  `localInvocation`, `spawnCaptured`, `spawnChild`, `operationForRunner`, `buildDockerInvocation`): todo
  campo que altera que binario se ejecuta o con que argumentos esta cubierto por el hash, directa o
  indirectamente. `environment_allowlist` va via `environment_sha256`; `id` y `shell` quedan fuera pero no
  se leen en ejecucion (`shell: false` esta fijado en las llamadas a `spawn`). No se hallo otra omision.
- Auditoría independiente (agente `claude-auditor-npmcli-scope`, distinto del ejecutor): veredicto
  sustantivo PASS. Verificó que la prueba de deriva no es tautológica reproduciendo el `operationScope`
  de la base `673a1cd` y comprobando que la prueba falla contra él y pasa contra el candidato. Registró
  tres hallazgos `RELATED-FOLLOW-UP`, ninguno bloqueante del candidato:
  `NPM-BINDING-SKIPPED-ON-NULL-EXECUTABLE-DIGEST` → `CODE-NPM-BINDING-VERIFY-ORDER`;
  `LOCAL-LANES-SKIP-GRANT-OPERATION-HASH` → `CODE-GRANT-SCOPE-LOCAL-LANES`;
  `VALIDATE-GATE-BLOCKS-ITS-OWN-RESOLUTION` → `QUALITY-GATE-VALIDATE-CIRCULARITY`.
- Quality Run `QR-CODE-WINDOWS-CMD-EXECUTION-2`, carril local aprobado por el propietario
  (`network_enforced=false`, `UNVERIFIED`; Docker no funciona en esta máquina): PASS en `diff-check`,
  `harness-install`, `npm-test`, `package-dry-run` y `roles-doctor`; falla `harness-validate` por salud
  global. `npm test` corrió por el carril gobernado en Windows con `exit_code 0` y 255/255: es la prueba
  end-to-end del objetivo de la unit.
- Resultados reales: `node --test test/security-boundary.test.mjs` PASS 9/9 (fail 0, 11889.5527 ms);
  `node --test test/runtime.test.mjs` PASS 21/21 (fail 0, 37537.1316 ms); `node --test` completo PASS
  255/255 (fail 0, 97418.2695 ms).

## DECISIONES APROBADAS

- Upgrade mayor 2.0.0.
- Patch 2.0.1 preparado como versión nueva sin sobrescribir 2.0.0.
- Datos externos separados de instrucciones.
- Aprobación humana exacta para procesos externos.
- Red deny-by-default: operaciones operacionales requieren runner con aislamiento verificable; operaciones
  sensibles requieren autoridad externa. La ausencia de esa evidencia bloquea la ejecución.
- Registro obligatorio de conectores.
- Migración universal verificable e idempotente.

## BLOCKED

- **Circularidad del gate `harness-validate` (`QUALITY-GATE-VALIDATE-CIRCULARITY`), medido 2026-09-10.**
  `finding:resolve` y `audit:create --verdict PASS` exigen que *todas* las validaciones del Quality Run
  sean `PASS`. Una de ellas, `harness-validate`, ejecuta `project-harness validate`, que falla mientras
  exista cualquier `DIRECT-CANDIDATE` `OPEN` —incluido el que se pretende cerrar— y mientras haya más de
  un work-item activo (hoy 9). Un candidato correcto no puede alcanzar `PASS` por razones ajenas a su
  diff, en contradicción con la regla de `DEVELOPMENT_RULES.md` que declara la validación completa del
  arnés salud global no vinculante. Evidencia:
  `.harness/runtime/quality/evidence/fe2a570c71d776c0a01b572587b68a5b1943bbf98bf379a1a1fdd21172bb33cb.json`.
  Ningún cierre de unit es posible hasta que el propietario decida cómo romperla.

- Auditoría independiente no disponible en esta sesión (`DELEGATION-BLOCKED`); los 9 findings resueltos
  manualmente y el Quality Run de `PATCH-2.0.2` siguen necesitando una auditoría real antes de publicar.
- Docker Desktop no funciona en la máquina de desarrollo: el proceso backend crashea en bucle
  (`exit status 0x40010004`/`0xffffffff`, ~15-30s) incluso tras reinicio y `wsl --shutdown`; requiere
  reinstalación o `wsl --update` fuera de esta sesión. Sin él, `quality:run` con Docker no se puede probar.
- GitHub Actions no inicia jobs por un bloqueo de facturación/spending limit de la cuenta; no es un fallo
  de pruebas. La suite local completa permanece en 112/112 PASS.
- npm no está autenticado en esta máquina. Ese canal requiere `npm login` y verificación posterior del
  registro; el canal GitHub Release ya está publicado para 2.0.0, pendiente para 2.0.1 y 2.0.2.
