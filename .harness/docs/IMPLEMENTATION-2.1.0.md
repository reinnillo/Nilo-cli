# Implementación 2.1.0 — seguridad operativa, memoria y eficiencia

DOC-ID: IMPLEMENTATION-2.1.0
STATUS: IMPLEMENTATION-PLAN
OWNER: orchestrator
DATE: 2026-09-05
UNIT: RELEASE-2.1.0-IMPLEMENTATION-PLAN

## Decisión y alcance

El propietario aprobó documentar primero y después implementar y publicar la propuesta completa,
añadiendo tiempos por trabajo/agente y tokens reales de entrada/salida. Este documento especifica
el resultado; no afirma que esté implementado ni certificado. Las implementaciones requieren units
con aceptación, claim y write_set propios. El planner sólo modifica este documento.

La velocidad exige eliminar permisos repetidos para operaciones rutinarias y separar la salud global
de la aceptación del candidato. No se restaurará un bloqueo global por deuda histórica ajena ni se
repetirá todo el preflight en cada operación. Se conservarán bloqueos locales ante riesgos actuales
de datos, autoridad, credenciales, integridad o efectos externos fuera del alcance aprobado.

## Arquitectura de autoridad y ejecución

El diseño es agnóstico al proveedor en todo el runtime: IDs extensibles, registro de capacidades y
perfiles genéricos con overrides versionados. No restringir sesiones, roles, skills ni schemas a dos
nombres hardcodeados. Claude es prioritario (uso declarado aproximado 80%); Codex se verifica también
(20%). Un proveedor futuro debe poder registrarse sin cambiar el núcleo, declarando capacidades reales.

El orchestrator elige alcance, especialista, capacidades y profundidad de verificación; no implementa
producto ni se certifica a sí mismo. Planner descompone; developer implementa; auditor comprueba sin
arreglar; security-adversary produce retests adversariales; skill-curator revisa capacidades. Cada
delegación contiene identidad real del agente, unit, objetivo, read_set/write_set, permisos, skill
seleccionada o decisión explícita de no usarla, presupuesto y evidencia de salida.

Se distinguen tres clases de ejecución:

- Local rutinaria: lecturas, edición dentro del write_set y pruebas en un entorno comprobado sin
  credenciales sensibles. Autorización derivada de la unit; sin confirmación por comando.
- Operativa acotada: consulta de logs, API de lectura y diagnósticos contra destinos inventariados.
  Grants revocables por servicio/acción/entorno, con TTL, límites de red/tiempo/volumen y recibos.
  Un grant puede permitir repeticiones dentro de su alcance; no obliga a aprobar cada lectura.
- Sensible: migración real, escritura remota, borrado, despliegue y administración de identidad.
  Autorización humana explícita ligada a operación y candidato concretos. La aprobación de este
  release no concede futuras operaciones sensibles sobre aplicaciones del propietario.

El broker verifica grants, ejecutables, argv, entorno mínimo, destino y restricciones antes de actuar.
Debe residir fuera del control de escritura del agente y custodiar las credenciales que éste no debe
poseer. Un CLI ejecutado bajo el mismo usuario con acceso irrestricto no puede garantizar que el agente
no lo eluda ni que no altere sus recibos. Si falta aislamiento verificable, declarar el nivel real y
restringir la operación sensible afectada; mantener disponible el trabajo local seguro.

DB: separar credenciales de lectura/escritura/administración y entornos; requerir pruebas con datos
aislados, compatibilidad de migración, límites de locks y evidencia de recuperación para cambios que
lo ameriten. API: scopes mínimos, identificación del destino, timeouts, paginación y límites; considerar
efectos secundarios reales, no asumir que todo GET es inocuo. Reintentos de escritura requieren
idempotencia conocida. Nunca trasladar credenciales productivas a pruebas por herencia del entorno.

## Trazabilidad de once ámbitos de remediación

Los identificadores siguientes son ámbitos del plan, no cierres de findings. Las referencias describen
el código revisado antes de implementar; los números de línea pueden cambiar durante el release.

