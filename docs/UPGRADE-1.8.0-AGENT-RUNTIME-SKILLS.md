# Upgrade 1.8.0 — Agent Runtime & Skills Governance

## Decisión

- Todo chat inicia automáticamente como `orchestrator`.
- El propietario expresa el resultado; no tiene que suministrar un prompt de arranque ni asignar el rol.
- Las mutaciones se delegan a agentes reales y dejan receipts. Si no hay subagentes se informa
  `DELEGATION-BLOCKED`; nunca se simula independencia.
- `product-designer` gobierna UX/UI, estados, responsive y accesibilidad; `frontend-developer` implementa
  un contrato de diseño aprobado. Auditor certifica y orchestrator cierra.
- `skill-curator` inventaría primero, descubre sólo cuando falta una capacidad, revisa toda fuente,
  registra permisos/hash/riesgos, pide aprobación, instala sin overwrite y verifica drift.
- `.harness` conserva la autoridad. Los directorios de skills del proveedor son mirrors generados.

## Nuevos comandos

```text
session:start, session:list
delegation:add, delegation:complete, delegation:list, agents:doctor
skills:request, skills:register, skills:approve, skills:install, skills:list, skills:doctor
```

## Verificación

```bash
npm test
npm run check
git diff --check
```
