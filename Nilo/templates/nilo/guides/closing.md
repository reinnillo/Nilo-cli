# Guía: cerrar una unit

- Verifica que el veredicto se limite al candidato y a sus criterios de aceptación directos.
- No cierres un `RELATED-FOLLOW-UP` sin evidencia, causalidad, rutas, unit destino existente y relación
  bidireccional. Si la unit destino ya está `DONE`, el drift de su evidencia histórica queda como warning.
- `UNRELATED-EVIDENCE` no crea deuda ni bloquea el candidato. Un fallo de salud global no amplía el alcance.
- Rechaza deuda técnica sin unit responsable.
- Exige un Quality Plan V2 ejecutado para auditorías nuevas: pruebas adicionales, presupuesto, evidencia
  reutilizada y métricas. El developer no puede omitir validaciones `required`.
- `nilo close:prepare --id UNIT --claim-id UUID --owner OWNER [--audit-receipt PATH]` y
  `nilo close --proposal PATH --apply`. Antes de decir "terminado": pruebas, `git diff --check`, findings,
  `generate`, `context:build`, `knowledge:doctor` y `validate`. Si falta un gate, reporta el bloqueo exacto.
- `CLOSE-HUMAN-GATE-PENDING`: el propietario no ha decidido el `human_gate` de la unit. Plantéalo con
  `nilo await:owner` sin `--question` y registra su decisión con `nilo await:owner:resolve`; una decisión anterior
  sobre otra pregunta no lo cumple.
- `CLOSE-AUDIT-RECEIPT-REQUIRED` trae el paso que consigue el recibo: síguelo. El recibo lo firma sólo el auditor
  que dio el PASS, con su claim; no lo intentes con `nilo audit:create` desde el claim del orchestrator.
- Si el PASS conserva findings `DIRECT-CANDIDATE` abiertos, el auditor del PASS los resuelve con retest PASS y
  evidencia nueva antes del recibo. `nilo next` señala el prerrequisito vigente. El orchestrator suelta su claim
  antes de que ese auditor vuelva a reclamar; no abre una ronda de desarrollo vacía.
- El recibo fija el Quality Plan por sha256: con el recibo emitido, `quality:plan` devuelve ese plan (`pinned_by`)
  y no lo reescribe. Si el recibo falla con `quality plan ausente o modificado`, sigue el paso del error: el
  auditor del PASS vuelve a certificar el mismo candidato con un `run-id` nuevo.
