# Project Harness — entornos

```text
DOC-ID: DOC-ENVIRONMENTS
STATUS: DRAFT
OWNER: TODO
LAST-VERIFIED: 2026-08-30
UPDATE-TRIGGERS: cambia el contrato, la evidencia, el responsable o una dependencia relacionada
```

## Navegacion

- [Indice documental](README.md)
- [DEPLOYMENT.md](DEPLOYMENT.md)
- [OPERATIONS.md](OPERATIONS.md)
- [SECURITY.md](SECURITY.md)

## Busqueda rapida

```powershell
rg -n "DOC-ID|STATUS:|OWNER:|LAST-VERIFIED" .harness/docs
rg -n "TODO|DECISION-REQUIRED|BLOCKED|DEPRECATED" .harness/docs
rg -n "DOC-ENVIRONMENTS|ENVIRONMENTS" .harness/docs
```


| Entorno | Propósito | Datos permitidos | Despliegue | Propietario |
|---|---|---|---|---|
| local | desarrollo | sintéticos | manual | TODO |
| test | verificación | sintéticos | automatizado | TODO |
| production | servicio real | según política | controlado | TODO |

## Configuración

TODO: nombres de variables y su propósito. No incluir secretos reales.

## Dependencias

TODO: bases, colas, almacenamiento, identidad y servicios externos por entorno.
