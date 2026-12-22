# Nilo — matriz de roles

La autoridad estructurada es `.Nilo/roles/catalog.json`. No se permite fallback silencioso.

Cada ID del catálogo debe existir simultáneamente en:

- `.Nilo/prompts/<role>.md` como contrato canónico independiente del proveedor;
- `.Nilo/ownership.json` como límite de acceso y prohibiciones.

Los contratos son independientes del proveedor: los perfiles nativos usan el prompt canónico.

`roles:doctor` exige igualdad exacta de conjuntos y comprueba que cada profile referencia su prompt. Una
sesión con matriz incompleta queda `READ_ONLY`. `orchestrator` es la sesión principal, de principio a fin; los demás son delegables.

Roles 20.0: orchestrator, explorer, ui-ux, developer, auditor, debugger y hack. El planner se retiró: planifica el
orchestrator en su sesión, que ya tiene la conversación. El explorer explora de sólo lectura. Las skills son del proveedor.
El agente UI/UX sustituye al product-designer: es dueño de todo lo que ve el usuario, lo diseña y lo implementa
(`kind: code`), con el mismo ciclo de código que el developer.
La unit declara `visual: true|false`: lo visual es del UI/UX; la lógica y las pruebas con `visual: false`
pueden ser del developer dentro de `ui.paths` si su write-set no tiene señales visuales. Las señales del proyecto
se amplían en `config.ui.visual_signals`. Sin declarar `visual`, se mantiene la reserva por rutas.
El agente hack sustituye al security-adversary: el mismo contrato L5, y su prueba activa la autoriza el propietario
en el Human-Gate, sin recibo.

El explorer responde «qué hay y en qué estado»; el hack, «qué podría hacer un atacante».
Si exige intención adversaria, el explorer registra `class: mejora` y en `action` pide evaluación por el hack;
usa `category: seguridad` sólo si corresponde a la dimensión `seguridad`. La clasificación lleva la propuesta
al propietario y, aprobada, el orchestrator crea la unit del hack. El hack cita hallazgos y sondas
sin repetir el inventario; lo descriptivo pendiente vuelve al explorer. La prueba activa conserva su Human-Gate.

## Modelos

El modelo sale del perfil del proyecto, sus ajustes y la bajada por riesgo; el orchestrator no lo elige.

{{ROLE_MODELS}}

Los subagentes de Codex heredan el modelo de la sesión; el perfil lo recomienda. Los runs de Nilo lo fijan.
Un perfil nativo del propietario puede prevalecer: `nilo roles:doctor` informa sus divergencias.
SubagentStop guarda el modelo observado y el esperado de la delegación; si difieren, `next` y `roles:doctor`
muestran `model_warnings`. Los alias de Claude se comparan por familia, sin fijar una versión.
Sin modelo observado o esperado no se afirma una divergencia.
{{LAUNCH_MEMORY}}
Esta vista se regenera al instalar, con `nilo profile:set` y con `nilo upgrade`.

Un bloque lo juzga un auditor sólo si tiene una unit de riesgo `high`, `critical` o `l5`; si no, su aceptación,
que Nilo lanza al llegar la última entrega.

`debugger` sólo diagnostica units bloqueadas, no implementa fixes y permite como máximo una escalación.
