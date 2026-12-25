# Upgrade 2.0.1, de la numeración anterior — Execution, rollback y storage

Patch de seguridad compatible con instalaciones `standalone` y `ecosystem`.

- Approval: `APPROVED → RESERVED → EXECUTING → CONSUMED`; excepción incierta → `FAILED_UNCERTAIN`.
- Rollback: manifest ligado al proyecto y autoridades descubiertas; paths contenidos y hashes verificados.
- Storage: límites por run para records, projects, directories, queue, bytes y deadline; receipt con
  truncamiento, uso y backpressure.
- Roles: `assigned_role` restringe implementación, no las fases `AWAITING_AUDIT`,
  `AWAITING_SECURITY_RETEST` o `AWAITING_ORCHESTRATOR`.
- Findings: drift `UNRELATED-EVIDENCE` se conserva como warning no bloqueante; drift directo/relacionado
  y corrupción estructural siguen bloqueando.
- Lifecycle DIRECT: wrapper firmado `OPEN|RESOLVED` sin reescribir el body. `finding:resolve` es
  auditor-only y liga candidato limpio, plan READY, run PASS y evidencia nueva exactos.
- Claims: recovery de expiración restaura el estado previo y evita dejar una unit huérfana en `IN_PROGRESS`.

La migración conserva preview puro, backup verificable, `--apply` explícito, reconciliación del manifest,
rollback e idempotencia. No instala ni actualiza consumidores automáticamente.
La migración incorpora lifecycle OPEN firmado a findings runtime legados sin alterar su body/hash y el
segundo apply es no-op.
