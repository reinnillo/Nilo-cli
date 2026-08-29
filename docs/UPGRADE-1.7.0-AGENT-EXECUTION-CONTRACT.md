# Upgrade 1.7.0 — contrato de ejecución de agentes

## Problema observado

Un agente podía leer `CLAUDE.md` tarde, trabajar fuera del flujo del Harness y ejecutar los comandos de
documentación únicamente al terminar. La prohibición de memorias externas funcionaba, pero el protocolo
de trabajo era demasiado fácil de tratar como recomendación.

## Cambio

- `CLAUDE.md` y `AGENTS.md` pasan a ser contratos operativos obligatorios y equivalentes.
- El preflight ocurre antes de investigar, diseñar o editar.
- La línea visible `HARNESS-READY` permite al propietario verificar que el contexto fue cargado.
- Toda mutación exige unit, alcance, aceptación, pruebas, gates y claim cuando corresponda.
- El cierre exige evidencia real y regeneración/validación documental.
- La documentación se enruta explícitamente entre estado local, `PROJECT`, `ECOSYSTEM` y `REFERENCE`.
- Un agente nunca eleva conocimiento a `ECOSYSTEM` sin una propuesta y aprobación explícita.
- Commit, push, deploy, migraciones y pruebas activas L5 siguen requiriendo autoridad expresa.

## Alcance de la garantía

Un prompt no puede garantizar por sí solo el comportamiento de todos los modelos. La garantía operativa
se obtiene haciendo la omisión visible antes de la primera edición y verificable por el Harness. Si no
aparece `HARNESS-READY`, el propietario debe detener la ejecución y ordenar la carga del contexto.

## Verificación

```bash
npm test
npm run check
git diff --check
```
