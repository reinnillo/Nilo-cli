# Project Harness — despliegue

```text
DOC-ID: DOC-DEPLOYMENT
STATUS: ACTIVE
OWNER: harness-maintainer
LAST-VERIFIED: 2026-08-30
UPDATE-TRIGGERS: cambia el contrato, la evidencia, el responsable o una dependencia relacionada
```

## Navegacion

- [Indice documental](README.md)
- [ENVIRONMENTS.md](ENVIRONMENTS.md)
- [RELEASES.md](RELEASES.md)
- [OPERATIONS.md](OPERATIONS.md)

## Busqueda rapida

```powershell
rg -n "DOC-ID|STATUS:|OWNER:|LAST-VERIFIED" .harness/docs
rg -n "TODO|DECISION-REQUIRED|BLOCKED|DEPRECATED" .harness/docs
rg -n "DOC-DEPLOYMENT|DEPLOYMENT" .harness/docs
```


## Artefactos

- Tags inmutables por versión; `v2.0.0` permanece intacto y el candidato usa un nuevo `v2.0.1`.
- Tarball producido por `npm pack`, adjunto al GitHub Release.
- Archivo `.sha256` adjunto para verificar el tarball antes de instalar.
- El registro npm es un canal adicional; sólo se considera disponible tras confirmarlo con `npm view`.

## Pipeline

1. Árbol limpio y sincronizado con `origin/main`.
2. `npm test`, `npm pack --dry-run`, `git diff --check`, pruebas del upgrade y validadores Harness.
3. Commit y push autorizados.
4. Commit documental de release, tag anotado y GitHub Release con tarball/checksum.
5. Publicación npm sólo con autenticación del propietario y comprobación posterior.

## Rollout

- `standalone`: preview, revisión, `upgrade --apply`, validación y segundo apply idempotente.
- `ecosystem`: actualizar primero la autoridad de governance, validar pertenencia y después cada proyecto.
- No actualizar todos los consumidores simultáneamente: comenzar con un canary no crítico.
- Nunca copiar `.harness` desde otra instalación; ejecutar la CLI publicada sobre cada autoridad.

## Rollback

Conservar la ruta de backup mostrada por `upgrade --apply`, ejecutar `upgrade:verify --backup ABSOLUTE`,
previsualizar `upgrade:rollback --backup ABSOLUTE` y usar `--apply` sólo tras revisar el plan. El rollback
restaura archivos migrados; no sustituye el rollback del paquete instalado.
El manifest 2.0.1 debe pertenecer al proyecto invocante y toda ruta debe permanecer bajo el proyecto o la
autoridad ecosystem descubierta; manifests rehasheados con traversal se rechazan antes del preview.

## Verificación posterior

Ejecutar `validate`, `doctor`, `roles:doctor`, `execution:doctor`, `connectors:doctor`, `storage:doctor` y
`knowledge:doctor`. Confirmar que una segunda migración sea `noop` y que ninguna sesión degrade una matriz
de roles incompleta mediante fallback.
