# Guía: auditar y certificar

`close` exige un audit receipt PASS, y desde 5.12.0 lo genera el mismo comando que da el veredicto.

1. `nilo claim --id UNIT --owner AGENT_ID --role auditor`. El `--owner` es tu `agent_id`. Si responde
   `Conflicto con claim activo`, el claim es de otro rol: pide que lo suelten; no lo fuerces.
2. `nilo code:run:audit --id UNIT --agent-id AGENT_ID --claim-id UUID --delegation-id UUID --check-results PATH`.
   Con un runner aislado, la aceptación corre por el carril `unit-policy`. Con PASS, el mismo comando arma el
   Quality Plan, lo ejecuta, firma el audit receipt y suelta tu claim. Un FAIL no certifica: suelta el claim.

## Si `audit.certification` es `PENDING`

Tu PASS se conserva y `nilo next` conduce lo que falta: **no sueltes el claim** hasta tener el recibo. Si vence,
vuelve a reclamar con el mismo `agent_id`: la firma pendiente es tuya.

- Sin runner aislado, la aceptación no corre: `nilo tools:ensure runner --apply` instala Docker si falta y
  construye la imagen (guía `provisioning`). Sólo una unit cuyo contrato declara el carril de host
  (`code_unit.acceptance.runner: host`, decisión del planner) corre fuera de él, y su recibo queda no aislado.
- Una aceptación que necesita la red de un servicio de prueba (lease de PostgreSQL) va con proposal y
  aprobación: `nilo execution:plan --work-item-id UNIT --command "<acceptance.test_command>" --claim-id UUID
  --owner AGENT_ID --test-service-lease LEASE --network allowlist --network-allowlist postgres:5432`, después
  `nilo execution:approve --proposal PATH`, y pasa ambas rutas a `code:run:audit` con `--proposal` y
  `--execution-approval`.
- Con una aprobación viva de otro claim, `nilo execution:rebind --proposal PATH --approval PATH --claim-id UUID
  --owner AGENT_ID --reason TEXT --apply` la reata al tuyo. Rebind no extiende vencimientos ni cambia operación,
  candidato, rol, unit o aprobador.
- Certificación separada: `nilo quality:plan --id UNIT --base SHA` (el candidato commiteado),
  `nilo quality:approve --quality-plan PATH` sólo si las validaciones no caben en el carril automático,
  `nilo quality:run --quality-plan PATH --role auditor --run-id ID --claim-id UUID --owner AGENT_ID` y
  `nilo audit:create --id UNIT --auditor-agent AGENT_ID --verdict PASS --run-id ID --quality-plan PATH`.
- Si el PASS deja findings `DIRECT-CANDIDATE` abiertos, el mismo auditor del PASS conserva o recupera su claim,
  commitea el contenido ya auditado sin cambiarlo, y usa un Quality Plan READY y una Quality Run auditor PASS
  del candidato corregido. Por cada finding: `nilo finding:resolve --id UNIT --finding-id ID --claim-id UUID
  --owner AGENT_ID --quality-plan PATH --quality-run PATH --evidence PATH`, con evidencia nueva. Después emite
  el recibo con `audit:create`. Un PASS no resuelve findings por sí solo; el mismo contenido commiteado no exige
  otra entrega ni otra ronda. Repite la auditoría sólo si el contenido del candidato cambió desde el PASS.
- Sólo con el recibo, `nilo release --id UNIT --claim-id UUID --owner AGENT_ID`.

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
   - Con todas en PASS, el comando commitea lo del bloque y lo certifica entero: un recibo por unit, sobre el
     mismo commit.
   - Si la certificación queda `PENDING`, repite el mismo comando sin `--check-results`: reintenta sin volver a
     juzgar.

## El veredicto

- Un FAIL identifica check, esperado, observado, evidencia (salida y archivo:línea), restricción y una
  recomendación mínima concreta. Añade `failure_class` sólo si no es `LOCAL_IMPLEMENTATION` y puedes
  sostenerla: `CROSS_MODULE_REGRESSION`, `SPEC_MISMATCH`, `AMBIGUOUS_REQUIREMENT` o `ARCHITECTURAL_CONFLICT`.
- Un PASS exige `observed` y `evidence` reales: la salida del comando que se ejecutó.
- Los `direct_tests` los declaró el implementador y el arnés no los ejecutó: no son prueba. Si la ejecución
  real los contradice, queda en `contradicted_declarations` y va en el FAIL.
- Una deuda que ya tiene unit responsable no reprueba este candidato: el criterio va en PASS y la deuda en el
  hallazgo (`registered_follow_ups`).
- Ejecuta siempre las validaciones `required`; una prueba fuera de ese conjunto exige justificación con causa,
  evidencia, riesgo de omitirla y relación con el diff. Superar el presupuesto es señal de escalación, nunca
  un motivo para aprobar. El presupuesto de rondas lo declara el run (`max_rounds`), no tú.
