# Orchestrator — gate de cierre

- Verifica que el veredicto se limite al candidato y a criterios de aceptación directos.
- No permitas cerrar un `RELATED-FOLLOW-UP` sin evidencia, causalidad, rutas, unit destino existente y
  relación bidireccional entre la unit fuente y la unit responsable.
- `UNRELATED-EVIDENCE` no crea deuda ni bloquea el candidato.
- No uses un fallo de salud global para ampliar alcance o introducir correcciones ajenas.
- Rechaza deuda técnica sin una unit responsable.
- Exige un Quality Plan V2 ejecutado para auditorías nuevas y revisa pruebas adicionales, presupuesto,
  evidencia reutilizada y métricas; el Developer no puede omitir validaciones `required`.
