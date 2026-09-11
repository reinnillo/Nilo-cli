# Project Harness — releases

```text
DOC-ID: DOC-RELEASES
STATUS: ACTIVE
OWNER: Project Harness
LAST-VERIFIED: 2026-09-11
```

- Candidato actual: `v2.8.2` local. La versión está alineada en `package.json`, las dos entradas de
  `package-lock.json` y `src/version.mjs`; la salida CLI la deriva de este ultimo archivo.
- Este patch incorpora documentalmente el feedback GitHub [#24](https://github.com/reinnillo-labs/HARNESS/issues/24):
  el PR [#25](https://github.com/reinnillo-labs/HARNESS/pull/25), merge `765bec7`, habilitó el carril
  local aprobado `--allow-unisolated-local` para `quality:run` sin Docker ni broker y registra
  `network_enforced: false` / `UNVERIFIED`. No habilita operaciones sensibles ni de release, que conservan
  su requisito de autoridad externa.
- `v2.8.1` es un release histórico inmutable: ya tiene tag anotado y GitHub Release. El release publica y verifica como assets
  `portable-project-harness-2.8.1.tgz` y
  `portable-project-harness-2.8.1.tgz.sha256`; el checksum comprobado es
  `f76abb392d5907cf73a044cde368a09c93ee432f8e0728e5877c9e91f11fd07c`.
- `v2.8.2` permanece en prepublicación: no tiene tag ni GitHub Release. El tarball
  `portable-project-harness-2.8.2.tgz` y su checksum
  `38ef1c85385a84d55a715232736a53b82da3b5ef361125a4a0178c801a652089` se prepararon localmente. Tras
  auditoría PASS del commit exacto se publicarán sin recrear `v2.8.1`; el push de ese mismo commit deberá
  alinear `origin/main`.
- Contenido del corte: `validate --scope integrity` como gate atribuible al candidato, salud global
  separada con `candidate_effect: none`, rechazo de validaciones vinculantes que ejecuten salud global,
  deteccion endurecida de esos comandos —incluidos los wrappers soportados `npm exec` y `npx` con
  `--package`—, ejecucion de npm en Windows sin shell con binding firmado,
  redaccion ampliada de `Authorization` y proteccion de `auditRound` ante cambio de ronda.
- Evidencia local previa: el Quality Run gobernado `QR-RELEASE-2.8.1-1`, ligado a `f68543d`, termino PASS
  en `git diff --check`, instalación, `validate --scope integrity`, `npm test` (263/263),
  `npm pack --dry-run` y `roles:doctor`. La auditoria posterior encontro
  `GLOBAL-HEALTH-NPM-WRAPPER-BYPASS`; por eso ese run no certifica el candidato final. El fix esta en la
  base `c9637d3`; la nueva ejecucion gobernada y auditoria independiente deben ligarse al HEAD que
  incorpore estas notas.
- La verificación de `v2.8.2` por runtime y descarga queda pendiente del tag, el tarball
  `portable-project-harness-2.8.2.tgz` y su checksum. No se publica al registro npm.
- Releases confirmados anteriores: `v2.1.0` a `v2.2.2` publicados con tag anotado y GitHub Release;
  `v2.8.0` es el tag base del candidato actual.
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
- **Pendiente de despliegue por decisión del propietario:** publicado en GitHub, no instalado en el servidor.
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
- Release anterior registrado: `v2.0.5`, pendiente de tag, tarball y publicación en GitHub durante este corte.
- El release anterior publicado confirmado remotamente es `v2.0.9`.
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
