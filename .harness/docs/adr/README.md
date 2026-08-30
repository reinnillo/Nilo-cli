# Registro de decisiones de arquitectura

```text
DOC-ID: DOC-ADR-INDEX
STATUS: DRAFT
OWNER: TODO
LAST-VERIFIED: 2026-08-30
UPDATE-TRIGGERS: cambia el contrato, la evidencia, el responsable o una dependencia relacionada
```

## Navegacion

- [Indice documental](../README.md)
- [ARCHITECTURE.md](../ARCHITECTURE.md)
- [DEVELOPMENT_RULES.md](../DEVELOPMENT_RULES.md)

## Busqueda rapida

```powershell
rg -n "DOC-ID|STATUS:|OWNER:|LAST-VERIFIED" .harness/docs
rg -n "TODO|DECISION-REQUIRED|BLOCKED|DEPRECATED" .harness/docs
rg -n "DOC-ADR-INDEX|adr/README" .harness/docs
```


Usa un archivo por decisión transversal: `NNNN-titulo-corto.md`.

## Plantilla

```markdown
# ADR NNNN — Título

Status: PROPOSED | ACCEPTED | SUPERSEDED | REJECTED
Date: YYYY-MM-DD
Deciders: nombres o roles

## Contexto
¿Qué hecho o restricción exige una decisión?

## Decisión
¿Qué se decide exactamente?

## Alternativas
¿Qué se consideró y por qué se rechazó?

## Consecuencias
Beneficios, costes, riesgos, migración y rollback.
```

No reescribas una decisión aceptada para ocultar su historia; crea otra que la sustituya.
