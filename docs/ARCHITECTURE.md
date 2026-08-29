# Arquitectura

El core recibe una raíz de proyecto y sólo opera bajo ella. `install` resuelve el layout y genera un
manifest; `work-items` conserva intención versionada; `claims` e `history` usan estado efímero bajo
`.harness/runtime`; `quality`, `audit` y `close` ligan la entrega al candidato Git exacto.

`quality` limita el plan al diff candidato y criterios de aceptación directos. `validate` es una sonda de
salud global con `candidate_effect: none`; no participa en el gate local. `findings` separa hallazgos
directos, seguimientos relacionados y evidencia ajena. Los seguimientos relacionados enlazan dos
work-items en ambos sentidos y el cierre vuelve a verificar destino, evidencia y hashes.

Quality Plan V2 implementa un grafo de workspaces determinista: diff → package → dependientes transitivos → superficie → riesgo →
validación configurada. Cada nodo incluye categoría, scope, motivo, trigger, coste, dependencias y recursos
mutables. El ejecutor forma capas DAG en tiempo lineal respecto al grafo; sólo paraleliza nodos que caben
en los límites de concurrencia, CPU y memoria y no comparten un lock mutable. Un fallo bloquea sólo sus
dependientes y permite terminar las ramas independientes.
Builds se expresan como dependencias y suites compatibles pueden reutilizar un servicio con lifecycle y
ready URL explícitos.

La identidad de evidencia combina candidato lógico y fingerprint de la superficie con comando, scope,
configuración, dependencias transitivas, lockfiles, toolchain, entorno permitido, plataforma, Node y fixture.
Así una corrección limitada puede reutilizar resultados no intersectados,
mientras un cambio relevante produce identidad nueva. Historial y validaciones generan timestamps runtime;
`metrics` agrega ambos sin alterar receipts publicados. Expone p50/p90/p95, estados PASS/FAIL/
FLAKY-SUSPECTED/INFRA-FAIL/BLOCKED/CACHED y señales SLO. `quality:doctor` valida anticipadamente grafo,
capacidades y scopes.

`security` añade un carril separado para units L5. El perfil de la unit fija modo, fase, superficies,
rollback y `safe_test`; un recibo inmutable y con caducidad delimita cualquier prueba activa. El claim del
rol siempre tiene write-set efectivo vacío. En mitigación, developer cambia producto, auditor certifica el
candidato y sólo entonces el adversario puede repetir la misma prueba segura.

La CLI es un adapter. En local, Docker o VPS se ejecuta el mismo proceso Node contra un filesystem
montado. Un agente como Renn no obtiene permisos por prompt: debe invocar la CLI con un rol permitido,
claim vigente y evidencia verificable.

Ownership distingue expresamente el dominio de producto del dominio del harness. Una investigación de
seguridad puede leer producto y escribir evidencia/relaciones del harness, pero no puede usar ese rol para
implementar el fix ni mezclar un upgrade del harness con una corrección de producto.

El registro de conocimiento tiene exactamente dos topologías. `standalone` conserva autoridad y catálogo
en el propio proyecto. `ecosystem` escribe un locator en la raíz y coloca la autoridad en una subcarpeta
como `_governance`; cualquier proyecto descendiente la descubre recorriendo ancestros, sin registrarse como
un tercer tipo de miembro. El contexto efectivo combina el catálogo `ECOSYSTEM` de la autoridad con el
catálogo `PROJECT` local y queda ligado por `.harness/context.lock.json`.

En `ecosystem`, la primera inicialización ejecuta un survey read-only sobre toda la raíz. Clasifica rutas
de evidencia por arquitectura, identidad/permisos, APIs, datos, infraestructura, notificaciones, seguridad
y pruebas; excluye secretos, volúmenes, builds, dependencias y estado del proveedor. El inventario guarda
metadatos y hashes, no copias del contenido. `context:build` cruza la unit activa con ese inventario y con
referencias seguras para recuperar automáticamente el contexto operativo pertinente.

La autoridad tiene precedencia explícita: contratos `ECOSYSTEM` primero y extensiones `PROJECT` después.
Los contratos normativos declaran un bloque `HARNESS-CONTRACT` estructurado. Claims locales iguales
confirman herencia; claims incompatibles se rechazan. `knowledge:reconcile` recorre proyectos instalados,
detecta documentos sombra fuera de `.harness` y expone solapamientos temáticos para revisión.

Las importaciones son inmutables por hash y mantienen fuente, copia y manifest. La purga de memoria externa
es una operación separada, explícita y destructiva: sólo acepta la ruta exacta registrada y vuelve a
verificar ambas copias. El conocimiento aprendido se prepara en runtime y no se vuelve canónico hasta una
aprobación explícita. Los archivos de proveedor son adapters regenerables, no almacenes de memoria.

La coordinación usa locks de directorio atómicos y archivos JSON escritos mediante temporary + rename.
No pretende coordinar filesystems sin semántica atómica; esos entornos requieren un adapter distinto.