| ID | Problema y resultado requerido | Responsable | Aceptación negativa mínima |
| --- | --- | --- | --- |
| F01 | Autoridad real: separar broker/grants de archivos modificables por el agente; declarar límites del modo local. | developer + security-adversary | Alterar un grant local no autoriza al broker; ausencia de broker no se presenta como aislamiento. |
| F02 | Permisos proporcionales y repetición operativa sin fricción; acciones sensibles requieren alcance explícito. | developer + auditor | Grant vencido, destino distinto y operación más amplia se rechazan; lecturas autorizadas repetidas funcionan. |
| F03 | Salud global y gates del candidato independientes; deuda histórica ajena no bloquea trabajo local. | developer + auditor | Finding ajeno queda advertencia; finding directo actual sigue bloqueando aceptación/cierre. |
| F04 | Obligaciones de calidad completas por riesgo/superficie: hoy una validación requerida basta para READY (`src/quality.mjs:78-85,228`; `src/quality-doctor.mjs:14-22`). | developer + auditor | Cambio auth sin security/integration requeridas queda incompleto aunque lint pase. |
| F05 | Caché ligada a inputs efectivos: hoy huella parcial del diff/manifiestos (`src/quality.mjs:102-115,164-170`; `src/quality-executor.mjs:209-212`). | developer + auditor | Rebase con helper modificado en la base invalida PASS anterior aunque el diff local sea idéntico. |
| F06 | Identidad, límites y evidencia de roles/delegaciones; separación implementación/certificación. | developer + auditor | Autodeclarar `auditor` no sustituye identidad ni permite aprobar trabajo propio. |
| F07 | Memoria vigente: publicar agrega ACTIVE sin sustituir; conflictos no comparan PROJECT con PROJECT (`src/knowledge.mjs:128-137,485-499`). | developer + auditor | Cambiar Zitadel por Kratos excluye Zitadel del contexto vigente y conserva historia trazable. |
| F08 | Memoria privada y contexto: barrido omite directorios de proveedores y auditoría externa depende de rutas explícitas (`src/knowledge.mjs:29,90,632-640`). | developer + auditor | Memoria en ruta estándar del proveedor se detecta sin flags adicionales; contexto supera presupuesto de forma explícita, nunca silenciosa. |
| F09 | Skills por delegación: catálogo existe, decisión/alcance por agente no (`src/capabilities.mjs:57-176`; `src/agents.mjs:105-117`). | developer + skill-curator | Skill alterada, no aprobada o con permisos superiores queda rechazada; decisión none es válida. |
| F10 | Logs PM2/Loki: storage existe; faltan adquisición y descubrimiento específicos. | developer + security-adversary | Texto malicioso de log no ejecuta herramientas; lectura está limitada y no crea units ni remedia sola. |
| F11 | Medición real de tiempo y tokens por trabajo/agente/proveedor, con procedencia y sin doble conteo. | developer + auditor | Reimportar eventos no duplica consumo; proveedor sin datos produce null, no cero ni estimación inventada. |

La numeración anterior agrupa funcionalidades y no sustituye la numeración original del registro
`SIG-20260905-9cb5dbd2`. Completan obligatoriamente su trazabilidad: hallazgo original 2, aislar red y
credenciales del fallback local (`src/execution.mjs:257-285`); original 3, validar unit/claim/rol/write_set
y connector antes de ejecutar (`:174-187,288-318`); original 4, ligar valores de entorno mediante hashes
y versiones de secretos e inputs ignorados (`:72-105,269-270`); original 7, comparar snapshot del
candidato auditado con `plan.head` (`src/audit.mjs:39-50`); original 11, resolver symlink/junction y
confinar cwd/write_set frente a escapes y carreras (`src/paths.mjs:39-45`). Pruebas negativas: unit
ficticia, target cambiado, dependencia ignorada alterada, PASS previo a una edición y junction fuera
del root deben rechazarse antes del efecto o certificación afectados. Este registro es evidencia,
no autoridad ni aprobación; las reproducciones pendientes no se presentan como explotaciones probadas.

## Memoria, contexto y aprendizaje

