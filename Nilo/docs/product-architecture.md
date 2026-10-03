# Arquitectura del producto Nilo

Nilo es un CLI portable de gobernanza de trabajo. Se instala como `nilo-cli`, monta estado local bajo `.Nilo/` y aplica contratos a units, calidad, ejecución, auditoría y cierre. No es un agente autónomo, un sistema de publicación ni una fuente de autoridad fuera del proyecto indicado.

## Límites fundamentales

El repositorio productor crea un tarball. El consumidor instala ese artefacto y lo usa localmente. No existe una ruta integrada desde una instalación hacia el origen del producto, ni se distribuyen remotos, identidad, credenciales o automatizaciones del productor. Quien controla su disco puede modificar una copia local; esa modificación no se vuelve un release ni altera el origen.

El único estado de Nilo instalado en un proyecto es `.Nilo/`. Los documentos humanos no se sobrescriben: el montaje sólo crea lo que falta y conserva documentos existentes. Las instrucciones generadas para agentes apuntan a ese estado, no crean documentación paralela.

## Dominios de código

El código se separa por dominios bajo `src/`. Las importaciones internas usan el mapa de `package.json`; la prueba arquitectónica prohíbe módulos planos, ciclos y dependencias hacia CLI desde otros dominios.

| Dominio | Responsabilidad |
|---|---|
| `core` | Rutas, archivos, JSON, hashes y utilidades sin dependencia de dominio. |
| `cli` | Parseo de argumentos y presentación; coordina, no es dependencia interna. |
| `install` | Planes de montaje, setup, upgrade, backup, rollback y desinstalación segura. |
| `knowledge` | Descubrimiento, importación, confianza, contexto y conocimiento compartido. |
| `work` | Units, claims, historia, handoff y plan de trabajo. |
| `agents` | Perfiles de rol, sesiones, delegaciones, skills y conectores aprobados. |
| `execution` | Propuestas, grants, aislamiento y flujo developer–auditor–debugger. |
| `quality` | Planes de calidad, validaciones, justificaciones y recibos de ejecución. |
| `governance` | Hallazgos, seguridad, auditoría y cierre verificable. |
| `runtime` | Logs, uso, métricas y storage. El feedback no se guarda aquí: va por issue. |
| `validation` | Doctor, integridad del proyecto, filesystem y payload distribuible. |
| `ui` | Estado para consumidor y dashboard local. |

## Invariantes con un solo dueño

Estas preguntas del dominio se respondían en varios módulos, cada uno con su fuente y su regla. Cada issue corregía la respuesta de uno de ellos y el siguiente aparecía en otro. Desde 5.18.0 cada pregunta tiene un módulo dueño y una prueba de familia, que recorre los casos de los issues del área y otros que ningún issue reportó. Un arreglo futuro en estas áreas empieza por ese módulo y añade la fila a esa prueba: una copia local de la regla en otro módulo es el defecto que estas pruebas existen para detectar.

| Pregunta | Módulo dueño | Prueba de familia | Issues |
|---|---|---|---|
| ¿Hay candidato, quién lo entregó y quién puede certificarlo? | `src/work/certification.mjs` (`candidateExecution`, `certifyingAuditor`, `pendingCertification`, `auditorCertificationWindow`) | `test/certification-matrix.test.mjs` | #35, #36, #38, #40, #41, #43, #46, #52, #60 |
| ¿Qué puede escribir `runner.user` dentro del contenedor? | `src/execution/execution.mjs` (`containerMounts`, `mountArgs`) | `test/docker-integration.test.mjs` | #42, #45, #47, #48, #49, #53 |
| ¿Cuál es el Quality Plan del candidato? | `src/quality/candidate-plan.mjs` (`candidateBase`, `planForSigning`, `planForCertification`) y `src/quality/plan-identity.mjs` (`assertPlanHead`, `planMatchesHead`) | `test/candidate-plan-matrix.test.mjs` | #30, #32, #33, #39, #55, #56, #57, #64 |
| ¿Desde dónde corre una validación? | `src/execution/operation-cwd.mjs` (`resolveOperationCwd` al construir el plan, `plannedCwd` al aprobar) | `test/validation-cwd.test.mjs` | #29, #58 |
| ¿Qué flags acepta un comando? | `src/cli/cli.mjs` (`usageEntries` y `parseArgs`) | `test/cli-surface.test.mjs` | #32 |
| ¿Qué exige certificación y qué rol entrega lo que se certifica? | `src/work/certification-scope.mjs` (`requiresCertification`, `CANDIDATE_ROLES`) | `test/state-reachability.test.mjs` y `test/certification-matrix.test.mjs` | #62 |
| ¿Qué prueba la evidencia que fija un finding? | `src/governance/findings.mjs` (`pinFile` al fijar, `pinnedContent` al verificar, `lostEvidence` para atestar) y `src/governance/evidence-attestation.mjs` (el registro del auditor) | `test/findings-durability.test.mjs` | #63, #66 |
| ¿Qué cambió el candidato frente al alcance de su unit? | `src/quality/candidate-plan.mjs` (`candidateScopePaths`, `deliveredPaths`, `uncertifiedCandidate`, `deliveryScope`) y `src/work/foreign-work.mjs` (`foreignWork`, `foreignOwner`, `ownChangedPaths`) | `test/candidate-scope-matrix.test.mjs` | #65, #71, #84 |
| ¿Cómo se audita, certifica y commitea un bloque? | `src/work/blocks.mjs` (qué units tiene y si se audita entero) y `src/execution/block-audit.mjs` (`blockAuditState`, `auditBlock`) | `test/block-audit.test.mjs` | #84 |
| ¿Quién mueve la fase de una unit con run abierto? | `src/execution/code-run-status.mjs` (`unitStatusForRunState` al reconciliar, `runContradiction` antes de que un escritor fuera del run la mueva) | `test/run-owned-transitions.test.mjs` | #68, #69 |
| ¿Quién cambia el contrato de una unit existente? | `src/work/contract-amendment.mjs` (`work:amend`: autoridad de planner, constancia en `contract_amendments`, cierre del run abierto con `endRunForAmendment`), y `decidesContract` en `failure-taxonomy.mjs` para cuándo `next` lo propone | `test/contract-amendment.test.mjs` | #70 |
| ¿Desde qué raíz mide git el candidato? | `src/core/git.mjs` (`assertRepositoryRoot`, antes de toda operación de la capa) e `init` (`resolveRepositoryRoot`) | `test/repository-root.test.mjs` | #74 |

