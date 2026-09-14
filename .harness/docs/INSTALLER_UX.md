# Instalador guiado — especificación UX

```text
DOC-ID: DOC-INSTALLER-UX
STATUS: APPROVED-FOR-HANDOFF
OWNER: product-designer
LAST-VERIFIED: 2026-09-14
SOURCE-UNIT: HUPGRADE-INSTALLER-UX
```

## Propósito y límite

`project-harness setup` guía la adopción sin convertir una instalación en permiso sobre el producto
original. La persona puede instalar y operar Harness en su propio proyecto, pero este flujo nunca
ofrece remotos, credenciales, commits, push, releases, cambios al repositorio original ni un navegador
abierto por sorpresa.

La conversación separa tres momentos: observar, proponer y aplicar una acción confirmada. Una respuesta
no autoriza ninguna pantalla posterior. El valor por defecto ante toda acción que cambia algo es
`Saltar`.

## Entrada y selección de alcance

El comando es `project-harness setup [--project PATH] [--scope local|global]`. Si el alcance no viene
fijado, la primera pantalla muestra únicamente:

| Opción | Texto visible | Resultado si se elige |
| --- | --- | --- |
| `local` | `Instalar Harness en este proyecto` | Prepara sólo `.harness` dentro del proyecto indicado. |
| `global` | `Instalar el launcher para usar Harness globalmente` | Pide un prefijo explícito y no crea ni inicializa proyectos. |
| `salir` | `Salir sin instalar` | Termina sin escribir ni ejecutar nada. |

Con `--project`, `local` es el valor predeterminado. El flujo muestra la ruta normalizada del proyecto
antes de construir un plan. Si no existe, responde `PROJECT_PATH_NOT_FOUND` con “El proyecto indicado no
existe; no se creó ninguna carpeta”. Si `global` llega junto con `--project` como destino de escritura,
se detiene con `SCOPE_INVALID`: no interpreta la ruta como un lugar alterno donde instalar globalmente.

Cuando ya existe `.harness/config.json`, la opción local se denomina `Adoptar/actualizar la instalación
existente`. Explica que preservará archivos existentes y enumerará colisiones; no presenta una opción de
sobrescritura. Si la configuración no es válida, muestra `HARNESS_CONFIG_INVALID`, no intenta repararla y
ofrece sólo `salir` o volver a la terminal para diagnosticar.

## Diagnóstico antes de proponer

Tras elegir alcance, el instalador comunica “Revisando requisitos; todavía no se instaló ni configuró
nada”. Muestra una tabla de diagnóstico público:

| Elemento | Posibles textos | Decisión UX |
| --- | --- | --- |
| Node.js | Disponible, Falta o No compatible | Falta/no compatible se trata de forma explícita; no se actualiza el proceso que ejecuta Harness. |
| Docker | Disponible, Falta o No disponible | Es opcional; su ausencia no impide adoptar Harness. |
| GitHub CLI | Disponible, Falta, No autenticado o Estado desconocido | Es opcional. Nunca se muestra usuario, host, scopes, token ni salida cruda. |
| Gestor de instalación | Disponible o No disponible | Sólo permite proponer instalaciones compatibles; no ofrece descargas manuales automáticas. |

El diagnóstico no pregunta por contraseñas, tokens ni claves. Si `gh auth status` no puede verificarse,
la interfaz usa “Estado de GitHub no disponible” y continúa sin atribuir la falla a una cuenta.

## Propuestas y confirmación granular

Cada propuesta ocupa una pantalla o bloque de confirmación propio. Siempre presenta: efecto, alcance,
comando o API concreta, si puede requerir privilegios, alternativa de salto y rollback conocido. Las
únicas respuestas son `Aplicar/instalar`, `Saltar` y `Salir`; el foco inicial queda en `Saltar`.

### Adopción local

Mensaje base: “Crear archivos de Harness que aún no existan en `PATH`. Los archivos existentes no se
sobrescriben.” La confirmación aplica sólo `adopt-local-harness`. Al terminar, el resumen dice cuáles
archivos fueron creados y cuáles fueron preservados; no revela contenido de archivos ni rutas ajenas al
proyecto.

Si falla una escritura, se presenta `La adopción no pudo completarse; los archivos nuevos de esta acción
fueron revertidos cuando fue posible.` El siguiente paso es reintentar tras resolver el acceso o salir.
No se promete revertir archivos previos ni se ofrecen acciones de borrado amplio.

### Launcher global

Antes de ofrecerlo, muestra el prefijo explícito y confirma que es escribible. Si no lo es, muestra
`GLOBAL_PREFIX_NOT_WRITABLE` y permite elegir otro prefijo o salir. Nunca propone elevación, `sudo`,
modificar perfiles/PATH ni descargar una versión distinta. La confirmación aplica sólo
`install-global-launcher`.

### Node.js

Sólo aparece si falta o no es compatible y hay un gestor reconocido disponible. La propuesta aclara:
“Node.js es necesario para continuar esta ruta; instalarlo no reinicia ni reemplaza el Node.js que está
ejecutando este proceso.” Si se elige instalar, la interfaz explica que se preparará una ejecución
gobernada y que requerirá su aprobación exacta separada. `Saltar` conserva la instalación sin prometer
que las funciones que necesitan Node vayan a operar.

