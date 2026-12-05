# Guía: cerrar una unit

No hay cierre aparte: una unit llega a `DONE` con el PASS del auditor o, si no exige auditoría, con su entrega
(`history:record --outcome COMPLETED`). Al llegar, Nilo suelta su claim, completa sus delegaciones y regenera
`current`.

- Verifica que el veredicto se limite al candidato y a sus criterios de aceptación directos.
- No cierres un `RELATED-FOLLOW-UP` sin evidencia, causalidad, rutas, unit destino existente y relación
  bidireccional. Si la unit destino ya está `DONE`, el drift de su evidencia histórica queda como warning.
- `UNRELATED-EVIDENCE` no crea deuda ni bloquea el candidato. Un fallo de salud global no amplía el alcance. No se
  pierde: Nilo lo deja en una nota (`note:list`), nueva o la abierta que ya habla de lo mismo, y el finding guarda
  su número.
- Rechaza deuda técnica sin unit responsable.
- Un finding `DIRECT-CANDIDATE` abierto reprueba la entrega: el PASS no llega hasta resolverlo (guía
  `audit`).
- Una pregunta del Human-Gate con `needed_before: close` retiene el paso que lleva la unit a `DONE`. No esperes
  con la unit: `next` sigue con otro trabajo, y cuando el propietario esté se la preguntas en lote (guía
  `human-gate`).
- Antes de decir "terminado": pruebas, `git diff --check` (con git), findings, `generate` y `validate`. Si falta
  un gate, reporta el bloqueo exacto.
