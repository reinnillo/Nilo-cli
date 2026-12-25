# Guía: auditar

Cada entrega de código se juzga en cuanto llega, aunque sus hermanas de bloque sigan trabajando. Un auditor juzga
sólo las de riesgo alto (`high`, `critical` o `l5`); las demás las cierra su aceptación, que Nilo lanza con cada
entrega (`nilo code:block:accept` la lanza a mano), por el mismo camino.

A lo de riesgo alto Nilo le lanza su auditor en cuanto llega la entrega, como proceso de la CLI y sin esperar a la
sesión: `next` da su run (`nilo external:status --run RUN --wait`) y no hay que delegar otro. Si no puede (cuenta en
pausa, tope o presupuesto llenos, CLI sin sesión), `next` propone delegarlo y dice por qué; en una sesión
desatendida no hay a quién delegarlo dentro de ella: espera y se reintenta (guía `autonomy`). Si su run termina sin
veredicto, `next` lo vuelve a encargar.

Una unit que depende de una hermana se juzga con ella o cuando se cierra (`waits_for`), y las que comparten ficheros,
juntas. Con la última del bloque corre además la comprobación conjunta: la aceptación de las ya cerradas y las
validaciones del proyecto. El PASS lleva la unit a `DONE` en el mismo comando que da el veredicto: no hay recibo ni
cierre aparte.

1. `nilo claim --block INITIATIVE/B-000 --owner AGENT_ID --role auditor` toma las entregas de riesgo alto que
   puedes juzgar ya con un mismo `claim_id`, o ninguna. El `--owner` es tu `agent_id`. `BLOCK-CLAIM-REFUSED` nombra la
   unit y el motivo: quien entregó parte del bloque no lo audita (`AUDITOR-NOT-INDEPENDENT`). Una unit de código
   no se reclama sola como auditor (`CLAIM-AUDIT-BY-BLOCK` da el comando del bloque).
2. `nilo code:block:show --block INITIATIVE/B-000` dice qué se puede juzgar ya y quién (`judgeable`), qué espera
   a otra y qué sigue trabajando.
   `nilo code:block:checks --block INITIATIVE/B-000 --out PATH` te escribe en PATH la lista de checks de lo tuyo
   (cada check de cada unit que juzgas y cada `DIRECT-CANDIDATE` abierto) con `status` y evidencia vacíos: rellénalos tras
   juzgar, sin tocar `unit`, `check` ni `finding`. No la copies a mano.
3. `nilo code:block:audit --block INITIATIVE/B-000 --agent-id AGENT_ID --claim-id UUID --delegation-id UUID
   --check-results PATH`. PATH es el que traen `next` y tu `launch_prompt` (`.Nilo/runtime/block-audits/INITIATIVE/B-000/check-results.json`):
   una lista con los checks de las units que tomaste, cada uno con la unit que juzga:
   `[{"unit": "INITIATIVE/U-000", "check": "...", "status": "PASS", "observed": "...", "evidence": "..."}]`. Se
   validan todos antes de ejecutar ninguna aceptación, y la de cada unit corre por su carril, sin propuesta ni
   aprobación.
   - El comando no espera a la suite: comprueba al momento lo que lo impide (checks, claim, bloque listo), lanza
     la auditoría desacoplada y devuelve su `run_id`. Lee el veredicto con `nilo code:block:status --run RUN
     --wait` (espera hasta 9 minutos; si sigue, vuelve a pedirlo), o añade `--wait` al propio `code:block:audit`.
     Si el host corta el comando o terminas el turno, el run sigue y tu claim del bloque es suyo hasta que se
     cierra; repetir el comando con el run vivo te devuelve ese mismo run.
   - Si una unit reprueba, vuelve sólo ella a su developer con sus hallazgos, y Nilo suelta tu claim del bloque.
     Las que dependen de ella esperan a juzgarse con su corrección; las demás se prueban sin ella y se cierran.
   - Con cada PASS, Nilo hace un commit por unit y por repo con lo de su reserva, en orden de dependencias, la unit
     queda en `DONE` y tu claim se suelta solo. Si un hook de git rechaza el commit de una unit, esa vuelve a su
     developer como un FAIL con la salida del hook; las que dependen de ella en el bloque esperan a juzgarse con su
     corrección, y las demás se cierran. Sin identidad de git (`BLOCK-COMMIT-FAILED`) no se registra nada:
     configúrala y repite el comando.
   - Si no puedes juzgar una unit sin un diagnóstico (un fallo que no sabes atribuir), pide el debugger sobre
     ella: `nilo code:run:debug:open --id UNIT --claim-id UUID --reason TEXT`. Suelta tu claim del bloque
     y no gasta ronda; la unit se vuelve a auditar cuando el debugger la devuelve (guía `debugging`).

- La aceptación corre en el host, por el carril de la unit.
- En una unit `visual: true` de riesgo `high`, `critical` o `l5`, el brief incluye `visual_evidence` con ámbito
  de lectura `visual`. Abre sus capturas y contrasta criterios, estados, tamaños, legibilidad, contraste, foco y
  desbordamientos, además de consola y peticiones fallidas. Cita archivos y observaciones en los checks: que
  exista evidencia no equivale a PASS. El comando de aceptación del proyecto debe dejar archivos en
  `acceptance.visual_evidence`; si falta o está vacío, la aceptación reprueba con `VISUAL-EVIDENCE-REQUIRED`,
  incluso si el comando terminó con exit 0. Nilo conserva cada ejecución fuera del candidato para que sus rutas
  sobrevivan al árbol aislado. En riesgo bajo no se exige esta revisión visual.
  Verifica que las capturas corresponden al candidato y cubren sus estados y tamaños; no infieras de una
  imagen que funcionan interacciones que no muestra. El ámbito visual sólo amplía la lectura de la evidencia.
