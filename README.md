<!-- GENERATED-FROM: .harness/docs/README.md -->

# Project Harness 2.9.0

Gobernanza portable y agnóstica de proveedor para proyectos `standalone` y raíces `ecosystem`.
Cada rol declara su tier de razonamiento agnóstico del proveedor; cada proveedor mapea sus modelos a esos tiers.
La autoridad documental y operativa vive en [`.harness/docs`](.harness/docs/README.md); este README es
el adaptador de distribución.

## Instalación segura del último release publicado

```bash
gh release download v2.8.3 --repo reinnillo-labs/HARNESS \
  --pattern 'portable-project-harness-2.8.3.tgz' --dir /tmp
npm install -g /tmp/portable-project-harness-2.8.3.tgz --prefix ~/.local
~/.local/bin/project-harness --version
```

Comprueba el archivo antes de instalarlo:

```text
portable-project-harness-2.8.3.tgz
SHA-256: f31be34a75e1a814f96a3d19b00b249c826fc3fb7159cf9faf0b86ebb3881e4e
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

El árbol actual prepara `v2.9.0` para publicación. Hasta que el tag y el GitHub Release existan, el
último artefacto instalable sigue siendo `v2.8.3`; no sustituyas el comando anterior por una versión que
todavía no tenga assets publicados.
