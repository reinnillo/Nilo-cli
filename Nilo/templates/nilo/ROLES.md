# Nilo — matriz de roles

La autoridad estructurada es `.Nilo/roles/catalog.json`. No se permite fallback silencioso.

Cada ID del catálogo debe existir simultáneamente en:

- `.Nilo/prompts/<role>.md` como contrato canónico independiente del proveedor;
- `.Nilo/ownership.json` como límite de acceso y prohibiciones.

No existen perfiles por proveedor: los consumidores usan el prompt canónico.

`roles:doctor` exige igualdad exacta de conjuntos y comprueba que cada profile referencia su prompt. Una
sesión con matriz incompleta queda `READ_ONLY`. `orchestrator` es la sesión principal, de principio a fin; los demás son delegables.

Roles 14.0: orchestrator, planner, ui-ux, developer, auditor, debugger y hack. El planner
absorbió al architect: investiga, propone las alternativas técnicas y fija el alcance. Las skills son del proveedor.
El agente UI/UX sustituye al product-designer: es dueño de todo lo que ve el usuario, lo diseña y lo implementa
(`kind: code`), con el mismo ciclo de código que el developer.
El agente hack sustituye al security-adversary: el mismo contrato L5, y su prueba activa la autoriza el propietario
en el Human-Gate, sin recibo.

## Modelos

El rol fija su tier y la unit lo puede bajar; el orchestrator no elige modelo.

| Rol | Por defecto | Tarea básica |
|---|---|---|
| orchestrator (sesión principal) | Opus 5.5 high | — |
| planner, auditor, debugger | Opus 5.5 high | Opus 5.5 medium |
| developer | Opus 5.5 high | Sonnet 5.5 medium |
| ui-ux, hack | Opus 5.5 max | — |

Una tarea es básica cuando la unit tiene ruta `execution` (código acotado a un módulo, aceptación por comando,
especificación inequívoca y sin decisión de arquitectura), no entrega un informe y su riesgo no es `high`,
`critical` ni `l5`. El auditor nunca queda por debajo del trabajo que juzga: el de un bloque con trabajo de un rol
de máximo esfuerzo va en max.

`debugger` sólo diagnostica units bloqueadas, no implementa fixes y permite como máximo una escalación.
