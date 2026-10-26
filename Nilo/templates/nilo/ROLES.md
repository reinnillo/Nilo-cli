# Nilo — matriz de roles

La autoridad estructurada es `.Nilo/roles/catalog.json`. No se permite fallback silencioso.

Cada ID del catálogo debe existir simultáneamente en:

- `.Nilo/prompts/<role>.md` como contrato canónico independiente del proveedor;
- `.Nilo/ownership.json` como límite de acceso y prohibiciones.

No existen perfiles por proveedor: los consumidores usan el prompt canónico.

`roles:doctor` exige igualdad exacta de conjuntos y comprueba que cada profile referencia su prompt. Una
sesión con matriz incompleta queda `READ_ONLY`. `orchestrator` es la sesión principal, de principio a fin; los demás son delegables.

Roles 13.0: orchestrator, planner, product-designer, developer, auditor, debugger y security-adversary. El planner
absorbió al architect: investiga, propone las alternativas técnicas y fija el alcance. Las skills son del proveedor.

`debugger` sólo diagnostica units bloqueadas, no implementa fixes y permite como máximo una escalación.
