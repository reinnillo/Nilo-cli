<!-- GENERATED-FROM: .harness/docs/README.md -->

# Project Harness 2.10.2

Gobernanza portable y agnóstica de proveedor para proyectos `standalone` y raíces `ecosystem`.
Migra el `schema_version` de las units abiertas en `upgrade`, expone `work:definition-report` para clasificar
conformidad, y añade señales de sobredimensión en `work:add`.
Corrige la deduplicación de operaciones idénticas dentro de una corrida de `quality:run` y exige que el
flujo de código arranque desde una unit persistida, con rondas vinculadas a claims y delegaciones activas.
Cada rol declara su tier de razonamiento agnóstico del proveedor; cada proveedor mapea sus modelos a esos tiers.
La autoridad documental y operativa vive en [`.harness/docs`](.harness/docs/README.md); este README es
el adaptador de distribución.

## Instalación segura del último release publicado

```bash
gh release download v2.10.1 --repo reinnillo-labs/HARNESS \
  --pattern 'portable-project-harness-2.10.1.tgz' --dir /tmp
npm install -g /tmp/portable-project-harness-2.10.1.tgz --prefix ~/.local
~/.local/bin/project-harness --version
```

Comprueba el archivo antes de instalarlo:

```text
portable-project-harness-2.10.1.tgz
SHA-256: ac0b914ccff28ec9cb95b3be91131a3060543100c58abebe8f7981ebac4ee3ba
```

Para crear o actualizar un proyecto, revisa primero su árbol de trabajo y no descartes cambios locales:

```text
project-harness init --project /path/to/project --name Example --dry-run
project-harness init --project /path/to/project --name Example
project-harness validate --project /path/to/project --scope integrity
git diff --check
```

El release de GitHub es privado: autentícate interactivamente con `gh auth login` y usa credenciales
individuales con acceso de lectura al repositorio. No compartas tokens ni los guardes en código.

## Capacidades actuales

- `validate --scope integrity` verifica el candidato atribuible; `--scope global-health` es diagnóstico
  global y no sustituye esa evidencia.
- Quality Plans y recibos ligan validaciones, candidato y auditoría al commit exacto.
- Sin runner verificable, el carril local sólo existe con aprobación explícita
  `--allow-unisolated-local`; el recibo declara `network_enforced: false` y `UNVERIFIED`. No promete
  aislamiento, ni habilita operaciones sensibles o releases.
- `code:*` valida units de código y registra el flujo developer → auditor → debugger con alcance y rondas
  persistidas.

Consulta [la documentación canónica](.harness/docs/README.md), el [estado actual](.harness/docs/STATUS.md)
y el [registro de releases](.harness/docs/RELEASES.md) antes de operar o publicar.

`v2.10.2` es un candidato local de release: no tiene tag ni GitHub Release todavía. `v2.10.1` sigue siendo
el último release publicado y verificado; descárgalo con el comando anterior hasta que se publique el patch.
Anterior: `v2.10.0` queda como histórico inmutable.