- **Candidato y certificación:** el code-run es la fuente de verdad de quién entregó qué. El historial sólo cuenta cuando no hay run. Nadie que haya entregado parte del candidato lo certifica: `claim --role auditor`, la ventana de `audit:create` y `next` preguntan a `certifyingAuditor`.
- **Escritura en el runner:** cada ruta del contenedor tiene una clase (`workspace`, `ephemeral`, `excluded`, `external`, `tmp`, `scratch`), y `mountArgs` es la única traducción a `--mount`/`--tmpfs`, con la garantía de escritura de esa clase. La prueba corre con Docker real y un usuario no-root. Los permisos sólo discriminan en un host Linux, porque Docker Desktop presenta los binds como 0777. Sin Docker, la prueba se salta y dice por qué.
- **Plan del candidato:** el candidato es todo lo que el run entregó. El plan lo mide desde el HEAD con que se abrió la primera ronda, con cualquier firma, certificación o plan a mano. Cada ronda guarda ese HEAD al abrirse y, sin `--base`, mide lo commiteado desde ahí más lo que siga sin commitear: el developer commitea antes de entregar y su entrega no puede salir vacía (#64). Un run abierto sobre otro de la misma unit que no se certificó hereda su base y sus rutas entregadas, porque ese trabajo sigue en HEAD (#65).
- **Alcance del candidato:** el write-set se aplica al candidato, no a la ronda. Cuenta toda ruta que alguna ronda entregó y cuyo contenido ya no es el de la base del candidato. Devolver una ruta a esa base deja de ser un cambio, y una violación commiteada en una ronda anterior sigue fallando hasta que se revierte. Lo que otra unit cambió sin que ninguna ronda lo entregara no cuenta (#65). Tampoco lo que otra unit entregó, aunque el rango de una ronda lo arrastre en una rama compartida: una ruta cuyo contenido es el que otra unit registró dentro de su write-set no es del candidato, ni en la ronda ni en lo heredado. Si la unit la cambió después, cuenta, y un commit que ninguna unit registró también (#71). Ni lo que otro escribe en curso en el mismo árbol (#84): fuera del write-set propio, una ruta que cubre un run de otra unit que está escribiendo, un claim vivo de otra unit o un flash abierto es de ese dueño. Lo del write-set propio es siempre del candidato, y lo que nadie escribe en curso sigue fuera de alcance. Cada entrega guarda lo que atribuyó a otro (`scope_foreign`) y no lo hereda el run siguiente. La certificación, la huella del PASS, el brief y `changes` aplican la misma regla (`foreignOwner`). Qué es de una entrega lo responde `deliveryScope`: lo registrado o, en una entrega de antes de 8.0.1 que no guardó su atribución, lo que decide la regla con quien escribía cuando se registró (los runs por sus transiciones, los claims y los flashes por su vida), no con quien escribe ahora. La auditoría la mide así y guarda la atribución en la entrega, con lo que se midió entonces en `scope_legacy`.
- **Ronda gastada por el arnés:** el presupuesto de rondas acota los intentos del developer, y una ronda que reprobó un defecto del arnés no fue un intento. `code:run:reopen --round N --reason HARNESS-SCOPE-FALSE-POSITIVE` la devuelve si el arnés lo comprueba: la ronda falló sólo por alcance (ningún check ni la aceptación en rojo) y `deliveryScope` la deja dentro. La ronda queda anulada (`voided`), `max_rounds` sube en una y, si el run escaló por ella o por otra que con ese presupuesto habría reintentado, el developer recibe una ronda nueva. No hace falta claim, ni superseded, ni un run nuevo. Una ronda anulada no cuenta como repetición, ni en las hipótesis ni en el dossier de escalación. `next` la propone cuando la hay.
- **Bloque que se audita entero:** el planner puede declarar un bloque `audit: "block"` (sólo units de código). Sus developers trabajan en paralelo y no commitean. Cuando todas sus units entregan, un solo auditor recibe la delegación del bloque y lo reclama entero con un `claim_id` para todas (`claim --block`). `code:block:audit` juzga cada unit con las reglas de `code:run:audit`, con checks etiquetados con su unit. Un FAIL devuelve al developer sólo la culpable; las demás esperan en AUDITING sin gastar ronda, y la siguiente auditoría del bloque las vuelve a juzgar. Con todas en PASS, Nilo hace un commit con lo propio de sus units y certifica cada una desde la base del bloque, con el bloque como candidato lógico de la evidencia: cada validación corre una vez. Los recibos se emiten sólo si todas pasan, y repetir el comando reintenta una certificación pendiente. `code:run:audit` rechaza una unit de un bloque así y `next` retiene sus units entregadas mientras una hermana trabaja.
- **Fase con run abierto:** mientras el run no termina, sólo él mueve la unit, y `claim` la reconcilia con él. `audit:create` y `history:record` no registran un resultado de rol que el run contradiga: nombran el `code:run:*` que lo registra. La certificación separada con `audit:create` es para después del PASS de `code:run:audit`, con el run ya `COMPLETED` (#68, #69).
- **Evidencia perdida:** lo fijado antes de 5.20.1 no tiene copia. Si su contenido ya no existe, el auditor independiente de la unit lo atesta con su motivo (`finding:attest-evidence`), y la verificación lo da como aviso que lo nombra, no como verificado. Una copia alterada no es una pérdida y no se atesta (#66). La identidad del plan frente al árbol (`QUALITY-HEAD-MISMATCH`) se comprueba en un solo sitio, `plan-identity`, que sólo depende de `core` para que la ejecución lo lea sin cerrar un ciclo.
- **cwd de una validación:** se resuelve al construir el plan y queda en cada validación (`resolved_cwd`). Quien aprueba y el auditor ven dónde correrá cada comando antes de aprobarlo. Un plan anterior a 5.18.0 no trae el campo y se aprueba con la misma regla.
- **Ayuda y parser:** la sintaxis de un comando es su línea de uso más las líneas de continuación que sólo traen flags. `checkCliCommand`, y con él cada comando que emite `next`, se valida contra eso. Un flag que el parser acepta sin estar en ningún uso figura, con su motivo, en la lista de la prueba.
- **Alcance de la certificación:** sólo un rol que entrega el candidato (developer, product-designer) lleva la unit a `AWAITING_AUDIT`, y sólo si `requiresCertification`. El security-adversary prueba sin `write_set` y devuelve la unit al orchestrator en `discovery` y en el retest. El módulo es una hoja para que `history`, que decide cada destino, lo lea sin cerrar un ciclo con `certification`. Una unit que quedó en `AWAITING_AUDIT` sin candidato se reconcilia al reclamarla.
- **Evidencia de un finding:** lo que prueba es el contenido fijado, no la ruta. Al fijarlo se guarda una copia en `.Nilo/runtime/finding-evidence/<sha256>`, y la verificación lo recupera del objeto de git del candidato, de su ruta o de esa copia. Nilo reescribe artefactos de runtime en su ruta (la evidencia de validaciones se nombra por su identidad de entrada, `quality:plan` regenera el plan), así que una ruta cambiada con la copia intacta es un aviso; una copia alterada es un error.
- **Raíz del repositorio:** un proyecto Nilo es la raíz de su repositorio Git. `init` lo exige y la capa git lo comprueba antes de operar: las rutas de `status` y `diff` son relativas a la raíz del repositorio y cubren el repositorio entero, así que desde un subdirectorio el candidato contaría los cambios ajenos con rutas que ningún write-set nombra. Un `.Nilo` dentro de otro repositorio falla con `NILO_REPOSITORY_ROOT_REQUIRED`, que nombra la raíz real y las dos salidas. Un worktree vinculado es la raíz de su propio árbol. Los comandos sin git (`validate`, `harness:feedback`) siguen funcionando.

## Ciclo de una unit

Una unit define objetivo, alcance de lectura/escritura, riesgo, aceptación y pruebas. Para unidades de código, el contrato incluye además no objetivos, guía de implementación y límites explícitos. El planner debe completar ese contrato antes de persistirlo.

Una initiative nueva se nombra con un slug que dice qué es (`creacion-componente-btnSubmint`), único entre activas y archivadas sin distinguir mayúsculas; una legada en mayúsculas se sigue leyendo. `work:add --initiative` la registra en `work-plan.json` y en su `initiative.json`. El árbol se reescribe con `work:plan:write`, cuyo archivo de entrada es siempre un manifiesto `work-plan` 2.0.0 completo con `initiatives[]` inline; el comando materializa los `initiative.json` y deja el manifiesto 3.0.0 con sólo sus ids. `validate` y `work:review` rechazan una carpeta de iniciativa no registrada.

`work:reconcile` inspecciona la cola, el manifiesto, cada árbol y el índice; su preview no escribe y `--apply` sólo completa datos recuperables. `work:verify` exige igualdad persistida exacta. Al llegar una unit a `DONE`, Nilo sincroniza los padres, archiva la unit y regenera las vistas automáticamente: el agente no ejecuta scripts de mantenimiento. `work:archive`, `history:migrate` y `work:index:rebuild` son recuperaciones explícitas y requieren `--apply`.

`work:add --from FILE` lee la unit entera de un JSON del proyecto —identidad, ubicación y, en una unit de código, `code_unit` y `execution_profile`— y la valida de una vez: devuelve todos los errores juntos (`WORK-ADD-INVALID`), cada uno con su campo y un ejemplo, en vez del primero de cada intento. En una unit de código, `read_set`, `write_set`, `acceptance`, `tests` y el rol se derivan del `code_unit`; si además vienen escritos tienen que coincidir. `--dry-run` recorre las mismas validaciones, ensaya la ubicación sobre una copia del árbol y no escribe. La vía por flags sigue igual.

Toda unit vive en una posicion del arbol y el planner la declara al crearla: Initiative (espacio de trabajo durable) -> Phase (etapa) -> Session (tramo coordinado) -> Block (grupo coherente de units) -> Unit. Sólo la initiative lleva nombre; Nilo numera fases, sesiones, bloques y units por initiative desde `000` (`P-000/S-001/B-009/U-000`), secuenciales en toda la initiative y sin reutilizar nunca un número, y la referencia de una unit es `<initiative>/U-000`. `work:add` recibe la ubicacion completa: por nivel, el número de un nodo existente o uno nuevo con lo que lo define, y rechaza un id que Nilo no asignó. Omitirla no es una opcion: `work:add` rechaza y no crea nada. `work:place` reubica lo existente y `work:placement` lista lo que falta.

El árbol tiene un estándar que el código hace cumplir, con un solo validador (`initiativeTreeErrors`, `src/work/unit-placement.mjs`) que usan todos los escritores —`work:add`, `work:place`, `work:amend`, `work:plan:write`, `work:reconcile`— y toda lectura del plan, y que devuelve todos los incumplimientos a la vez:

- **Tipo de fase** (`src/work/phase-kinds.mjs`): cada fase admite un solo tipo de trabajo —`analisis`, `diseno`, `desarrollo`, `verificacion`, `entrega`—, y una unit cuyo rol, `kind` o `deliverable` no encaja falla con `PHASE-KIND-MISMATCH`, que nombra la fase de la initiative donde cabe o cómo abrirla. Sólo `desarrollo` admite `kind: "code"`, así que sólo ella toca producto.
- **Declaraciones y topes**: la fase declara lo que produce y cuándo termina, la sesión su objetivo y el bloque las rutas que cubre (toda unit suya escribe dentro). El bloque puede declarar además que se audita entero (`audit: "block"`, `--block-audit block`), y entonces sólo admite units de código (`WORK-TREE-BLOCK-AUDIT`). Un bloque tiene como mucho 4 units, una sesión 3 bloques y una fase 4 sesiones; un árbol de 1·1·1·1 es válido.
- **Árbol anterior al estándar**: el upgrade renumera los árboles de 6.x y deja sus fases sin tipo (`kind: null`), marcadas con `restructure_required`. Sus units se leen y se trabajan, pero el árbol no admite units nuevas hasta que `work:plan:write` lo reescriba tipado; `next` lo lista en `restructure` y, sin trabajo elegible, ése es su paso.

`next` trabaja el plan en orden del árbol: initiative por su id y, dentro, fase, sesión, bloque y unit por su número.

Una unit que declara una integración externa enlaza contratos inmutables bajo `.Nilo/knowledge/external-contracts/`. Cada referencia nombra el servicio, el contrato observado y los aspectos consumidos. La validación vuelve a leer las rutas observadas, por eso una unit sin integración declarada conserva compatibilidad y una con contrato ajeno, incompleto o mutado falla cerrada. La evidencia fija una revisión observada; no asegura que el proveedor no cambie después.

El developer trabaja sobre un candidato persistido. Toda `kind: code` que registra una entrega, incluso por `history:record`, entra en `AWAITING_AUDIT`; el auditor evalúa ese mismo candidato dentro de un alcance y rondas registrados. Si falla, el debugger abre y registra la corrección. Calidad, auditoría y cierre se atan al commit y actor exactos. Un resultado global ajeno no amplía el candidato de una unit.

El estado del run es la única autoridad sobre el estado de la unit mientras el ciclo esté abierto: `unitStatusForRunState` traduce uno en otro después de cada ronda, y `claim` reconcilia con esa misma tabla antes de decidir quién puede continuar. Mientras esa traducción existió por duplicado —el run por sus transiciones, `history` por una regla propia de ciclos— el run podía escalar con la unit en un estado que ningún rol podía reclamar, y el trabajo se paraba sin nadie que lo siguiera.

Una ronda se mide contra lo que esa ronda cambió, no contra el árbol entero. `code:run:start` guarda una foto del estado sin commitear —ruta y hash— y la renueva al abrir cada ronda y la depuración; el diff descuenta lo que ya estaba ahí y sigue igual, y lo declara en `pre_existing_dirty`. No es un permiso: si la ronda vuelve a tocar ese fichero, el hash cambia y cuenta entero. `close` aplica el mismo criterio y bloquea sólo lo sucio dentro del write-set, porque sin eso el recibo apuntaría a un candidato que no existe en ningún commit; lo de fuera queda como advertencia.

La evidencia se exige en los dos sentidos. Un check en `FAIL` necesita cinco campos sustantivos, y uno en `PASS` necesita `observed` y `evidence`: pedir rigor sólo para reprobar es por donde entra un aprobado que nadie midió. Los `direct_tests` que trae la entrega los escribe el implementador y el arnés no los ejecuta —quedan marcados `verified_by_harness: false`—; cuando declaran el mismo comando que la unit acepta, la auditoría los contrasta contra esa ejecución real y registra la contradicción. Y un veredicto `FAIL` que convive con deuda ya encauzada exige un `DIRECT-CANDIDATE` abierto sobre el candidato, la misma regla que `audit:create` aplica al certificar: una deuda con unit responsable no reprueba este candidato, y reprobar por ella consumía una ronda que nadie podía recuperar desde aquí.

Un PASS de `code:run:audit` certifica en el mismo comando y con el mismo claim: arma el Quality Plan del candidato desde su base (`candidateBase`: la heredada de un run anterior sin certificar, o el HEAD con que se abrió la primera ronda del run), lo ejecuta por el carril automático del runner aislado y firma el audit receipt, igual que harían `quality:plan`, `quality:run` y `audit:create` por separado; después suelta el claim del auditor. Una validación requerida que declara el mismo comando, cwd, entorno y red que la aceptación, sobre el mismo commit y sin nada sin commitear en la superficie de la unit, no se vuelve a ejecutar: su evidencia es la aceptación, marcada `reused_from: acceptance`. La suite `unit` del proyecto (su regresión) corre una vez por bloque. La exige la certificación de una unit de código cuando ninguna otra unit de su bloque sigue en desarrollo. Si otra lo está, el plan la difiere (`deferred_categories`, `covered_by: acceptance`) y la unit certifica con su aceptación. La última en llegar a auditoría ve a las demás entregadas y la corre sobre un HEAD que ya tiene su trabajo. Dos que llegan a la vez la corren las dos: se puede repetir, nunca saltar. Una unit sola en su bloque, fuera de todo árbol o que no es de código no difiere nada. Lo que exige al propietario —un candidato sin commitear, un plan `CONFIGURATION_REQUIRED`, una validación fuera del carril— no se fuerza: el PASS se conserva, `audit.certification` queda `PENDING` con su motivo, `next` lo muestra y la ventana de certificación de 5.11.1 con los comandos separados sigue siendo la salida. En una unit L5 `mitigation-retest` el PASS lleva a `AWAITING_SECURITY_RETEST` y no al orquestador: la firma del auditor del PASS vale ahí y sigue pendiente después del retest, porque el security-adversary prueba sin `write_set` y no entrega ni juzga el candidato. Sólo cierra la ventana una entrega o un veredicto posterior, un recibo emitido o un candidato que cambió.

Un Quality Plan que no puede ejecutarse lleva su propia remediación dentro del cuerpo firmado: por cada categoría obligatoria sin validación declarada nombra la regla que la exige, los ficheros del diff que la disparan y el comando `quality:validation:add` con el que se declara; `quality:approve` y `quality:run` propagan ese detalle en vez de un código seco. Nilo no inventa comandos de prueba —esa decisión sigue siendo del proyecto—, pero tampoco deja al operador adivinando frente a un gate mudo cuya salida tentadora era bajar el riesgo hasta que callara. Cada categoría faltante trae un `owner_path` con dueño: el architect propone la validación sobre el stack real (comando, infraestructura, fixtures y límites), el propietario la decide con `await:owner` y sólo entonces el orchestrator la registra con `quality:validation:add`. `next` conduce esa secuencia desde el plan persistido de la unit y del head vigente, con el blocker `QUALITY-VALIDATION-REQUIRED`; un plan de otro head u otra unit se ignora. Ninguna validación se registra sin decisión del propietario, y Nilo no ejecuta, registra ni fabrica cobertura en ningún paso. Si una categoría obligatoria no aplica al candidato (p. ej. `integration` en un módulo sin llamadas de red), la exime el auditor independiente con su motivo: `nilo quality:waive --id UNIT --category CAT --reason TEXT --claim-id UUID --owner AUDITOR` registra una excepción ligada a la unit, la categoría y el candidato exacto del plan persistido, que vence (7 días por defecto, 30 como máximo). Sólo la registra quien tiene el claim vivo de auditor y no entregó ninguna parte del candidato (`independentAuditor`): esa independencia es la que impide eximirse de las propias pruebas, y hasta 7.1.2 la suplía la passphrase del propietario. La excepción vale también para una categoría que tiene validación pero no puede pasar en el entorno del candidato (Docker anidado sin red, un servicio compartido contaminado): `quality:waive` admite toda categoría que el plan exige, falte o no, y el registro nombra las validaciones que deja de exigir. `quality:plan` descuenta de `missing_required_categories` las categorías con una excepción válida, pasa sus validaciones requeridas a `recommended` (`trigger: "waiver"`; siguen corriendo si otra requerida depende de ellas), las declara en `waived_categories` con sus `validations` y las mantiene en `required_categories`. Si `audit:create` rechaza un PASS porque la Quality Run falló, nombra cada validación que no pasó y esta salida. Una ronda posterior no hereda la excepción, y una excepción que no se aplicó aparece en la remediación como `waiver_rejected`, con su motivo. Las categorías eximidas no sustituyen a una validación: el plan necesita al menos una requerida que ejecutar. Un finding `ACCEPTED_LIMITATION` no exime categorías: es una decisión sobre lo que la unit entrega, no sobre cómo se prueba. El riesgo derivado del diff y el que exige el definidor de units aplican la misma regla de rutas, incluido `.Nilo/`: gobierno es `critical`, `.Nilo/docs/**` es documentación y `.Nilo/work/**` es estado de plan.

Calidad, auditoría y cierre comparan el candidato del plan contra el HEAD del árbol donde corren, porque las validaciones ejecutan comandos sobre el árbol de trabajo: una evidencia firmada sobre un commit distinto del que está en disco no prueba nada sobre ese commit. Una unit en un repo hermano lo declara con `quality:plan --diff-project RUTA`: el plan conserva tanto el repo de gobierno como el repo de diff, y aprobación, ejecución y recibo verifican este último. Nilo no deduce repositorios desde el `write_set` ni combina diffs. Cuando caen commits ajenos encima del candidato, `candidate:isolate --head SHA --apply` crea un árbol de trabajo desacoplado sobre ese commit y enlaza su `.Nilo` al del repositorio principal; el carril entero corre ahí con `--project`. El HEAD y la rama del repositorio no se mueven y no se reescribe ningún objeto: Nilo no exige un `checkout` ni un `rebase` como precio de su propia auditoría. `candidate:list` enumera los aislamientos vivos y `candidate:release` los destruye, desenlazando el gobierno antes de borrar el árbol.

Un `RELATED-FOLLOW-UP` conserva su hallazgo abierto en la unit fuente y enlaza una unit destino responsable. Si la relación bidireccional sigue íntegra y el destino llega a `DONE`, el drift de la evidencia histórica se conserva como warning: el cambio puede ser la corrección esperada. No relaja findings directos, evidencia de resolución ni relaciones incompletas.

Si el PASS deja findings `DIRECT-CANDIDATE` abiertos, el recibo queda pendiente aunque el code-run ya esté
`COMPLETED` y la unit pase al orquestador. `finding:resolve` pregunta a `certifyingAuditor`: sólo el auditor
que dio ese PASS, con claim vivo, puede resolverlos en la ventana pendiente. Exige un candidato corregido
distinto del hallazgo, Quality Plan y Quality Run auditor PASS vinculados al mismo candidato, y evidencia nueva.
`next` muestra el primer prerrequisito disponible y después el recibo. Commitear el mismo contenido que juzgó
el PASS no abre otra ronda; cambiarlo sí invalida esa continuidad.

## Claims y autoridad temporal

Un `claim` pertenece a una unit existente y da autoridad temporal a un rol y
propietario concretos. `claim:planning` es distinto: reserva un contexto antes
de que exista una unit, por lo que su identificador `planning-<uuid>` no es un
ID de work-item. `heartbeat` sólo renueva un claim que sigue vigente y pertenece
al solicitante; `release` exige esa misma identidad.

El TTL mide cuánto lleva alguien trabajando sin dar señales, y por eso vence:
un claim que no caduca nunca es uno que nadie puede recuperar. Nadie espera con
un claim abierto a que el propietario decida.

## Human-Gate: lo que sólo decide el propietario

Lo único que Nilo pregunta al propietario es el Human-Gate de cada initiative
(`.Nilo/work/queue/<INITIATIVE>/human-gate.json`). Cada pregunta tiene la forma
que acepta la herramienta de opción múltiple del agente: un `header` de hasta 12
caracteres, la pregunta, de 2 a 4 opciones con su consecuencia, la recomendada y
si admite varias. Además dice qué units afecta y hasta qué fase hace falta
(`needed_before: work|certify|close`). Las declara el planner al planificar; un
rol con claim añade las que aparecen a mitad del trabajo, y Nilo las de lo que él
no puede hacer solo, como instalar Docker con privilegios.

El gate no bloquea el flujo. Una pregunta sin responder retiene sólo las units que
afecta, y sus dependientes, desde la fase que declara; `next` elige otro trabajo.
Si todo lo elegible espera, el paso es preguntar: `nilo human-gate:list` da los
lotes de 4 preguntas tal como los acepta la herramienta, con la recomendada
primero, y `human-gate:answer` registra lo que devuelve. Una respuesta no se
reescribe: es la prueba de por qué el trabajo siguió como siguió. `close` no
cierra una unit con una pregunta pendiente que le afecte, y una autorización
(`kind: authorization`) es lo que exigen una release, una operación sensible o
una prueba de seguridad activa en vez de una aprobación en el momento.

Las demás decisiones del flujo son de sus roles. El architect propone el comando
de una validación que falta y el orchestrator lo registra. El planner, o el
architect delegado, decide una escalación de requisito o de alcance
(`decision:record`). El auditor independiente exime una categoría que no aplica
(`quality:waive`) o atesta una evidencia perdida.

Cuando una code unit queda bloqueada y entra en depuración, `code:run:debug`
exige un claim y una delegación `debugger` del mismo agente. No reutiliza ni
acepta un claim de `developer` o `auditor`; el rol que Nilo permite reclamar
desde `BLOCKED` coincide con el rol que certifica la ronda de depuración.

La liberación valida primero la unit cuando el claim la representa y sólo
después archiva el claim en recovery. Un error de validación no puede revocar
autoridad ni crear un recibo de liberación. Un claim de planificación se libera
sin resolverlo como work-item. Quien reciba un error de `release` puede tratar
el claim como todavía activo, salvo que haya expirado por separado y haya sido
recuperado por el runtime.

Una proposal de ejecución aprobada liga su hash, candidato, operación y claim
al momento de decidir. `execution:rebind` no es una renovación ni un permiso
general de transferencia: con claim vigente de la misma unit y rol, la reata el
titular del claim si aprobó un agente; si aprobó alguien con nombre
(`--approved-by`), sólo él. Conserva ambos bindings en
una transición inmutable y recalcula los hashes derivados sin alargar la
expiración. Un claim vencido exige replanificar; cambiar unit, rol, candidato,
operación o aprobador falla cerrado.

El runner Docker monta `/workspace` de sólo lectura y sólo puede exponer un
repositorio hermano declarado como `extra_mounts`. La configuración valida
rutas relativas canónicas y modo de acceso, pero no descubre repositorios ni
los monta por iniciativa propia. Un hermano se monta en su misma ruta del host
(en Windows, su forma posix `/c/...`), así que un enlace o una config que lo
nombran por su ruta real resuelven dentro del contenedor. `configure` rechaza un
destino que el contenedor ya usa (`/workspace`, `/tmp`, `/usr`...). Los doctores
reportan mount ausente o modo insuficiente antes de ejecutar, también para las
dependencias que `node_modules` enlaza fuera del proyecto desde la superficie de
la unit. Un enlace absoluto sin mount pide el suyo, y uno relativo que sale del
proyecto no lo resuelve ningún mount (`EXTERNAL-LINK-RELATIVE`). Una auditoría
que falla con uno de esos déficits queda BLOCKED como infraestructura y no gasta
ronda. `code:run:try` corre la aceptación por el mismo carril que la auditoría,
con el claim del developer, para que un verde en el host no llegue a auditar como
rojo en el runner.

## Delegación y modelos de agentes

El perfil de un rol no es evidencia de que el proveedor haya lanzado el modelo
correcto. Cada `delegation:add` emite un `launch_contract` con los argumentos
que el launcher debe aplicar y una `thinking_policy`: `required` sólo cuando
el launcher puede materializar el esfuerzo, y `advisory` cuando no lo expone.
Claude puede usar perfiles nativos opt-in para resolver modelo y esfuerzo por
tipo de agente; Agent genérico conserva el modelo y trata el esfuerzo como
advisory. Codex usa parámetros explícitos en su llamada de lanzamiento. La operación, los límites y la recuperación de
perfiles se documentan en [Delegación de agentes y perfiles de
proveedor](agent-delegation.md).

El tier de razonamiento no depende sólo del rol: una unit declara qué entrega
(`deliverable: code|report`) y eso, junto con su riesgo, puede subir el tier del
rol que la trabaje. Para código mecánico con criterios que el arnés ejecuta, el
tier de ejecución es el correcto; para una entrega cuya dificultad es separar lo
ejecutado de lo leído, no lo es. Una unit `kind: code` no admite
`deliverable: report`: una unit de código se certifica ejecutando su comando de
aceptación y un informe no se certifica ejecutando nada.

Los gates no trasladan el lenguaje interno del Harness a quien toma la
decisión. Los prompts de todos los roles explican cómo escribir una pregunta del
Human-Gate en lenguaje del proyecto: pregunta concreta, opciones con su
consecuencia, la recomendada y qué units retiene. Los doctores detectan si ese
protocolo desaparece de un prompt instalado.

## El siguiente paso, el reanclaje y los permisos

`next` es la única respuesta a "qué toca ahora": unit activa, claim, ventana de
ejecución, bloqueos y el comando exacto siguiente, calculado del estado
persistido y entregado literal. Su tamaño es parte del contrato, porque se
reinyecta en cada turno. El estado del proyecto no vive en el contexto del
agente —que se degrada al crecer la sesión y se pierde al compactar—, así que
reanclarlo cuesta un comando y no depende de lo que el agente recuerde.

La integración de agente con Claude automatiza ese reanclaje y está activa por
defecto: `init` la instala, `upgrade` la activa en proyectos que no la tienen o
la tienen de otra versión, y `next` publica `AGENT-INTEGRATION-STALE` mientras
falte. `nilo agents:integration --apply` la reescribe (`agents:hooks:sync` es su
alias) y `--remove` la quita. Todo lo que escribe lleva rutas de esta máquina,
así que va a `.claude/settings.local.json`, que se añade al `.gitignore`; de
`.claude/settings.json` sólo saca las entradas de Nilo que dejaron versiones
anteriores. Una statusline previa se guarda y `--remove` la restaura. Hace esto:

- Reinyecta la salida de `next` al abrir sesión —lo que incluye después de un
  `/clear`— y antes de compactar, donde el estado viaja dentro del resumen que la
  compactación va a conservar. En los turnos intermedios sólo la reinyecta si el
  estado cambió: guarda por `session_id` una huella del `next` compacto sin lo que
  cambia con el reloj, y un turno sin cambios recibe una línea. Ante cualquier
  fallo de esa caché inyecta el estado completo, nunca menos.
- Consulta el write-set en el momento del edit, no después de escribir, y nunca
  pregunta: dentro del write-set de un claim vivo (o de un flash abierto) deja
  escribir, y fuera deniega con el comando que lo resuelve (reclamar la unit,
  o que el planner la enmiende). Preguntar paraba el flujo a esperar a alguien
  que puede no estar. También deniega el perfil del propietario (`OWNER.md` y su
  confirmación en `.Nilo/runtime`): un archivo que el agente puede editar no
  sería autoridad, así que sólo cambia con `nilo owner:set`.
- Autoriza los comandos de Nilo con una sola regla, `Bash(nilo:*)`, y quita en
  cada sync las reglas por comando de versiones anteriores. Un permiso no dice si
  el código está bien: lo dicen las pruebas, el runner y la auditoría. Cada
  comando vuelve a comprobar claim, delegación, alcance y aislamiento, y falla
  cerrado si algo falta; lo que sólo decide el propietario está en el Human-Gate.

- Instala la statusline de Nilo (repintada cada 5 s, `refreshInterval`), registra
  el relevo autónomo (Stop, SessionStart y UserPromptSubmit) y el registro de
  subagentes vivos con sus métricas (SubagentStart, SubagentStop y SessionStart),
  registra `nilo mcp` en `.mcp.json` y lo pre-aprueba (`enabledMcpjsonServers`),
  sólo a él, y fija el env de los agentes.

Las reglas y los hooks que el propietario ya tenía se conservan, y un segundo
sync no acumula copias de sí mismo.

## Contexto real y relevo autónomo

Ningún hook recibe la ventana de contexto; la statusline sí. La de Nilo guarda
por sesión la ventana y el uso del último turno que le da Claude Code en
`.Nilo/runtime/context/session-<id>.json`. La traducción de esa entrada y el
render son de `src/agents/statusline.mjs`; la plantilla instalada sólo lee stdin
y lo importa del CLI. Pinta dos líneas: quién tiene el trabajo (los roles de los
subagentes vivos, o el `actor_role` de `next`), la initiative y la ruta
`P/S/B/U` de la unit, y el paso; y la barra de contexto (llena en el umbral del
relevo), los tokens consumidos por la sesión y sus subagentes (sumados del
transcript con el mismo sumador que las métricas, de forma incremental), la
caché, los límites de 5 h y 7 d y el estado del relevo. Lo que no llega se
omite. `next --session-id --transcript` mide con ese registro; si la
statusline no escribió o se quedó atrás, con el `usage` del último turno
principal del transcript y la ventana conocida o `NILO_CONTEXT_LIMIT`; sin datos,
la sesión queda sin medir, nunca con un número inventado. El veredicto `session`
dice de dónde sale la medida y sobre qué ventana: prepara el relevo al 20 % y
releva al 30 % de la ventana real. Los subagentes tienen su propia ventana y no
cuentan.

Al terminar cada turno, el hook Stop pide `next`. Si el paso es ejecutable (no es
preguntar el Human-Gate), no hay trabajo en segundo plano y
la autonomía está activa (`agent_runtime.autonomy`, `nilo agents:autonomy`):

- por debajo del 30 %, la sesión sigue con ese paso mientras el trabajo avance;
  dos bloqueos seguidos sin progreso la dejan parar;
- al 30 % con el propietario presente (escribió hace menos de
  `presence_minutes`, 10 por defecto), se le pide `/clear`, que abre una sesión
  con contexto 0 y el estado de Nilo cargado; si se va sin hacerlo, un vigilante
  vuelve a mirar cuando vence la presencia;
- al 30 % sin el propietario, Nilo regenera `HANDOFF.md` y abre una sesión nueva
  en segundo plano (`claude --bg`, mismo modo de permisos, nunca uno más alto),
  que empieza en 0 y recibe el estado y el HANDOFF al arrancar. La relevada, si
  era un relevo que el propietario no adoptó, se detiene; la suya nunca. Sólo hay
  un relevo vivo por proyecto. La auto-compactación de Claude Code no se toca:
  queda como red de seguridad.

A la vuelta, `nilo relay:report` resume desde su último mensaje los relevos, las
units que cambiaron, los commits, las decisiones abiertas y el paso actual,
sacado del estado de Nilo y de git. Un `/clear` en su chat detiene el relevo vivo
y le trae ese parte; escribir sin `/clear` le avisa una vez; escribir en la sesión
del relevo (`claude attach`) la adopta, y deja de detenerse sola.
`nilo relay:status` y `nilo relay:stop` gobiernan la cadena.

## Contexto justo a tiempo

Cada pieza que entra en la ventana de un agente tiene un techo en bytes,
declarado en una única tabla de `test/context-budget.test.mjs`; subirlo exige
editarla con su motivo.

- **Adaptador y prompts.** `CLAUDE.md`/`AGENTS.md` sólo llevan lo que toda sesión
  necesita: la línea que un subagente lanzado usa para ignorarlos, la identidad
  del orchestrator (la sesión principal, de principio a fin), preflight de `next`
  y fuentes de verdad; el protocolo de decisiones vive en cada prompt. Cada prompt de rol es su núcleo —autoridad, límites, contrato del
  catálogo y protocolo de decisiones, que `roles:doctor` exige—. El
  procedimiento de un momento del ciclo vive en `.Nilo/guides/<tema>.md`; `next`
  lo nombra en `guide` cuando el estado lo pide y `nilo guide TEMA` lo imprime.
  `roles:doctor` falla si falta una guía que `next` puede nombrar.
- **Salida para agentes.** Con `NILO_AGENT=1` (lo exportan los hooks) o
  `--compact`, la salida es JSON de una línea, y los comandos del ciclo devuelven
  identificadores, rutas y resultado más `ref` al documento completo. `--full` y
  la salida sin variable no cambian.
- **Briefs.** `nilo brief --role ROL --id UNIT` arma, desde el estado persistido
  y el índice, lo que cada rol necesita ahora, acotado por presupuesto y con lo
  omitido declarado. Sólo cita rutas, símbolos y rangos dentro del alcance de la
  unit; nunca contenido. `delegation:add` devuelve `brief_command` para que el
  subagente pida su propio contexto.

## Índice del proyecto

`nilo index` construye en `.Nilo/runtime/index/` un índice derivado y
descartable: por fichero, lenguaje, tamaño, fecha, hash, definiciones de nivel
superior con su rango, imports, encabezados y términos, nunca contenido. Se
construye por código, sin IA, red ni ejecución del proyecto; lista lo que git
conoce más lo nuevo no ignorado y excluye `.Nilo`, binarios, ficheros grandes y
sensibles. Toda consulta refresca antes lo que cambió —con git, un fichero limpio
cuyo blob coincide ni se mira— y declara la edad del índice y sus límites; el
hook de edición refresca además el fichero tocado. `find`, `outline`, `related`
y `where` responden `ruta:línea` con una línea leída del disco, marcada como dato
no confiable. Con índice, cada ronda del developer fija al abrirse su lectura
priorizada (lo que importa lo que escribe, sus pruebas y sus importadores), y
`code:unit:validate` avisa de rutas inexistentes, radio de impacto y una
aceptación que no ejecuta las pruebas relacionadas.

`nilo mcp` sirve por stdio, sin red, las mismas lecturas (`next`, `brief`,
`guide` y las consultas del índice) y cinco más: `symbol` (el código de una
definición, acotado), `read` (un rango de líneas con las exclusiones del
índice), `changes` (lo que el candidato de una unit cambió frente a su alcance),
`write_check` (el veredicto de `next --write-path`) y `context` (la medida de la
sesión). No expone mutaciones, ejecución ni aprobaciones; todas declaran
`readOnlyHint` y el proyecto se fija al arrancar. El índice vive en memoria del
servidor: cada consulta sólo mira los modificados y los no rastreados, relista
el índice de git cuando cambia y persiste sólo si algo cambió. El texto para el
modelo es compacto (`ruta:línea  fragmento`, agrupado por fichero); el resultado
entero va en `structuredContent`. La integración lo registra y lo pre-aprueba.

## Métricas de subagentes

El hook SubagentStop lee el transcript de cada subagente y añade una línea a
`.Nilo/runtime/metrics/subagents.jsonl`: tipo, rol y unit de la delegación de
Nilo que lo lanzó (por el `delegation_id` de su `launch_prompt`), duración,
turnos, herramientas, tokens y contexto pico. Sólo mide: no limita ni bloquea.
`nilo metrics:subagents [--since] [--role]` lo resume por rol y por tipo.

## Perfil del propietario

El propietario tiene un perfil en dos niveles. `~/.nilo/OWNER.md` (o `NILO_HOME`) guarda su identidad, sus cuentas Git y sus valores por defecto. `.Nilo/OWNER.md`, que se commitea, sólo referencia su alias (`owner`), fija la cuenta Git del repo y declara las aprobaciones permanentes del proyecto; no lleva correos, claves ni tokens. El formato es un frontmatter JSON entre `---`, que Nilo lee, seguido de prosa libre, que Nilo conserva. Nilo no guarda secretos: los tokens siguen en el llavero de `gh` o de SSH.

Un archivo que el agente puede editar no es autoridad. Por eso sólo `nilo owner:set` escribe el perfil, y queda fuera del auto-allow de la integración de agente; el write-gate de Claude deniega editar cualquiera de los dos `OWNER.md`; y Nilo registra el hash de cada frontmatter. Si cambia por fuera de `owner:set`, el nivel queda en deriva (`OWNER-PROFILE-DRIFT` en `next`) y no aporta ni identidad ni aprobaciones permanentes hasta que `nilo owner:set --scope NIVEL --apply` lo reconfirme. Sin perfil, o con la plantilla vacía que crea `init`, todo se comporta como si no existiera.

Una aprobación (y `--corrected-by` de `work:risk`) queda a nombre de quien actúa: sin `--approved-by`, del agente con el claim (`approver: { id, source: agent }`), y con la flag, de quien nombra (`source: flag`), dentro de lo que firma su hash. El perfil del propietario no aprueba nada por sí solo: atribuirle lo que hizo un agente era la forma de que pareciera presente sin estarlo.

Las aprobaciones permanentes (`standing_approvals`) son reglas cerradas que Nilo evalúa por código: `execution_class: local`, `network: deny|loopback|allowlist` con destinos concretos, `environment_allowlist` con nombres concretos, `max_risk` hasta `high` y `commands: acceptance|required-validations`. `owner:set` rechaza cualquier regla que nombre otra clase, red `unrestricted`, comodines o riesgo `critical`/`l5`. Cuando `execution:plan` propone la aceptación de la unit (o una validación declarada) y la operación encaja con una regla del perfil confirmado —misma clase y red, sus destinos y variables dentro de la regla, la unit sin superar su riesgo—, la aprobación se crea con la proposal firmada por `policy:<regla>@<sha del perfil>` y el recibo de la ejecución nombra la regla. Lo que no encaja pide aprobación como siempre, y con el perfil en deriva ninguna regla aplica. Una operación con lease de PostgreSQL (`allowlist postgres:5432`) sobre el runner Docker se concede como aislada sólo si alguien la aprobó —una persona o una regla—: el carril efímero sin aprobación nunca abre esa red. Las validaciones de `quality:run` no necesitan regla: con el runner aislado van por el carril efímero, y sin él una aprobación tampoco concedería la ejecución.

## Identidad Git por repo

Nilo no alterna la cuenta global de `gh` ni de Git: `gh auth switch` afecta a todas las terminales, y ahí nacía el commit o el push con la cuenta equivocada. Cada repo se resuelve a su cuenta y lo global nunca se toca. El perfil de usuario declara `accounts` (alias → `login`, `name`, `email`, `transport: https|ssh`, `ssh_key` si aplica, `signing_key` y `sign_commits` opcionales) y `rules` ordenadas (`remote: github.com/<org>/*`, `path: <glob>` o `default: true`); gana la primera que coincide, y `git_account` en `.Nilo/OWNER.md` gana sobre todas. Si los remotos del repo apuntan a cuentas distintas, la resolución es ambigua y la decide el propietario fijando `git_account`. `nilo git:identity:show` dice la cuenta esperada y por qué, la configuración efectiva con su ámbito (local, global o de sistema) y si `gh` tiene sesión para ese login: pide el token y lo descarta, nunca lo imprime.

`nilo git:identity:apply --apply` (sin `--apply`, preview) escribe esa cuenta en `.git/config` del repo con `git config --local` y nada más: autor, clave de firma si existe y `commit.gpgsign` sólo si la cuenta lo pide. Con `https`, un helper de credencial para `https://github.com` que primero reinicia la lista con un helper vacío —así anula los de los ámbitos global y de sistema— y después entrega `username=LOGIN` y el token que `gh auth token --user LOGIN` tiene para esa cuenta, además de `credential.https://github.com.username`. Con `ssh`, `core.sshCommand` con la clave de la cuenta e `IdentitiesOnly=yes`. Aplicarlo dos veces deja las mismas claves. Nunca ejecuta `gh auth switch` ni escribe `--global`; si `gh` no tiene sesión con ese login, no escribe el helper y dice que el propietario ejecute `! gh auth login`.

Para cuando se olvida, hay guardas. `nilo git:hooks:install --apply` (opt-in) instala `pre-commit` y `pre-push` donde Git los busca —`core.hooksPath` si existe, como el de husky— y encadena el hook que ya hubiera en vez de sustituirlo: `pre-commit` compara el autor efectivo con la cuenta del repo, y `pre-push` revisa el autor y el committer de cada commit que sale y que la credencial de `https://github.com` esté atada a esa cuenta. Si algo no coincide, bloquean con el comando que lo arregla. `agents:hooks:sync` añade la misma comprobación como `PreToolUse` de Claude sobre `Bash` ante `git commit`, `git push` y `gh`, y `next` y `session:start` publican `GIT-IDENTITY-MISMATCH` o `GIT-IDENTITY-UNASSIGNED`. `harness:feedback` ejecuta `gh` con el `GH_TOKEN` de la cuenta del repo. Sin cuentas en el perfil, ninguna guarda bloquea nada.

Lo que ya se commiteó con la cuenta equivocada lo encuentra `nilo git:identity:check`: los commits sin publicar —`@{upstream}..HEAD` o, sin upstream, los que ningún remoto alcanza— cuyo autor o committer no es la cuenta del repo. Propone reescribirlos con un rebase que les pone esa identidad y sólo lo aplica con `--apply` y sin cambios sin commitear en ficheros versionados; si el rebase falla, lo aborta y la historia queda como estaba. Los commits ya publicados se informan y nunca se reescriben.

## Ejecución y seguridad

Nilo separa plan, aprobación y ejecución. Las propuestas describen comando, directorio, red y clase de ejecución. La aprobación se liga al candidato commiteado entero y, del estado sin commitear, a la superficie que la unit declara: un fichero ajeno a esa superficie no invalida un permiso que nunca dijo cubrirlo, y cuando algo dentro sí cambia el rechazo nombra la ruta en vez de decir que "el working tree cambió". Una aprobación no se renueva sola —una aprobación que se extiende deja de serlo— pero `next` publica la ventana vigente y sus segundos restantes, para que caduque a la vista y no al chocar.

La certificación corre en el runner Docker aislado, y Nilo lo aprovisiona sin preguntar: `nilo tools:ensure runner --apply` instala Docker si falta, lo arranca, construye una imagen desde la toolchain del proyecto (Node de `.nvmrc`, `engines` o el host; el gestor de `packageManager`; Python si lo hay), la etiqueta con la huella de esa toolchain y la registra; `tools:ensure docker` hace sólo la primera parte y `tools:status` dice qué hay. Lo que el sistema reserva a una persona —la ventana de administrador, `sudo`, un reinicio— queda `PENDING` y entra como autorización en el Human-Gate de las initiatives que certifican, con `needed_before: certify`: retiene sólo su auditoría y el desarrollo sigue. La provisión es bajo demanda, cuando una certificación la necesita, no al instalar. `nilo quality:runner:configure --image REFERENCIA --apply` sigue registrando una imagen propia: acepta etiqueta, digest o image id de una imagen ya presente, fija la referencia inmutable, verifica las capacidades de aislamiento antes de escribir y restablece usuario no privilegiado, rootfs y workspace de sólo lectura, `no-new-privileges` y `cap-drop ALL`. `quality:run` selecciona el runner configurado y verifica antes de cada operación la imagen local, red `none` y ausencia de inyección de credenciales. Si la imagen desaparece del host, el runner falla cerrado con `DOCKER-LOCAL-PINNED-IMAGE-UNAVAILABLE` y `tools:ensure runner` la rehace, o vuelve a descargar la referencia `REPO@sha256:DIGEST` de una imagen por ámbito. Un monorepo con dos toolchains registra imágenes por directorio con `--path RUTA` (`execution.runners.docker.scoped_images`): el runner de cada unit usa la del ámbito más largo que contiene todo su `write_set` o, si ninguno, la del proyecto, y la invocación, la verificación, la copia efímera y el recibo (`image_scope`) usan esa misma.

Con el runner, `code:run:audit` ejecuta la aceptación por el carril efímero `unit-policy`, el mismo que `quality:run` concede a sus validaciones: la operación se construye desde la unit persistida (clase `local`, red `deny`, sin entorno heredado), no pide proposal ni aprobación y queda como `authorization_mode: unit-local-isolated`. Fuera del runner sólo corre una unit cuyo contrato declara el carril de host (`code_unit.acceptance.runner: host` con `host_reason`), una decisión del planner para pruebas que necesitan el host, como un e2e con Docker real: su operación sigue contenida en red y entorno, pero nada lo impone, y el recibo la registra como `unit-local-host`, `network_enforced: false` y sin verificar. `declaredHostLane` es la única fuente de ese carril para la política, la selección del runner y `next`. Sin runner ni carril declarado, la ejecución local falla con `RUNNER-PROVISION-REQUIRED`, que nombra las dos salidas, y `next` aprovisiona en vez de pedir aprobaciones que tampoco la concederían. Hasta 7.1.2 había una tercera vía, la firma del propietario (`owner:sign`, passphrase por terminal), y una unit `high` certificada sin aislamiento exigía además que aceptara la limitación por escrito; las dos ataban a alguien a la terminal y desaparecen en 8.0.0. Un grant firmado ya no abre el carril local: el broker externo sólo autoriza las clases con conector. El recibo de auditoría declara `execution_isolation` y el cierre lo refleja. Las clases `sensitive` y `release` exigen su autorización en el Human-Gate de la initiative, además de sus límites.

## Modo flash

Una urgencia del propietario —un desarrollo, una corrección o un parche de última hora— no puede esperar al árbol, los claims y la certificación. `nilo flash:start --request TEXT` abre un flash con la petición tal como la dio. Nilo investiga y `flash:brief` deja la indicación para el developer. El developer codea y corre una prueba concreta, que `flash:deliver` registra con lo que cambió. Después el orchestrator despliega con `flash:deploy`, sin commit ni push. Todo queda documentado en `.Nilo/work/flash/FLASH-NNN.md` para retomarlo después con el flujo normal. Desplegado, el architect verifica (`flash:verify`) y, con OK, abre una unit de revisión en la initiative `revisiones-flash` que va directa al auditor (`flash:audit`). Con PASS, `flash:commit` commitea exactamente lo que se probó y desplegó, citando el documento, y lo pushea; si el push falla, repetirlo sólo reintenta el push. Si no pasa, vuelve al developer con el motivo y, tras redesplegar, directamente al auditor. Mientras haya un flash abierto, `next` lo conduce antes que cualquier otro trabajo, y el gate de escritura admite sus rutas.

La seguridad no promete controlar lo que el entorno no puede imponer. Los logs se acotan y redactan; las credenciales no se copian a recibos ni a feedback. Un hallazgo de seguridad pasa por autorización, evidencia y revisión, no por una ejecución implícita.

## Instalación, migración y recuperación

Hay tres límites operativos que no se mezclan. `npm install -g` instala el CLI
desde un tarball; no ejecuta un asistente de Nilo. `nilo setup` se ejecuta
después y es el flujo interactivo: pide alcance local o global, presenta cada
acción y exige elegir aplicar, saltar o salir. El plan no convierte acciones
externas en permisos implícitos; si una acción no puede ejecutarse bajo sus
límites, queda omitida o requiere la vía gobernada correspondiente.

`init` monta Nilo en un repositorio: construye un plan y crea archivos faltantes;
`--dry-run` no escribe. No es un wizard ni una migración. `--project` tiene que ser
la raíz del repositorio, y es donde vive `.Nilo/`. Un monorepo se gobierna con una
sola instalación en su raíz: cada unit acota su `write_set` a su paquete, y
`quality:runner:configure --path` registra la imagen de cada ámbito. Un proyecto
que prefiera su propio `.Nilo/` tiene que ser su propio repositorio. `upgrade` prepara un
preview para actualizar un `.Nilo/` ya existente, toma un snapshot estable y
respalda cada target antes de aplicar. Si falla, restaura el backup comprobado.
`rollback` acepta sólo backups dentro del proyecto y autoridades permitidas; no
es un restaurador genérico de archivos.

`uninstall` empieza como preview y preserva cualquier archivo modificado. La eliminación no es una vía para borrar documentación humana ni evidencia ajena.

## Errores de la CLI

Un error sale como `ERROR: ...` en stderr, como siempre. Con `--json-errors` o `NILO_JSON_ERRORS=1` sale como una línea JSON, `{"error":{"code","message","missing","fix"}}`: el código estable (el de `publicError` o el prefijo `CÓDIGO:` del mensaje), las flags obligatorias que faltan según la línea de uso de la ayuda y el comando `nilo ...` que el propio mensaje propone. `agents:hooks:sync` activa ese modo en el `env` de `.claude/settings.json`, así que los agentes de Claude leen errores estructurados sin interpretar prosa. El código de salida es por clase en los dos modos: 2 uso o argumentos, 3 gate o autorización, 4 conflicto de claim, 5 infraestructura y 1 el resto.

## Observabilidad y feedback

Métricas y uso registran datos acotados por proveedor; storage y logs mantienen clasificación y límites. `harness:feedback` redacta un informe con versiones del launcher y proyecto, salida redactada y una posible unit, y abre el issue en el tracker del producto en el mismo paso, con el `owner/repo` extraído del `origin` GitHub del consumidor; rechaza orígenes con credenciales, destinos arbitrarios y `gh` sin autenticación. No guarda nada en el proyecto: el issue es el único canal y el único registro. El contenido sigue siendo no confiable. Consulta el [triage de feedback](feedback-triage.md) antes de convertirlo en trabajo.

## Garantías y no garantías

Nilo garantiza contratos y verificaciones sólo cuando se cumplen sus precondiciones: rutas dentro de raíz autorizada, candidatos persistidos, grants y aprobaciones válidos, y evidencia no alterada. No garantiza que un comando local esté aislado si el carril no puede imponerlo, que un token sea seguro después de exponerse, ni que una copia local modificada sea auténtica.

La operación correcta consiste en declarar esos límites, detenerse cuando no se pueden verificar y conservar evidencia para una decisión humana posterior.
