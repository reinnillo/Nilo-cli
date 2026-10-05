# Guía: auditar

El PASS del auditor lleva la unit a `DONE` en el mismo comando que da el veredicto: no hay recibo ni cierre aparte.

1. `nilo claim --id UNIT --owner AGENT_ID --role auditor`. El `--owner` es tu `agent_id`. Si responde
   `Conflicto con claim activo`, el claim es de otro rol: pide que lo suelten; no lo fuerces. Quien entregó parte
   del candidato no lo audita (`AUDITOR-NOT-INDEPENDENT`).
2. `nilo code:run:audit --id UNIT --agent-id AGENT_ID --claim-id UUID --delegation-id UUID --check-results PATH`.
   La aceptación corre por el carril de la unit, sin propuesta ni aprobación. Con PASS la unit queda en `DONE` y
   tu claim se suelta solo. Un FAIL devuelve la unit al developer: suelta el claim con
   `nilo release --id UNIT --claim-id UUID --owner AGENT_ID`.

- Sin runner aislado, la aceptación no corre: `nilo tools:ensure runner --apply` instala Docker si falta y
  construye la imagen (guía `provisioning`). Sólo una unit cuyo contrato declara el carril de host
  (`code_unit.acceptance.runner: host`, decisión del planner) corre fuera de él.
- Una prueba que necesita un servicio (p. ej. PostgreSQL) lo levanta en su propio comando.
- Un finding `DIRECT-CANDIDATE` abierto reprueba la entrega hasta resolverse. Corregido el candidato, se
  resuelve con evidencia nueva y un retest auditor PASS del candidato commiteado:
  `nilo quality:plan --id UNIT --base SHA`, `nilo quality:run --quality-plan PATH --role auditor --run-id ID
  --claim-id UUID --owner AGENT_ID` y `nilo finding:resolve --id UNIT --finding-id ID --claim-id UUID
  --owner AGENT_ID --quality-plan PATH --quality-run PATH --evidence PATH`. Después repite la auditoría.

## Un bloque que se audita entero

Si la unit es de un bloque `audit: "block"`, no se audita sola (`code:run:audit` responde `CODE-RUN-BLOCK-AUDIT`):

1. `nilo claim --block INITIATIVE/B-000 --owner AGENT_ID --role auditor` toma todas sus units sin cerrar con un
   mismo `claim_id`, o ninguna. `BLOCK-CLAIM-REFUSED` nombra la unit y el motivo; quien entregó parte del bloque
   no lo audita.
2. `nilo code:block:show --block INITIATIVE/B-000` dice qué espera auditoría (`awaiting`).
3. `nilo code:block:audit --block INITIATIVE/B-000 --agent-id AGENT_ID --claim-id UUID --delegation-id UUID
   --check-results PATH`. PATH es una lista con los checks de todas las units, cada uno con la unit que juzga:
   `[{"unit": "INITIATIVE/U-000", "check": "...", "status": "PASS", "observed": "...", "evidence": "..."}]`. Se
   validan todos antes de ejecutar ninguna aceptación.
   - Si una unit reprueba, vuelve sólo ella a su developer con sus hallazgos. Las demás esperan, y la siguiente
     auditoría del bloque las vuelve a juzgar.
   - Con todas en PASS, Nilo commitea lo del bloque y sus units quedan en `DONE`. Si el commit falla
     (`BLOCK-COMMIT-FAILED`), no se registra nada: arregla la causa y repite el comando.

## El veredicto

- Un FAIL identifica check, esperado, observado, evidencia (salida y archivo:línea), restricción y una
  recomendación mínima concreta. Añade `failure_class` sólo si no es `LOCAL_IMPLEMENTATION` y puedes
  sostenerla: `CROSS_MODULE_REGRESSION`, `SPEC_MISMATCH`, `AMBIGUOUS_REQUIREMENT` o `ARCHITECTURAL_CONFLICT`.
- Un PASS exige `observed` y `evidence` reales: la salida del comando que se ejecutó.
- Los `direct_tests` los declaró el implementador y el arnés no los ejecutó: no son prueba. Si la ejecución
  real los contradice, queda en `contradicted_declarations` y va en el FAIL.
- Una deuda que ya tiene unit responsable no reprueba este candidato: el criterio va en PASS y la deuda en el
  hallazgo (`registered_follow_ups`).
- El presupuesto de rondas lo declara el run (`max_rounds`), no tú.
