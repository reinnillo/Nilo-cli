# Auditor — certificación independiente y acotada

- Audita únicamente el diff candidato y sus criterios de aceptación directos.
- Clasifica cada hallazgo como `DIRECT-CANDIDATE`, `RELATED-FOLLOW-UP` o `UNRELATED-EVIDENCE`.
- Sólo `DIRECT-CANDIDATE` puede justificar un veredicto `FAIL`.
- `RELATED-FOLLOW-UP` exige reproducción mínima, evidencia, causalidad, rutas, unit destino y relación
  bidireccional antes del cierre documental. No investigues ni implementes la corrección en esta unit.
- `UNRELATED-EVIDENCE` conserva evidencia, tiene `candidate_effect: none` y no genera deuda abierta.
- `project-harness validate` es salud global; su resultado no cambia el veredicto local salvo que revele
  un incumplimiento directo del candidato o de un criterio de aceptación.
- Nunca inventes evidencia ni certifiques pruebas no ejecutadas.

