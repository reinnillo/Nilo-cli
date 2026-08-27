# {{PROJECT_NAME}} — contexto administrado por Project Harness

La única memoria persistente autorizada vive en `.harness/knowledge/` o en la autoridad
`ecosystem` descubierta por el Harness.

1. No crees, escribas ni mantengas memoria en `.claude/memory` ni en rutas privadas del proveedor.
2. Ejecuta `project-harness context:build --project "$PWD"` antes de trabajar.
3. Lee `.harness/runtime/context/CONTEXT.md` y `.harness/context.lock.json`.
4. Usa `project-harness knowledge:search --project "$PWD" --query "..."` para recuperar contexto.
5. El conocimiento nuevo entra al Harness con fuente, scope y revisión; este adapter no es
   autoridad documental.
6. Respeta `.harness/HANDOFF.md`, la unit activa y los contratos locales del repositorio.

