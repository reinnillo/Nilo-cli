# Project Harness — reglas de desarrollo

```text
DOC-ID: DOC-DEVELOPMENT-RULES
STATUS: DRAFT
OWNER: TODO
LAST-VERIFIED: 2026-09-10
UPDATE-TRIGGERS: cambia el contrato, la evidencia, el responsable o una dependencia relacionada
```

## Navegacion

- [Indice documental](README.md)
- [TESTING.md](TESTING.md)
- [SECURITY.md](SECURITY.md)
- [adr/README.md](adr/README.md)

## Busqueda rapida

```powershell
rg -n "DOC-ID|STATUS:|OWNER:|LAST-VERIFIED" .harness/docs
rg -n "TODO|DECISION-REQUIRED|BLOCKED|DEPRECATED" .harness/docs
rg -n "DOC-DEVELOPMENT-RULES|DEVELOPMENT_RULES" .harness/docs
```


## Autoridad

1. Instrucción humana explícita y vigente.
2. Contratos `ACTIVE` del Harness global, cuando el proyecto pertenece a un ecosistema.
3. Contratos `ACTIVE` y documentación `.harness/docs` del proyecto como extensión local.
4. Evidencia del repositorio y del entorno real.
5. ADR aceptado.
6. Suposición explícita, reversible y pendiente de validación.

Una fuente local no puede redefinir una autoridad global. Si existe solapamiento o contradicción,
ejecutar `project-harness knowledge:reconcile` y resolverla antes de implementar.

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
- Ejecutar las validaciones `required` del Quality Plan V2. Pruebas adicionales del Auditor requieren
  justificación estructurada; el presupuesto es señal de riesgo y no un timeout de aprobación.
- Tratar la validación completa del arnés como salud global no vinculante para el candidato.
- Enviar fallos relacionados a una unit responsable mediante `RELATED-FOLLOW-UP`; registrar fallos
  realmente ajenos como `UNRELATED-EVIDENCE`, sin deuda abierta.
- Drift de archivos de evidencia en `UNRELATED-EVIDENCE` se conserva como warning de integridad y no
  bloquea candidato, auditoría ni cierre. Drift equivalente en `DIRECT-CANDIDATE` o `RELATED-FOLLOW-UP`
  sigue siendo bloqueante; hash, clasificación, ownership y relaciones del finding siempre se verifican.
- Un `DIRECT-CANDIDATE` nace `OPEN` y bloquea PASS, validate y close. Sólo el auditor propietario de
  un claim activo puede resolverlo con `finding:resolve`, sobre un candidato nuevo y limpio, Quality
  Plan READY, Quality Run auditor PASS y evidencia nueva, todos ligados por hash. El body histórico no
  se reescribe: su drift tras una resolución válida es warning; cualquier drift del retest o resolución bloquea.
- Todo campo de la operacion que altere que binario se ejecuta o con que argumentos debe entrar en
  `operationScope()`. El hash de la propuesta es local y reescribible; solo el hash del grant esta
  autenticado. Validar el campo en ejecucion no sustituye a ligarlo en el alcance firmado.
- Registrar decisiones transversales en un ADR.

## Cierre

- Ejecutar verificaciones proporcionales al riesgo.
- Una corrección L5 pertenece a developer; `security-adversary` sólo descubre, demuestra de forma segura
  y reintenta la misma prueba después de la certificación del auditor.
- Mantener separados los cambios de producto y los upgrades del harness, con units responsables distintas.
- Registrar comandos y resultados reales; una prueba no ejecutada no es PASS.
- La ausencia de un runner de red verificable no bloquea un proceso externo ya aprobado. El recibo debe
  declarar `network_enforced=false` y `UNVERIFIED`; nunca se describe esa ejecución como aislada.
- Actualizar documentación y `.harness/docs/STATUS.md`.
- Conservar rollback para cambios operativos o de datos.
- Confirmar relaciones bidireccionales de seguimiento y rechazar deuda sin unit responsable.
