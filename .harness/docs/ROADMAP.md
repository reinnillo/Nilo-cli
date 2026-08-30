# Project Harness — roadmap

```text
DOC-ID: DOC-ROADMAP
STATUS: DRAFT
OWNER: TODO
LAST-VERIFIED: 2026-08-30
UPDATE-TRIGGERS: cambia el contrato, la evidencia, el responsable o una dependencia relacionada
```

## Navegacion

- [Indice documental](README.md)
- [PROJECT.md](PROJECT.md)
- [STATUS.md](STATUS.md)
- [PLAN_MASTER.md](PLAN_MASTER.md)

## Busqueda rapida

```powershell
rg -n "DOC-ID|STATUS:|OWNER:|LAST-VERIFIED" .harness/docs
rg -n "TODO|DECISION-REQUIRED|BLOCKED|DEPRECATED" .harness/docs
rg -n "DOC-ROADMAP|ROADMAP" .harness/docs
```


## Principios

- Priorizar resultados verificables sobre listas de funcionalidades.
- Declarar dependencias y gates humanos.
- Dividir trabajo en unidades reversibles.
- No mezclar deuda preexistente con regresiones nuevas.
- Toda deuda relacionada debe tener una unit responsable y relación bidireccional con la unit fuente.
- `UNRELATED-EVIDENCE` conserva evidencia, pero no entra al roadmap ni crea deuda abierta.
- Todo hallazgo de `security-adversary` debe enlazar una unit L5 responsable; upgrades del harness y fixes
  de producto usan units separadas.

## Now

TODO: resultado actual, criterio de aceptación y responsable.

## Next

TODO: siguientes resultados ordenados por dependencia.

## Later

TODO: opciones no comprometidas y condición que justificaría activarlas.

## Seguimientos relacionados

TODO: listar únicamente units destino creadas o enlazadas por `RELATED-FOLLOW-UP`, con causalidad,
rutas, evidencia y enlace de retorno a la unit fuente.
