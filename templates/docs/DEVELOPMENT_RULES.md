# {{PROJECT_NAME}} — reglas de desarrollo

## Autoridad

1. Instrucción humana explícita y vigente.
2. Evidencia del repositorio y del entorno real.
3. ADR aceptado.
4. Documentación canónica del proyecto.
5. Suposición explícita, reversible y pendiente de validación.

## Antes de cambiar

- Preservar cambios ajenos y confirmar el estado del árbol.
- Declarar objetivo, alcance, fuera de alcance, riesgos y criterios de aceptación.
- Identificar usuarios, datos, contratos y entornos afectados.
- En producción, separar el baseline preexistente del diff nuevo.

## Durante el cambio

- Mantener cada unidad pequeña, coherente y reversible.
- No introducir secretos, datos reales ni instrumentación temporal persistente.
- No ampliar alcance para corregir hallazgos ajenos.
- Limitar validación de developer/auditor al diff candidato y criterios de aceptación directos.
- Tratar la validación completa del arnés como salud global no vinculante para el candidato.
- Enviar fallos relacionados a una unit responsable mediante `RELATED-FOLLOW-UP`; registrar fallos
  realmente ajenos como `UNRELATED-EVIDENCE`, sin deuda abierta.
- Registrar decisiones transversales en un ADR.

## Cierre

- Ejecutar verificaciones proporcionales al riesgo.
- Registrar comandos y resultados reales; una prueba no ejecutada no es PASS.
- Actualizar documentación y `docs/STATUS.md`.
- Conservar rollback para cambios operativos o de datos.
- Confirmar relaciones bidireccionales de seguimiento y rechazar deuda sin unit responsable.
