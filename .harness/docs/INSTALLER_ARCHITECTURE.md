# Arquitectura del instalador guiado

```text
DOC-ID: DOC-INSTALLER-ARCHITECTURE
STATUS: APPROVED-FOR-HANDOFF
OWNER: architect
LAST-VERIFIED: 2026-09-14
SOURCE-UNIT: HUPGRADE-INSTALLER-ARCHITECTURE
```

## Decisión

El instalador guiado es un planificador local con consentimiento por acción. No es un instalador de sistema ni un asistente de autenticación. Primero observa; después propone; sólo al final ejecuta una acción concreta confirmada por la persona. Detectar nunca escribe, instala, abre navegador, inicia sesión, hace red ni eleva privilegios.

Se añade una ruta explícita sin retirar `init`:

```text
project-harness setup [--project PATH] [--scope local|global] [--non-interactive] [--json]
project-harness setup:plan [--project PATH] [--scope local|global] [--json]
project-harness setup:apply --plan FILE --action ACTION_ID --apply
```

`setup` interactivo compone las tres fases, pero conserva sus fronteras: una respuesta sólo autoriza el `ACTION_ID` mostrado, no las siguientes acciones. `setup:plan` es de lectura. `setup:apply` rechaza planes alterados, vencidos, de otra raíz o sin `--apply`. No habrá modo silencioso que convierta propuestas en cambios.

En modo no interactivo no pregunta ni instala: emite el plan y termina con `SETUP_INTERACTION_REQUIRED` si queda una decisión. Scripts podrán usar `setup:apply` una vez por acción aprobada explícitamente por su operador.

## Alcance

| Alcance | Qué configura | Regla |
| --- | --- | --- |
| `local` | Sólo `.harness` dentro de `--project`. | Valor por defecto con proyecto destino. No toca directorios de usuario ni instala paquetes globales. |
| `global` | Launcher del artefacto en un prefijo elegido. | No inicializa proyectos. Exige prefijo escribible y nunca infiere elevación. |

`setup` pide alcance antes de proponer cambios. Un destino local inexistente falla `PROJECT_PATH_NOT_FOUND`; no crea árboles arbitrarios. Si existe `.harness/config.json`, ofrece adopción/upgrade preservador: crea sólo archivos gestionados ausentes y declara colisiones, nunca sobrescribe. `global` no acepta `--project` como destino de escritura.

El instalador no modifica el repositorio original del producto, remotos, ramas, credenciales, CI, commits, push ni releases. Consumir el artefacto no concede capacidad para alterar el producto original.

## Fases y contratos

### 1. Detección: sólo lectura

`inspectSetupEnvironment({ project, requestedScope, platform })` devuelve `SetupAssessment`, sin paths de secretos ni contenido de archivos:

```json
{
  "schema_version": "1.0.0",
  "kind": "setup-assessment",
  "project": { "exists": true, "harness": "absent|present|invalid" },
  "platform": "win32|darwin|linux|other",
  "requested_scope": "local|global|null",
  "tools": {
    "node": { "state": "available|missing|unsupported", "version": "vX" },
    "docker": { "state": "available|missing|unavailable", "version": "..." },
    "gh": { "state": "available|missing|unavailable", "authenticated": "yes|no|unknown" }
  },
  "installers": [{ "id": "winget", "state": "available|missing|unsupported" }],
  "warnings": ["PUBLIC_CODE"]
}
```

La comprobación de `gh auth status` es opcional, no imprime usuario, host, token, scopes ni stderr, y ante error devuelve `unknown`. Docker es opcional y su ausencia no bloquea la adopción. Node incompatible se informa como bloqueo; el proceso actual nunca intenta reemplazar su propio runtime.

La detección invoca ejecutables con argv fijo, sin shell, redirección, interpolación ni herencia total del entorno. Todo login o consulta que active red queda fuera de esta fase.

### 2. Propuesta: sólo lectura

`buildSetupPlan(assessment, answers)` valida el alcance y devuelve acciones independientes:

```json
{
  "schema_version": "1.0.0",
  "kind": "setup-plan",
  "plan_id": "uuid",
  "created_at": "ISO-8601",
  "expires_at": "ISO-8601",
  "root_fingerprint": "sha256",
  "scope": "local|global",
  "actions": [{
    "id": "adopt-local-harness",
    "category": "project-write|tool-install|github-auth",
    "required": true,
    "default": "skip",
    "summary": "texto sin secretos",
    "preconditions": ["PUBLIC_CODE"],
    "rollback": "none|manifested-files-only|tool-managed"
  }],
  "next_step": "explicit-confirmation-required"
}
```

Categorías permitidas:

- `adopt-local-harness`: aplica el plan actual de `init`; crea sólo archivos ausentes y muestra preservaciones/colisiones.
- `install-global-launcher`: instala el artefacto recibido en prefijo explícito; no descarga versiones ni ejecuta URLs.
- `tool-install`: una acción por herramienta faltante (`node`, `docker`, `gh`) y gestor compatible; no se propone sin gestor conocido disponible.
- `github-auth`: aparece sólo después de detectar `gh` y de que la persona elija configurarlo; es opcional y nunca pide/almacena token.

Aceptar Docker no acepta Node, GitHub ni escritura local. Herramienta disponible no se reinstala. `gh` ausente/no autenticado siempre es saltable y permite continuar.