Si no hay gestor, el texto es “No hay un instalador compatible disponible. Instala Node.js por tu cuenta
y vuelve a ejecutar setup.” No enseña `curl | sh`, scripts remotos, ni una acción falsa de instalación.

### Docker

La propuesta declara que Docker es opcional y puede exigir licencia, pasos visuales o reinicio. “Instalar
Docker” no selecciona Node, GitHub ni adopción local. Tras su resultado, se ofrece redetectarlo; `Saltar`
marca Docker como omitido y permite continuar. Un fallo usa `TOOL_INSTALL_FAILED`, limitado a Docker,
con `Reintentar`, `Saltar` o `Salir`.

### GitHub CLI y autenticación

Si `gh` falta y existe gestor compatible, se puede proponer instalar **sólo** GitHub CLI. Si está presente
pero no autenticado (o si la persona desea configurarlo), se ofrece por separado `Configurar GitHub con
el flujo oficial de gh`. El texto obligatorio es: “Esto puede abrir el flujo oficial de GitHub CLI. No
pediremos, leeremos ni guardaremos tu token.”

`Configurar GitHub` requiere confirmación propia y el carril de ejecución gobernado. `Saltar` conserva
el estado `not_authenticated` o `skipped` y no bloquea la adopción. Cancelar o fallar muestra
`GITHUB_AUTH_CANCELLED` o `GITHUB_AUTH_FAILED`, sin identidad, URL privada, stderr ni diagnóstico que
pueda contener secretos. No existe pantalla para `git config`, remotos, issues, commits, push o release.

## Terminal no interactiva

Con `--non-interactive`, el programa no usa prompts ni ejecuta instalaciones. Devuelve el plan en JSON
cuando se solicitó `--json`, o un resumen legible cuando no, y termina con
`SETUP_INTERACTION_REQUIRED` si cualquier decisión queda pendiente. El resultado enumera `action_id`,
categoría y siguiente paso, no secretos ni comandos reconstruibles con argumentos sensibles.

Para automatización, la ayuda señala `setup:apply --plan FILE --action ACTION_ID --apply`: cada llamada
autoriza una sola acción previamente revisada. Un plan vencido, modificado o generado para otra raíz se
rechaza antes de mutar con `PLAN_EXPIRED` o `PLAN_INVALID`. La interfaz no interpreta un flag como
consentimiento para todas las propuestas.

## Cancelación, fallas y recuperación

`Salir` en cualquier propuesta detiene las acciones pendientes y muestra un resumen, no un diálogo de
culpa ni una segunda confirmación. El resumen clasifica cada propuesta como `aplicada`, `saltada`,
`cancelada` o `fallida`, junto con pasos siguientes concretos.

| Situación | Mensaje visible | Ruta segura |
| --- | --- | --- |
| No existe carril de ejecución aprobado | `EXTERNAL_EXECUTION_UNAVAILABLE: esta acción se puede saltar.` | Saltar o salir; no intentar shell alterno. |
| Falla una instalación de herramienta | `TOOL_INSTALL_FAILED: la otra configuración no fue modificada.` | Reintentar esa acción, saltar o salir. |
| GitHub cancela/falla | `La autenticación de GitHub no se completó.` | Continuar sin GitHub, reintentar o salir. |
| Acción no confirmada | `CONSENT_REQUIRED: falta una confirmación para esta acción.` | Volver a la propuesta exacta. |
| Plan inválido o vencido | `PLAN_INVALID` / `PLAN_EXPIRED` | Generar y revisar un plan nuevo. |

Un mensaje de error público nunca incluye paths sensibles, variables de entorno, tokens, cuenta GitHub,
stdout/stderr crudo ni trazas. No hay reintentos automáticos de autenticación ni instalación.

## Finalización y dashboard local

Al finalizar, el resumen muestra el estado de cada acción y los siguientes pasos en terminal. Sólo cuando
el dashboard local esté instalado, arrancado y haya confirmado una URL loopback disponible, añade:

`Dashboard local disponible: http://127.0.0.1:PUERTO/`

Antes de esa confirmación, no se menciona un enlace como si estuviera listo. El instalador nunca abre el
navegador automáticamente; entrar a la URL es una decisión de la persona. Si el dashboard no está
disponible, el resumen conserva su alternativa de terminal sin presentar error de instalación.

## Accesibilidad y handoff

- Prompts cortos, una decisión por pregunta, con valor por defecto visible y alternativa textual a
  cualquier color o símbolo.
- Los resúmenes y errores se escriben completos en texto, aptos para lectores de pantalla y terminales
  sin color.
- El developer conserva `init` y separa detección, plan, prompts y ejecución para que se puedan probar
  sin terminal real.
- Las pruebas deben cubrir local/global/salir, cada salto individual, `--non-interactive`, GitHub sin
  secretos, Docker opcional, gestor ausente y que ninguna propuesta ejecute otra acción.

## Fuera de alcance

Autoinstalación silenciosa, elevación de privilegios, descargas de scripts, configuración Docker,
tokens, cambios de Git, acceso remoto, telemetría, administración de releases y apertura automática de
navegador.

