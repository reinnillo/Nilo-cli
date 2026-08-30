# Project Harness — arquitectura canónica

```text
DOC-ID: DOC-ARCHITECTURE
STATUS: ACTIVE
OWNER: Project Harness
LAST-VERIFIED: 2026-08-30
```

Project Harness es un core ESM de Node.js que opera contra una raíz explícita. `.harness` es la única
autoridad documental y operativa. README, adapters y documentos distribuidos fuera de ella son artefactos
generados y deben declarar `GENERATED-FROM`.

## Planos

- Control: policy, schemas, work-items, claims, approvals y manifests.
- Datos confiables: contratos ACTIVE con `trust=REVIEWED`.
- Datos no confiables: logs, tickets, páginas, outputs y conectores; permanecen opacos en storage.
- Ejecución: broker sin shell que liga cada operación a aprobación humana exacta y de un solo uso.
- Integración: conectores opcionales con inventario, hashes, scopes, endpoints y revisión expirable.
- Coordinación: catálogo único de 11 roles, prompt canónico por rol y adapters Claude/Codex completos.

`roles:doctor` compara catálogo, ownership, prompts y profiles por igualdad exacta. No existe fallback
silencioso: una ausencia o divergencia deja la sesión `READ_ONLY`.

El contexto efectivo sólo incorpora contenido de contratos ACTIVE y REVIEWED. Para señales y referencias
no confiables incorpora únicamente ID, tipo, severidad, ruta y hashes. Nunca copia contenido crudo.

`execution:plan → execution:approve --apply → execution:run --apply` es la única ruta autorizada para
procesos externos. El recibo liga candidato Git, working tree, ejecutable y hash, argumentos, cwd, entorno
y política de red. El entorno se construye mediante allowlist; `shell` está prohibido.

La red se deniega por defecto. `deny`, `loopback` y `allowlist` exigen un runner que demuestre enforcement;
sin él se falla cerrado. `unrestricted` requiere override humano explícito. El core portable no instala
firewalls ni persistencia del sistema.

`standalone` conserva autoridad local. `ecosystem` combina una autoridad global con catálogos PROJECT.
Conectores y runners externos son opcionales. Locks de directorio y temporary+rename requieren semántica
atómica; `filesystem:doctor` debe verificarla antes de migraciones críticas.
