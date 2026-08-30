# Project Harness — matriz de roles

La autoridad estructurada es `.harness/roles/catalog.json`. No se permite fallback silencioso.

Cada ID del catálogo debe existir simultáneamente en:

- `.harness/prompts/<role>.md` como contrato canónico independiente del proveedor;
- `.harness/profiles/claude/<role>.md` como adapter Claude;
- `.harness/profiles/codex/<role>.md` como adapter Codex;
- `.harness/ownership.json` como límite de acceso y prohibiciones.

`roles:doctor` exige igualdad exacta de conjuntos y comprueba que cada profile referencia su prompt. Una
sesión con matriz incompleta queda `READ_ONLY`. `orchestrator` es el rol inicial; los demás son delegables.

Roles 2.0: orchestrator, planner, product-designer, developer, frontend-developer, auditor, debugger,
security-adversary, skill-curator, plan-maintainer y harness-maintainer.

`debugger` sólo diagnostica units bloqueadas, no implementa fixes y permite como máximo una escalación.
