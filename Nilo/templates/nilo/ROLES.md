# Nilo — matriz de roles

La autoridad estructurada es `.Nilo/roles/catalog.json`. No se permite fallback silencioso.

Cada ID del catálogo debe existir simultáneamente en:

- `.Nilo/prompts/<role>.md` como contrato canónico independiente del proveedor;
- `.Nilo/ownership.json` como límite de acceso y prohibiciones.

No existen perfiles por proveedor: los consumidores usan el prompt canónico.

`roles:doctor` exige igualdad exacta de conjuntos y comprueba que cada profile referencia su prompt. Una
sesión con matriz incompleta queda `READ_ONLY`. `orchestrator` es la sesión principal, de principio a fin; los demás son delegables.

Roles 20.0: orchestrator, explorer, ui-ux, developer, auditor, debugger y hack. El planner se retiró: planifica el
orchestrator en su sesión, que ya tiene la conversación. El explorer explora de sólo lectura. Las skills son del proveedor.
El agente UI/UX sustituye al product-designer: es dueño de todo lo que ve el usuario, lo diseña y lo implementa
(`kind: code`), con el mismo ciclo de código que el developer.
El agente hack sustituye al security-adversary: el mismo contrato L5, y su prueba activa la autoriza el propietario
en el Human-Gate, sin recibo.

## Modelos

El modelo es del rol y la unit no lo cambia; el orchestrator no elige modelo.

| Rol | Modelo |
|---|---|
| orchestrator (sesión principal), auditor, debugger, ui-ux | Opus 5.5 high |
| developer, explorer | Sonnet 5.5 medium |
| hack | Opus 5.5 max |

Un bloque lo juzga un auditor sólo si tiene una unit de riesgo `high`, `critical` o `l5`; si no, su aceptación con
la sesión (`nilo code:block:accept`).

`debugger` sólo diagnostica units bloqueadas, no implementa fixes y permite como máximo una escalación.
