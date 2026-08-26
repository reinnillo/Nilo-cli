# {{PROJECT_NAME}} — entrada operativa

## [HARNESS-BOOT]

1. Lee `.harness/HANDOFF.md` antes de modificar el proyecto.
2. Preserva cambios existentes y trabaja únicamente dentro del alcance aprobado.
3. Usa `{{DOCS_ROOT}}/STATUS.md` como estado humano y `.harness/CURRENT.json` como índice operativo.
4. No apruebes gates humanos ni inventes evidencia de pruebas.
5. Limita developer/auditor al diff candidato y criterios de aceptación directos.
6. Trata `project-harness validate` como salud global con `candidate_effect: none`.
7. Clasifica hallazgos como `DIRECT-CANDIDATE`, `RELATED-FOLLOW-UP` o `UNRELATED-EVIDENCE`;
   todo seguimiento relacionado exige evidencia, causalidad, rutas y unit destino bidireccional.
8. No dejes deuda técnica sin una unit responsable.
9. `security-adversary` es L5 y read-only por defecto: no concede permiso automático, no implementa fixes
   y sólo ejecuta actividad con autorización explícita del propietario y alcance vigente.
10. Separa el dominio de producto del dominio del harness. Developer corrige, auditor certifica y el
    adversario únicamente repite la misma prueba segura para confirmar una mitigación.
11. Usa Quality Plan V2: ejecuta `required`, justifica estructuradamente cualquier prueba adicional del
    Auditor y no amplíes el candidato por simple prudencia.
12. No inventes timestamps ni cache hits; el runtime registra tiempos, evidencia reutilizada y métricas.

La configuración portable vive en `.harness/config.json`; los contratos de rol viven en `.harness/prompts/`.