Modelar hechos por entidad y ámbito con `id`, `revision`, `status`, `supersedes`, fuentes de evidencia,
rutas/commits/hashes, fecha de verificación y ámbito PROJECT/ECOSYSTEM. Estados mínimos: PROPOSED,
ACTIVE, STALE y SUPERSEDED. La sustitución se realiza atómicamente; una misma entidad no admite dos
hechos incompatibles ACTIVE. La historia permanece consultable, pero no instruye decisiones actuales.

El caso de aceptación es `identity.provider`: el cambio aprobado Zitadel → Kratos invalida hechos
dependientes, propone su reemplazo y retira los anteriores del contexto operativo al aprobarse.
Cambios en las fuentes marcan STALE y solicitan verificación; la mera aparición de texto en código o
logs no autoriza un hecho nuevo. Aprender significa extraer propuestas verificables y enlazarlas con
evidencia; no modificar pesos del modelo ni conservar memorias privadas.

Preflight incremental por sesión y cambio: núcleo pequeño obligatorio, estado de la unit y selección
de conocimiento según rol/tarea. Cachear por hashes y volver a comprobar únicamente entradas
invalidadas y controles del candidato. No omitir instrucciones esenciales para cumplir un presupuesto.
Registrar tamaño, fuentes incluidas/excluidas y motivo. Contratos globales aplicables conservan su
autoridad; historia y logs se presentan como datos no confiables, sin incorporar instrucciones crudas.

## Skills y observabilidad

El orchestrator registra `none`, `use` o `request`, motivo y hash/version de la skill por delegación.
Se reutiliza el catálogo aprobado. Una skill no amplía write_set, red, credenciales ni permisos del
agente. Capacidad faltante pasa a skill-curator, que inventaría, revisa fuente/scripts/permisos y
solicita la aprobación de instalación necesaria, sin sobrescribir mirrors existentes.

Descubrimiento de logs primero mediante manifiestos/configuración local y conectores registrados;
no ejecutar PM2 ni explorar una red sólo porque aparezca su nombre. Adaptadores PM2 y Loki ofrecen
lectura acotada por servicio, entorno, ventana temporal, páginas, bytes, timeout y grant. No adjuntar
un stream infinito ni permitir comandos de reinicio, borrado o configuración.

Persistir un registro NEW en `.harness/storage/records` mediante el intake existente: síntoma,
frecuencia, primer/último evento, impacto probable, confianza, evidencia saneada y siguiente decisión.
Mantener referencias/hashes de evidencia, deduplicación y límites; redactar secretos antes de guardar
y no confiar únicamente en patrones simples para asegurar que no hay datos sensibles. Sesiones
posteriores anuncian pendientes relevantes. El propietario decide investigar, descartar o crear una
unit; ningún hallazgo otorga autorización automática.

## Métricas de tiempo y consumo

Guardar eventos normalizados bajo `.harness/runtime`, con schema versionado, identificador estable,
fuente, timestamp y asociación a unit/session/delegation/agent/provider/model cuando se conozcan.
Un informe derivado debe distinguir explícitamente datos medidos, parciales y desconocidos.

- Tiempo wall: intervalo inicio-fin observado. Tiempo activo: intervalos de trabajo instrumentados;
  no inferir actividad cognitiva por ausencia de eventos. Espera: intervalos instrumentados de
  permisos, herramientas o dependencias. Agregar intervalos solapados por unión para tiempo wall;
  presentar suma de agent-time separadamente y medir concurrencia. No sumar duraciones paralelas
  como si fueran duración transcurrida ni descontar esperas no observadas.
- Tokens: `input_tokens`, `output_tokens`, `cached_input_tokens`, `reasoning_output_tokens` y total
  reportado cuando estén disponibles. Cache y reasoning suelen ser subconjuntos de entrada/salida:
  conservar semántica declarada por el adaptador y no sumarlos otra vez. Campos no reportados son
  null; cero sólo cuando la fuente informa cero. No atribuir tokens del padre al hijo por conjetura.
