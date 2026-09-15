# Nilo — matriz de roles

La autoridad estructurada es `.Nilo/roles/catalog.json`. No se permite fallback silencioso.

Cada ID del catálogo debe existir simultáneamente en:

- `.Nilo/prompts/<role>.md` como contrato canónico independiente del proveedor;
- `.Nilo/profiles/claude/<role>.md` como adapter Claude;
- `.Nilo/profiles/codex/<role>.md` como adapter Codex;
- `.Nilo/ownership.json` como límite de acceso y prohibiciones.

`roles:doctor` exige igualdad exacta de conjuntos y comprueba que cada profile referencia su prompt. Una
sesión con matriz incompleta queda `READ_ONLY`. `orchestrator` es el rol inicial; los demás son delegables.

Roles 2.1: orchestrator, architect, planner, product-designer, developer, auditor, debugger,
security-adversary y skill-curator.

`debugger` sólo diagnostica units bloqueadas, no implementa fixes y permite como máximo una escalación.