- Si falla en el árbol aislado, Nilo repite el comando una vez sobre el candidato y lo ejecuta una vez sobre la
  base. `acceptance_comparison` registra la atribución por comando: `CAUSADO` (base verde y candidato rojo dos
  veces) reprueba; `PREEXISTENTE` (base y candidato rojos) abre un seguimiento con las tres ejecuciones y no
  gasta ronda si nada más falla; `INESTABLE` (el candidato cambia de resultado) deja la unit sin cerrar, sin
  gastar ronda. `next` pide estabilizar la prueba o su entorno antes de volver a juzgar; no delega otro diagnóstico.
  El veredicto aclara que el comando puede abarcar más que el write-set: no atribuye pruebas individuales a partir
  de su texto. Un hallazgo independiente del auditor sigue reprobando. Sin árbol aislado no compara la base y
  conserva el fallo, indicando la limitación.
- Una unit `refactor` (una reorganización) corre su aceptación en la base y en el candidato: si no pasa en la base,
  reprueba con `REFACTOR-BASE-RED`, porque no puede probar que conserva el comportamiento.
- Si una app que el bloque toca tiene contrato de arquitectura, su `check` corre una vez en la aceptación del bloque.
  Una violación nueva reprueba (`ARCHITECTURE-CHECK-FAILED`) sea cual sea el riesgo, igual sin auditor; lo que ya
  estaba en su registro de lo existente no. El veredicto no lo relaja ni lo discute: es la regla que eligió el
  propietario (guía `architecture`).
- Si con lo que juzgas se completan los lados de una interfaz con `check`, Nilo lo corre con el código real de los dos
  (`interface_checks`), sea cual sea el riesgo: si falla, reprueba quien la usa; si el otro lado no está en esta máquina,
  la entrega queda sin juzgar, nunca en PASS. Al cerrarse todos queda como validación `contrato` del proyecto, que
  corre en cada comprobación conjunta y en `nilo inspect`. Que un lado pase contra una simulación del otro no lo prueba.
- Una prueba que necesita un servicio (p. ej. PostgreSQL) lo levanta en su propio comando.
- Un finding `DIRECT-CANDIDATE` abierto reprueba su unit hasta que lo verificas corregido en la auditoría del
  bloque: un check más en PATH, `{"unit": "INITIATIVE/U-000", "finding": "ID", "status": "PASS", "observed": "...",
  "evidence": "..."}`. Con el PASS de la unit, Nilo lo resuelve sobre su commit. Sin ese check, o con
  FAIL, la unit vuelve a su developer.
- Una deuda que no es de este candidato va en `nilo finding:add --classification RELATED-FOLLOW-UP`. Sin
  `--target-id` abre un seguimiento del bloque, y la sesión del orchestrator crea la unit que la asume.

## El veredicto

- Un FAIL identifica check, esperado, observado, evidencia (salida y archivo:línea), restricción y una
  recomendación mínima concreta. Añade `failure_class` sólo si no es `LOCAL_IMPLEMENTATION` y puedes
  sostenerla: `CROSS_MODULE_REGRESSION`, `SPEC_MISMATCH`, `AMBIGUOUS_REQUIREMENT` o `ARCHITECTURAL_CONFLICT`.
- Un PASS exige `observed` y `evidence` reales: la salida del comando que se ejecutó.
- Los `direct_tests` declarados los escribió el implementador y el arnés no los ejecutó: no son prueba. Si la
  ejecución real los contradice, queda en `contradicted_declarations` y va en el FAIL. El que trae `verified: true`
  (`source: code:run:try`) sí lo corrió Nilo, sobre esta misma entrega.
- Una deuda que ya tiene unit responsable no reprueba este candidato: el criterio va en PASS y la deuda en el
  hallazgo (`registered_follow_ups`).
- El presupuesto de rondas lo declara el run (`max_rounds`), no tú.

## El plan de una initiative

Una initiative con alguna unit de riesgo `high`, `critical` o `l5`, o con más units abiertas que
`agent_runtime.plan_audit.min_units` (8), no lanza las que no empezaron hasta tu PASS. No hay claim ni diff: lees
`.Nilo/work/queue/<initiative>/` y juzgas el plan contra `nilo guide planning`, nunca contra lo que tú harías.

- Una initiative resuelve un problema; cada unit tiene un objetivo verificable, criterios que lo comprueban y un
  write-set que lo cubre sin abarcar más.
- Su prueba de aceptación juzga lo que la unit cambia: `nilo plan:lint --initiative ID` da las señales de pruebas
  amplias o compartidas y de dependencias que faltan; una justificada vale si su motivo es cierto.
- `depends_on` refleja lo que una unit lee de otra, el riesgo es el del cambio y lo que es del propietario va al
  Human-Gate, no a una unit.
- Un FAIL lleva un `--finding` por hallazgo demostrable: la unit, qué incumple de la guía y la corrección mínima.
  Sin hallazgo demostrable, PASS: una preferencia no es un hallazgo.