- Proveedor/modelo ausentes permanecen desconocidos. Registrar procedencia y granularidad
  (request/turn/session) y si una medición es delta o acumulada. Reconciliar acumulados, reinicios y
  duplicados con claves estables; conservar eventos crudos saneados y rechazos diagnósticos.
- Costos sólo con tarifa explícita versionada, moneda, fecha y semántica de cache/reasoning conocida;
  si faltan datos, costo null. No inventar precios ni convertir tokens aproximados en consumo real.

Priorizar importación local Claude JSON/stream-json según la documentación verificada por el
orchestrator en https://code.claude.com/docs/en/headless. `total_cost_usd` es una estimación del cliente,
no factura; conservar etiqueta y procedencia. Validar la semántica particular de sus campos usage.

Implementar importación local JSONL Codex de eventos `turn.completed` con `usage`, sin lanzar otro
modelo para obtener estadísticas. El adaptador
debe aceptar exclusivamente el formato comprobado, tolerar campos futuros sin reinterpretarlos y
marcar registros incompletos/rechazados. La documentación oficial identificada por el orchestrator es
https://learn.chatgpt.com/docs/non-interactive-mode, verificada por el orchestrator para los campos
input_tokens, cached_input_tokens, output_tokens y reasoning_output_tokens. No asumir que los archivos
de una sesión desktop usan el mismo formato que `--json`.
Otros proveedores entran mediante adaptadores y fixtures verificados; sin integración real, reportar
unsupported/unknown, no métricas sintéticas. El backfill no recupera tiempos o consumo inexistentes.

## Secuencia de implementación y pruebas

1. **Contratos y aislamiento de alcance:** units/claims y schemas de permisos, roles, grants y métricas;
   documentar el modo broker externo y los límites de instalación. Probar alcance local, expiración,
   revocación, manipulación de recibos y deuda histórica no relacionada.
2. **Ejecución y calidad:** gates por candidato, obligaciones faltantes y caché segura. Probar la
   matriz DB/API/auth y rebase/dependencias. Reutilización válida debe continuar funcionando.
3. **Memoria y capacidades:** estados/sustitución, invalidación, contexto incremental y skill decision.
   Probar crash durante sustitución, contradicciones del mismo ámbito, actualización de fuentes,
   rutas privadas y rechazo de skill con drift.
4. **Logs y medición:** adaptadores aislados, intake NEW, JSONL y reportes agregados. Probar límites,
   secretos, inyección de instrucciones, duplicados, eventos acumulados/delta, nulls, cancelación y
   agentes paralelos. Pruebas externas sólo contra fixtures/entornos autorizados.
5. **Migración y release:** preview sin mutación, backup verificable, apply idempotente y recuperación
   ante interrupción. Migrar catálogo/estado antiguo sin inventar aprobaciones, consumo ni retests.
   Segundo apply es no-op; configuraciones locales y cambios ajenos se preservan.

La división concreta de write_sets debe evitar ediciones concurrentes del mismo módulo. Auditoría
independiente revisa los cambios sensibles y casos negativos; orchestrator reconcilia la evidencia
y cierra las units. Cada follow-up tiene propietario, relación e impacto explícitos; no amplía de
forma silenciosa el candidato.

## Aceptación y publicación

Ejecutar pruebas focalizadas, regresión apropiada, `git diff --check`, actualización documental,
generate, context:build, knowledge:doctor y validate. Informar salud global aparte; un fallo histórico
ajeno no invalida evidencia local correcta ni se borra para hacer pasar el release. Si un requisito
del candidato falta, el release no puede declararse completo.

Verificar versión 2.1.0 coherente, manifiesto de archivos, empaquetado instalable, upgrade desde
versiones soportadas y checksums. Completar history/release/audit/close según lifecycle. Publicar
únicamente por el canal autorizado y disponible; registrar URL/tag/commit y artefactos comprobados.
La falta de credenciales o una limitación externa de publicación se declara como bloqueo de ese paso,
sin afirmar que el release está publicado. No describir infraestructura de broker no desplegada ni
adaptadores no verificados como protección operativa ya disponible.
