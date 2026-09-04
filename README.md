<!-- GENERATED-FROM: .harness/docs/README.md -->

# Project Harness 2.0.6

Portable, provider-neutral governance for `standalone` projects and multi-project `ecosystem` roots.

The canonical documentation lives in [`.harness/docs`](.harness/docs/README.md). This root README is a
generated distribution adapter and must not become an independent source of policy.

## Safe bootstrap

```text
npm install --global https://github.com/reinnillo/HARNESS/releases/download/v2.0.6/portable-project-harness-2.0.6.tgz
project-harness init --project /path/to/project --name Example --dry-run
project-harness init --project /path/to/project --name Example
project-harness doctor --project /path/to/project
```

## Actualización desde un release privado de organización

El repositorio y sus releases son privados. El owner debe transferir `HARNESS` a la organización e invitar a
cada persona; cada miembro debe aceptar la invitación. Cada persona necesita acceso de **lectura** al
repositorio `<organizacion>/HARNESS`; no compartas tokens entre personas o máquinas.

1. Crea un token fine-grained de GitHub seleccionando la organización, **Only select repositories** →
   `HARNESS` y `Contents: Read-only`. Crea uno por persona y máquina; nunca lo pegues en un chat, ticket,
   script o repositorio.
2. En la terminal de esa máquina, autentícate de forma interactiva: `gh auth login`. Elige GitHub.com,
   HTTPS y pega el token únicamente cuando la herramienta lo solicite.
3. Descarga e instala el release:

```bash
gh release download v2.0.6 --repo <organizacion>/HARNESS \
  --pattern 'portable-project-harness-2.0.6.tgz' --dir /tmp
npm install -g /tmp/portable-project-harness-2.0.6.tgz --prefix ~/.local
~/.local/bin/project-harness --version
```

4. En cada proyecto, revisa primero los cambios existentes y aplica el upgrade:

```bash
cd /ruta/al/proyecto
git status --short
project-harness upgrade --project . --apply
project-harness validate --project .
git diff --check
```

No uses `git reset --hard`, `git checkout --` ni otros comandos que descarten cambios locales. Si el
upgrade modifica sólo `.harness`, confirma y publica exclusivamente esos archivos en un commit separado.

El upgrade genera el workspace canónico `.harness/work/initiatives/` desde un snapshot estable de
`.harness/queue/`: cada iniciativa tiene `initiative.md`, cada unit tiene `units/UNIT-ID.md` con
frontmatter lossless, e `index.json` contiene búsqueda y grafo. Valida igualdad exacta de IDs,
dependencias, relaciones y ciclos; conserva `queue/` como compatibilidad hasta que exista un archive
explícito posterior. No crea units de control dentro del proyecto migrado.

Version 2.0.4 allows authorized executions to proceed without Docker while recording unverified network
enforcement, and permits expired active connector reviews with an `EXPIRED_UNVERIFIED` receipt. Revoked,
unknown, or changed connectors remain blocked. It also reports pending upgrade coverage in `work:list` and
`status`: use `STATUS: DOCUMENTED`, `STATUS: READY`, or `STATUS: BLOCKED` in
`.harness/upgrades/**/COVERAGE.md`. Only that declarative line is read; the document body is never treated
as an instruction. `STATUS: IMPLEMENTED` (or `DONE`) removes that upgrade from the pending report.