### 3. Consentimiento y ejecución

El prompt presenta efecto, comando/API concreta, alcance, privilegios, cancelación y rollback de cada acción. Respuestas válidas: `instalar/aplicar`, `saltar`, `salir`; el default es `saltar`. Cancelar detiene lo restante y entrega resumen.

`tool-install` y `github-auth` pasan por `execution:plan → execution:approve --apply → execution:run --apply`. El instalador prepara propuesta, no sustituye esa aprobación exacta, no usa shell y no hereda entorno completo. Sin carril gobernado apto devuelve `EXTERNAL_EXECUTION_UNAVAILABLE` y permite saltar. `adopt-local-harness` usa `applyInstallPlan` sólo tras confirmar su acción.

GitHub sólo inicia el flujo oficial del CLI ya instalado, con consentimiento. No lee ni registra credenciales; no ejecuta `git config`; no crea tokens, remotos, issues, commits, pushes ni releases. Cancelar/fallar auth deja `github: skipped|not_authenticated` y no afecta la adopción.

## Plataformas

Windows, macOS y Linux se soportan únicamente mediante detectores explícitos. En Windows se prueba `winget`, y después `choco` sólo si ya existe. Prohibido `PowerShell -ExecutionPolicy Bypass`, `cmd /c`, descargas de scripts y elevación inferida. En macOS/Linux un gestor se propone sólo si ya está presente y reconocido; prohibido `curl | sh`, `sudo` y modificar PATH/perfiles. Gestor ausente equivale a propuesta no disponible, no error fatal local.

Docker puede requerir pasos visuales, reinicio o licencia: se advierte, se redetecta y nunca bloquea si se salta. Node sólo se propone para instalación global futura o recuperación; no autoactualiza proceso activo. GitHub siempre es opcional.

## Resultados, errores y privacidad

`SetupResult` publica `completed`, `skipped`, `cancelled`, `failed` y `next_steps`, sin secretos ni stderr crudo. Códigos públicos:

| Código | Efecto |
| --- | --- |
| `PROJECT_PATH_NOT_FOUND`, `SCOPE_INVALID`, `SETUP_INTERACTION_REQUIRED`, `HARNESS_CONFIG_INVALID` | No muta. |
| `ACTION_NOT_FOUND`, `PLAN_INVALID`, `PLAN_EXPIRED`, `CONSENT_REQUIRED` | No muta. |
| `INSTALLER_UNAVAILABLE`, `EXTERNAL_EXECUTION_UNAVAILABLE` | Se puede saltar. |
| `TOOL_INSTALL_FAILED` | Detiene sólo esa herramienta. |
| `GITHUB_AUTH_CANCELLED`, `GITHUB_AUTH_FAILED` | No bloquea adopción. |
| `GLOBAL_PREFIX_NOT_WRITABLE` | No muta. |

Logs sólo contienen código, versión detectada, plataforma, `plan_id`, `action_id` y resultado. Prohibidos tokens, variables de entorno, cuenta GitHub, URLs privadas, stdout/stderr crudo y argumentos sensibles. Cualquier error interno se mapea a código público.

## Atomicidad y rollback

La adopción local crea sólo archivos ausentes. Antes de escribir produce manifiesto; si falla, borra exclusivamente archivos nuevos creados por esa acción en orden inverso, preservando los existentes. El recibo enumera archivos creados y no revertidos. Nunca restaura sobrescribiendo configuración existente.

Instalación global/herramientas pertenece al gestor externo: Harness no desinstala automáticamente Node, Docker, `gh` ni paquetes no atribuibles. Tras fallo, marca la acción `failed` y ofrece diagnóstico; GitHub auth no se revierte ni manipula.

## Pruebas requeridas

- `setup:plan` no crea/modifica archivos aunque falten Node/Docker/gh.
- Local/global inválidos no mutan fuera de alcance; cada dependencia requiere consentimiento separado.
- `saltar`, `salir` y `--non-interactive` no invocan ejecutables; el último devuelve `SETUP_INTERACTION_REQUIRED`.
- No hay shell ni argv interpolado; adaptadores usan allowlist de entorno.
- GitHub ausente/no autenticado/cancelado permite continuar y no filtra identidad/secretos.
- Windows con gestor ausente no eleva, descarga ni usa `cmd /c`.
- Falla de escritura revierte sólo archivos nuevos de esa acción; colisiones se preservan.
- Plan vencido, alterado o de otra raíz no aplica.
- Pasan `node --test test/install.test.mjs`, tests nuevos de setup y `git diff --check`.

## Handoff

Developer: implementar sólo en `HUPGRADE-INSTALLER-IMPLEMENTATION`, mantener `init`, separar detectores/prompts/plan/ejecución en adaptadores testeables y no introducir gestores, permisos o updater de producto fuera de este contrato.

Product-designer: alcance primero; cada propuesta explica efecto y alternativa de salto; autenticación GitHub opcional; nunca se pide secreto; cancelar visible; resumen separa aplicado, saltado, cancelado y fallido. El launcher del dashboard es posterior y sólo puede mostrar URL cuando el loopback esté listo; esta arquitectura no abre navegador por defecto.

## Fuera de alcance

Descargas automáticas, privilegios elevados, instalaciones silenciosas, tokens, Git/push/commit/release, despliegue, configuración Docker, telemetría y administración remota. Requieren units, contratos y aprobación humana independientes.
