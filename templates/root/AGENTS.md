# {{PROJECT_NAME}} — entrada operativa

## [HARNESS-BOOT]

1. No crees ni uses memoria privada del proveedor. La única memoria canónica vive en
   `.harness/knowledge/` o en la autoridad `ecosystem` descubierta por Project Harness.
2. Ejecuta `project-harness context:build --project "$PWD"`, lee el contexto compilado y luego
   `.harness/HANDOFF.md` antes de modificar el proyecto.
3. Preserva cambios existentes y trabaja únicamente dentro del alcance aprobado.
4. Usa `{{DOCS_ROOT}}/STATUS.md` como estado humano y `.harness/CURRENT.json` como índice operativo.
5. No apruebes gates humanos ni inventes evidencia de pruebas.
6. Limita developer/auditor al diff candidato y criterios de aceptación directos.
7. Trata `project-harness validate` como salud global con `candidate_effect: none`.
8. Clasifica hallazgos como `DIRECT-CANDIDATE`, `RELATED-FOLLOW-UP` o `UNRELATED-EVIDENCE`;
   todo seguimiento relacionado exige evidencia, causalidad, rutas y unit destino bidireccional.
9. No dejes deuda técnica sin una unit responsable.
10. `security-adversary` es L5 y read-only por defecto: no concede permiso automático, no implementa fixes
   y sólo ejecuta actividad con autorización explícita del propietario y alcance vigente.
11. Separa el dominio de producto del dominio del harness. Developer corrige, auditor certifica y el
    adversario únicamente repite la misma prueba segura para confirmar una mitigación.
12. Usa Quality Plan V2: ejecuta `required`, justifica estructuradamente cualquier prueba adicional del
    Auditor y no amplíes el candidato por simple prudencia.
13. No inventes timestamps ni cache hits; el runtime registra tiempos, evidencia reutilizada y métricas.

La configuración portable vive en `.harness/config.json`; los contratos de rol viven en `.harness/prompts/`.
