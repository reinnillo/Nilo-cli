# Project Harness — releases

```text
DOC-ID: DOC-RELEASES
STATUS: ACTIVE
OWNER: Project Harness
LAST-VERIFIED: 2026-09-13
```

- Candidato local pendiente: `v2.10.2`. Aún no tiene tag, GitHub Release, tarball remoto ni checksum
  publicado. Introduce `code_unit` persistida y obligatoria para cambios de código, rechazo de `--unit`
  externo/legacy, scopes alineados con el work item y trazabilidad de cada ronda mediante claim activo y
  delegación `DISPATCHED` del mismo rol. `v2.10.1` continúa siendo el último release publicado.
- Último release publicado: `v2.10.1`, tag y GitHub Release sobre
  `bd034935ce8ac0c5f0183923f1c5fa5d8b599d45`, sin draft ni prerelease.
- Assets verificados: `portable-project-harness-2.10.1.tgz` (242730 bytes) y
  `portable-project-harness-2.10.1.tgz.sha256` (102 bytes); SHA-256
  `ac0b914ccff28ec9cb95b3be91131a3060543100c58abebe8f7981ebac4ee3ba`, idéntico en el tarball remoto y
  en el `.sha256` publicado.
- Contenido de `v2.10.1`: corrige [#29](https://github.com/reinnillo-labs/HARNESS/issues/29):
  `quality:run` deduplica operaciones idénticas dentro de una corrida, reutiliza su resultado por categoría
  y mantiene independientes las operaciones distintas. Sincroniza `package.json`, ambas entradas de
  `package-lock.json` y `src/version.mjs` en `2.10.1`. Los tests llegan a 279/279 PASS.
- `v2.10.0` es un release histórico inmutable: tag y GitHub Release sobre
  `f8aef2a2999426fd521f390fdb9eaef4ae948f52`; `origin/main` está un commit por delante
  (`2d1208e08657435668d420bc321c90f7120a4112`, cierre de la unit) y lo contiene. Publicado el
  `2026-09-12T03:54:33Z` por `reinnillo`, sin draft ni prerelease.
- Assets verificados: `portable-project-harness-2.10.0.tgz` (241341 bytes) y
  `portable-project-harness-2.10.0.tgz.sha256` (102 bytes); SHA-256
  `ad6698405482be27a85098bd306d417d2385daf54b79cf183d97969ef0a41192`, idéntico en el tarball local, en el
  descargado del release y en el `.sha256` publicado. Evidencia:
  `.harness/runtime/release-verification/v2.10.0.json`.
- Canal de publicación de `v2.10.0`: el push del tag se ejecutó por carril gobernado. El push de `main` y el
  GitHub Release los ejecutó el propietario con su CLI autenticada, fuera del carril gobernado: ninguna
  clase de ejecución modela el push de rama (issue [#27](https://github.com/reinnillo-labs/HARNESS/issues/27))
  y `gh` no puede autenticarse bajo el entorno saneado de la clase `release` (issue
  [#28](https://github.com/reinnillo-labs/HARNESS/issues/28)).
- Contenido de `v2.10.0`: migra el `schema_version` de las units abiertas en `upgrade`, expone
  `work:definition-report` para clasificar conformidad sin modificar, y añade señales de sobredimensión
  en `work:add` (advisory). Sincroniza `package.json`, ambas entradas de `package-lock.json` y
  `src/version.mjs` en `2.10.0`. Los tests llegan a 278/278 PASS.
- `v2.9.0` es un release histórico inmutable: tag y GitHub Release sobre
  `3adfa6ca9e7023dfb51cf6132ec10a15afd7c3a6`, con `portable-project-harness-2.9.0.tgz` (238585 bytes) y
  su `.sha256`; SHA-256 `d2094c251bae11301a1254e390a62b31fb1ead06b517d69fe3dc14a69cd9aa8c`. Contenido: enlaza
  el modelo y el nivel de razonamiento al rol; cada rol declara su *tier* agnóstico del proveedor, cada
  proveedor mapea sus modelos a esos tiers, y `delegation:add` exige coherencia con `DELEGATION-MODEL-MISMATCH`
  si no la hay. Cambia `model_policy` de `recommendation-only` a `profile-binding` y retira
  `CODEX_SOL_RESEARCH_ROLES`.
- `v2.8.3` es un release histórico inmutable: tag y GitHub Release sobre
  `028e4269f5d2dfd4f002e9bd31d453339c659934`, con `portable-project-harness-2.8.3.tgz` (234724 bytes) y
  su `.sha256`; SHA-256 `f31be34a75e1a814f96a3d19b00b249c826fc3fb7159cf9faf0b86ebb3881e4e`.
- `v2.8.2` es un release histórico inmutable: tag y GitHub Release sobre
  `6430b67e7e316545cf2b766caa7c73687a191654`, con `portable-project-harness-2.8.2.tgz` (242471 bytes) y
  su `.sha256`; SHA-256 `38ef1c85385a84d55a715232736a53b82da3b5ef361125a4a0178c801a652089`.
- El feedback GitHub [#24](https://github.com/reinnillo-labs/HARNESS/issues/24) quedó resuelto por el PR
  [#25](https://github.com/reinnillo-labs/HARNESS/pull/25), merge `765bec7`: el carril local aprobado
  `--allow-unisolated-local` permite `quality:run` sin Docker ni broker y deja el recibo
  `network_enforced: false` / `UNVERIFIED`. No habilita operaciones sensibles ni de release.
- `v2.8.1` es un release histórico inmutable; sus assets y tag no se recrean ni modifican.
- Contenido de `v2.8.2`: `validate --scope integrity` como gate atribuible al candidato, salud global
  separada, detección de wrappers `npm exec`/`npx`, ejecución de npm en Windows sin shell, redacción de
  `Authorization` y protección de `auditRound` frente a cambio de ronda.
- No hay publicación al registro npm. Un release de GitHub no equivale a una publicación de paquete npm.
- **`v2.2.2` se publico sin PR**: se commiteo directamente en `main` por error de proceso. Tag anotado y
  release correctos; queda anotado aqui en vez de reescribir historia ya publicada.
- 2.7.1 arregla `context:build`, roto desde 2.2.0. `currentWorkItem` seguia construyendo la ruta plana
  `.harness/queue/<ID>.json` que esa migracion elimino, asi que abortaba con "unit de contexto inexistente"
  en cuanto habia una unit activa; no solo en proyectos migrados, tambien en instalaciones nuevas, porque esa
  ruta ya no la crea nadie. Como `context:build` es parte del preflight obligatorio, bloqueaba el arranque
  gobernado entero. La prueba que lo cubria escribia la unit a mano en la ruta legacy y por eso seguia verde;
  ahora usa `addWorkItem`. Reportado desde produccion con `harness:feedback` sobre variaqr y reproducido en
  una instalacion limpia. Evidencia: `node --test` 217/217 PASS; verificado por inyeccion de fallo (5 fallos).
- 2.7.0 abre el carril `record-only` de ejecucion local que el config ya declaraba y el codigo no
  implementaba. `authorizeOperation` solo tenia dos salidas —runner docker con las tres capacidades, o grant
  firmado, y la CLI no expone ninguna forma de aportar uno—, asi que en un servidor sin docker toda ejecucion
  moria en `EXTERNAL-AUTHORITY-REQUIRED` y con ella `quality:run`, `audit:create` y `close` del proyecto
  entero. Reportado desde produccion con `harness:feedback` (issue #24) y reproducido.
  La concesion la da el propietario en la aprobacion (`--allow-unisolated-local`), nunca la configuracion del
  proyecto, que es escribible; queda acotada a clase `local` con red restringida y sin heredar entorno; y el
  informe publica `authorization_modes` e `isolation_verified` para que el auditor distinga un PASS aislado
  de uno que no lo estuvo. Evidencia: `node --test` 216/216 PASS; verificado por inyeccion de fallo (carril
  sin aprobacion: 2 fallos; aprobacion ignorada: 5 fallos).
- 2.6.0 alinea `work:list` con el cierre sobre los roles obligatorios y anade `harness:feedback`.
  `work:list` usaba `requiredRolesFor` (solo riesgo) mientras la exencion por candidato auditable vivia en
  el cierre, asi que anunciaba un auditor que el cierre no iba a exigir: tres units `high` de
  planner/architect ya en DONE seguian declarandolo. Ahora cada rol lleva estado
  SATISFIED/REQUIRED/CONDITIONAL/EXEMPT y la condicion que lo gobierna.
  `harness:feedback` redacta un informe hacia el repositorio del producto con las dos versiones (launcher y
  `.harness` del proyecto), el entorno, la salida literal redactada y la unit. No usa la red: devuelve el
  `gh issue create` montado. El contenido se marca UNTRUSTED y la salida capturada va encerrada en bloques
  con valla mas larga que el propio texto. Evidencia: `node --test` 210/210 PASS; verificado por inyeccion
  de fallo (auditor incondicional: 7 fallos; valla fija de tres acentos: 3 fallos).
- 2.3.0 revisa la definicion de la unit al crearla. Evidencia: `node --test` 182/182 PASS.
- 2.2.2 impide fijar una vista derivada como evidencia y reapunta `.harness/queue` dentro del alcance de las
  units. Evidencia: `node --test` 177/177 PASS, verificado por inyeccion de fallo.
- 2.2.1 corrige dos defectos de 2.2.0 detectados al verificar el despliegue: el manifest gestionaba vistas
  derivadas y la migracion dejaba `paths.queue` apuntando al directorio eliminado.
- 2.2.0 mueve la unit dentro de la jerarquia y elimina `.harness/queue/`. Es un cambio de almacenamiento:
  cada proyecto debe migrarse con `upgrade --apply` y verificarse antes de commitear.
- Evidencia: `node --test` 173/173 PASS; verificado por inyeccion de fallo y con rollback probado.
- 2.1.9 retira `harness-maintainer` (matriz de 9) y deriva los roles obligatorios del riesgo y el write-set,
  exigiendolos en el cierre. Evidencia: `node --test` 172/172 PASS; verificado por inyeccion de fallo.
- 2.1.8 desbloquea el upgrade en los dos proyectos cuyo espejo de iniciativas llevaba desviado desde antes,
  y hace visible esa deriva en `workspace_drift`. Evidencia: `node --test` 168/168 PASS.
- 2.1.7 reduce la matriz a 10 roles, anade `architect` y restringe `harness-maintainer` al repositorio del
  producto. Evidencia: `node --test` 167/167 PASS; `git diff --check` PASS; verificado por inyeccion de fallo.
- 2.1.6 corrige un defecto introducido en 2.1.0: el runner docker incluido no podía ejecutarse porque no
  declaraba las capacidades de aislamiento que el propio gate exige. Ahora se calculan de la invocación.
- Evidencia del candidato: `node --test` 160/160 PASS; `git diff --check` PASS; verificado por inyección de
  fallo y contra la versión sin el arreglo.
- Histórico de 2.1.6: publicado en GitHub, pero entonces pendiente de instalación en el servidor por
  decisión del propietario. No describe el estado actual.
- 2.1.5 corrige la selección por categoría del Quality Plan, alinea el criterio de reúso de evidencia entre
  plan y ejecutor, y genera el contrato de rol dentro del prompt canónico.
- Evidencia del candidato: `node --test` 154/154 PASS; `git diff --check` PASS; cada cambio verificado
  además inyectando el fallo que debe detectar y contra la versión sin el arreglo.
- 2.1.1 añade `quality:validation:*` para declarar validaciones sin dejar el config gestionado en deriva.
- La clase `release` del plan de ejecución sólo admite operaciones de tag/publicación ligadas al candidato
  exacto y exige aprobación del propietario; este registro no constituye esa aprobación.
- Evidencia del candidato: 26/26 PASS en CLI, instalación y migraciones; `git diff --check` PASS.
- `project-harness validate` sigue FAIL por deuda histórica y cardinalidad de units activas ajenas al
  candidato. Es salud global con `candidate_effect=none`; no certifica ni invalida este release.
- Histórico de 2.0.5: en ese corte estaba pendiente de tag, tarball y publicación en GitHub.
- Histórico de verificación anterior: `v2.0.9` era el último release remoto confirmado en ese momento.
- Los cambios identificados documentalmente como 1.6.0–1.9.0 existen en `main` pero no tienen tags remotos.
- No se crearán tags retroactivos sin evidencia inequívoca de cada corte.
- El canal GitHub Release es el canal verificable inicial. La publicación en npm es independiente y exige
  autenticación del propietario; nunca se declara publicada si el registro no la confirma.

**El release DEBE llevar el tarball adjunto como asset.** Publicar solo el tag y las notas deja
`gh release download` sin nada que descargar, y con el `no assets to download` no se distingue de un release
inexistente. Ocurrio de v2.1.9 a v2.4.1: se desplegaba por `npm pack` + `scp` al servidor conocido, asi que
el hueco no aparecio hasta intentar instalar desde otra maquina. Los ocho se adjuntaron despues,
verificando el `src/version.mjs` de dentro de cada tarball contra su tag.

Paso obligatorio tras `gh release create`:

```bash
gh release upload vX.Y.Z portable-project-harness-X.Y.Z.tgz
```

Antes de publicar, `package.json`, CLI, manifest, schemas, tarball y tag deben coincidir. La matriz CI cubre
Windows/Linux con Node 20/22/24. Si GitHub no inicia jobs por facturación, el release debe registrar el
bloqueo y conservar la evidencia local; no se presenta como un PASS remoto.
