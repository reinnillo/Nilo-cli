import { buildInstallPlan, applyInstallPlan, readHarnessConfig } from "#install/install";
import { doctor } from "#validation/doctor";
import { validateProject } from "#validation/validate";
import { addWorkItem, addWorkItemFromSpec, getWorkItem, listWorkItems, reportWorkDefinition, reviewUnitPlacements, reviewWorkItems } from "#work/work-items";
import { showWorkItem } from "#work/work-show";
import { nextAction } from "#work/next";
import { writeDecision } from "#work/reservations";
import { updateWorkUnit } from "#work/work-update";
import { removeWorkUnit } from "#work/work-remove";
import { agentMode, projectForAgent } from "#cli/agent-output";
import { buildRunTrace } from "#execution/routing-trace";
import { roleBrief } from "#agents/briefs";
import { readGuide } from "#agents/guides";
import { serveMcp } from "#agents/mcp-server";
import { removeAgentIntegration, syncAgentIntegration } from "#agents/hooks";
import { absenceReport, relayHook, relayStatus, stopRelay } from "#agents/relay";
import { listSessions } from "#agents/sessions";
import { configureAutonomy } from "#agents/relay-state";
import { recordSubagentMetrics, summarizeSubagentMetrics } from "#runtime/subagent-metrics";
import { trackSubagent } from "#runtime/live-subagents";
import { setOwnerProfile, showOwnerProfile } from "#governance/owner-profile";
import { applyGitIdentity, checkGitIdentity, gitCredential, guardGitIdentity, installGitHooks, showGitIdentity } from "#install/git-identity";
import { unitRoleStatus } from "#agents/role-requirements";
import { commentFeedback, listFeedback, removedPublish, sendFeedback, showFeedback } from "#runtime/harness-feedback";
import { exploreAndDocument, exploreProject } from "#knowledge/exploration";
import { buildProjectIndex, findInProject, outlineFile, refreshIndexedPaths, relatedToFile, unitIndexWarnings, whereSymbol } from "#knowledge/project-index";
import { archiveDoneWork, readWorkPlan, rebuildWorkIndex, reconcileWorkTree, searchWork, verifyWorkTree, writeWorkPlan } from "#work/work-plan";
import { migrateHistoryEvents } from "#work/history";
import { buildConsumerStatus } from "#ui/consumer-status";
import { applySetupAction, buildSetupPlan, inspectSetupEnvironment, runInteractiveSetup, setupSummary } from "#install/setup";
import { startDashboard } from "#ui/dashboard";
import { claimBlock, claimHook, claimPlanningContext, claimWorkItem, listClaims, releaseAgentClaims, releaseBlockClaim, releaseClaim } from "#work/claims";
import { generateCurrent, readContext } from "#work/handoff";
import { recordRoleOutcome } from "#work/history";
import { readHistory } from "#work/history-store";
import { answerHumanGate, declareQuestions, listHumanGates } from "#work/human-gate";
import { recordRoleDecision } from "#work/role-decision";
import { ensureTools, setIsolation, toolsStatus } from "#install/provision";
import { auditFlash, briefFlash, commitFlash, deliverFlash, deployFlash, listFlashes, showFlash, startFlash, verifyFlash } from "#work/flash";
import { buildQualityPlan } from "#quality/quality";
import { executeQualityPlan, loadJustifications } from "#quality/quality-executor";
import { collectMetrics } from "#runtime/metrics";
import { acceptFindingLimitation, attestLostEvidence, createFinding, listFindings, resolveFinding, verifyFindings } from "#governance/findings";
import { addQualityValidation, listQualityValidations, removeQualityValidation } from "#quality/quality-validations";
import { createSecurityAuthorization, verifySecurityAuthorization } from "#governance/security";
import { uninstallGenerated } from "#install/uninstall";
import { VERSION } from "#core/version";
import { qualityDoctor } from "#quality/quality-doctor";
import { approveKnowledge, auditProviderMemory, buildKnowledgeContext, discoverKnowledge, importKnowledge, initializeKnowledge, knowledgeDoctor, proposeKnowledge, purgeImportedMemory, shareKnowledge, reconcileKnowledge, searchKnowledge, surveyEcosystem, syncClaudeAdapter } from "#knowledge/knowledge";
import { agentRuntimeDoctor, createDelegation, listAgentSessions, listRoles, roleMatrixDoctor, startAgentSession, syncClaudeSubagentProfiles } from "#agents/agents";
import { completeDelegation, listDelegations } from "#agents/delegation-store";
import { approveSkill, installSkill, listSkills, registerSkill, requestSkill, skillDoctor } from "#agents/capabilities";
import { initializeStorage, inspectStorageRecord, listStorage, processSignals, reviewStorageRecord, storageDoctor, submitSignal, updateStorageRecord, upgradeStorage, watchSignals } from "#runtime/storage";
import { configureDockerQualityRunner, executionDoctor } from "#execution/execution";
import { approveConnector, connectorDoctor, listConnectors, registerConnector, revokeConnector } from "#agents/connectors";
import { applyUpgrade, rollbackUpgrade, verifyBackup } from "#install/migrations";
import { migrateLegacyHarness, rollbackLegacyHarnessMigration } from "#install/legacy-migration";
import { filesystemDoctor } from "#validation/filesystem-doctor";
import { discoverLogs, buildLogRequest } from "#runtime/logs";
import { importUsage, usageReport } from "#runtime/usage";
import { listKnowledgeFacts, publishKnowledgeFact, reconcileKnowledgeFacts } from "#knowledge/knowledge-facts";
import { auditBlock, diagnoseBlock } from "#execution/block-audit";
import { blockAuditState } from "#work/block-state";
import { developerBrief, openDebuggingTask, readCodeRun, readCodeRunLog, recordDebuggerRound, recordDeveloperRound, recoverCodeRun, escalateCodeRun, startCodeRun, tryAcceptance } from "#execution/code-run";
import { reviewCodeUnit } from "#execution/code-unit";
import { readExternalServiceContract, recordExternalServiceContract, validateExternalContractsForUnit } from "#knowledge/external-service-contracts";
import { listEcosystemServices } from "#knowledge/ecosystem";
import { requestHook } from "#agents/wake";
import { acceptRequest, cancelRequest, completeRequest, listRequests, rejectRequest, sendRequest, showRequest, verifyRequestStore, waitForRequests } from "#work/requests";
import { readFile } from "node:fs/promises";
import { readJson, sha256 } from "#core/json";
import { containingProject, resolveInstallTarget, resolveProject, safeRelativePath, underRoot } from "#core/paths";
import { scmCommit, scmStatus, useScmProvider } from "#install/scm-provider";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

const help = `Nilo ${VERSION}

Uso:
  nilo init [--project PATH] [--name NAME] [--docs-profile standard|minimal] [--scm git|none] [--dry-run]
  nilo setup [--project PATH] [--scope local|global] [--prefix PATH] [--non-interactive] [--json]
  nilo setup:plan [--project PATH] [--scope local|global] [--prefix PATH] [--json]
  nilo setup:apply --plan FILE --action ACTION_ID --apply [--project PATH]
  nilo dashboard [--project PATH]
  nilo mount [mismas opciones que init]
    Sin --scm, git si la raiz es la de un repositorio y none (instantaneas de Nilo en .Nilo/scm/) si no hay
    ninguno; dentro de un repositorio que no empieza en la raiz, se instala en su raiz o se pide --scm none.
  nilo docs:ensure [--project PATH] [--dry-run]
  nilo scm:use --provider git|none [--project PATH]
    Cambia el control de versiones del proyecto. none toma la instantanea base de lo que hay, salvo lo que
    reservan las units en marcha, que cuenta como cambio suyo; git exige que la raiz sea la de un repositorio.
  nilo scm:status [--project PATH]
    El control de versiones, su cabeza (commit o instantanea) y lo que esta sin congelar fuera de .Nilo.
  nilo scm:commit --path PATH [--path PATH] --summary TEXT [--project PATH]
    Congela esas rutas tal como estan, y solo ellas: un commit con git, una instantanea sin el.
  nilo legacy:migrate [--project PATH] [--apply]
  nilo legacy:migrate:rollback --backup ABSOLUTE [--project PATH] [--apply]
  nilo doctor [--project PATH]
  nilo validate [--project PATH] [--scope global-health|integrity]
  nilo agents:integration [--project PATH] [--apply] [--remove]
    Integracion de agente con Claude Code, activa por defecto (init la instala y upgrade la activa): hooks que
    reinyectan el estado de next al abrir sesion (incluido tras /clear), en cada turno y antes de compactar; un
    gate que consulta el write_set al editar (deja escribir dentro y deniega fuera con el comando que lo resuelve;
    nunca pregunta); el indice tras
    cada edicion; el relevo autonomo de la sesion; el limite de contexto (al 30 % la sesion principal no
    ejecuta mas herramientas); la statusline que mide el contexto real; el servidor MCP de
    solo lectura (nilo mcp) en .mcp.json, pre-aprobado; los comandos de Nilo autorizados con una sola regla,
    Bash(nilo:*); y el env de los agentes. Todo va a
    .claude/settings.local.json, que lleva rutas de esta maquina y no se comparte; de .claude/settings.json se
    quitan las entradas de Nilo y se conserva lo ajeno. Una statusline previa se guarda y --remove la restaura.
    Para Codex escribe .codex/hooks.json (relevo y limite de contexto; va al .gitignore) y, en
    .codex/config.toml, [features] default_mode_request_user_input = true y [shell_environment_policy.set]
    NILO_PROVIDER = "codex", sin tocar lo ajeno. Codex los carga en un proyecto de confianza y tras aprobarlos
    una vez en /hooks.
  nilo agents:hooks:sync [--project PATH] [--apply]
    Alias de agents:integration.
  nilo relay:status [--project PATH]
    Relevo autonomo de la sesion: la cadena de relevos, el relevo vivo, su estado segun su proveedor y el ultimo
    fallo. Al 30 % de la ventana real la sesion no sigue: un mensaje del propietario se retiene, la sesion
    principal no ejecuta mas herramientas y el trabajo pasa en el acto, este o no el propietario, a una sesion
    nueva en segundo plano (claude --bg, o codex exec en Codex) con contexto 0, que recibe el mensaje retenido;
    /clear la detiene y devuelve el mensaje.

  nilo relay:stop [--project PATH]
    Detiene el relevo vivo (claude stop) y cierra la cadena.
  nilo relay:report [--project PATH]
    Parte de ausencia: relevos, units que cambiaron, commits, preguntas del Human-Gate sin responder y paso actual
    desde la ultima vez que el propietario escribio. Sale del estado de Nilo y de git, no de la conversacion.
  nilo agents:autonomy [--project PATH] [--on|--off] [--presence-minutes N]
    Activa o desactiva el trabajo autonomo del proyecto y fija cuantos minutos sin mensajes del propietario
    cuentan como ausencia (10 por defecto). Sin flags, muestra la configuracion.
  nilo agents:sessions [--all] [--project PATH]
    Las sesiones que Nilo abrio en el proyecto o, en un ecosistema, en todos sus servicios: servicio, ruta,
    papel (peticiones o relevo), nombre (nilo-<servicio>-<papel>), id corto, peticiones que atiende, si sigue
    viva y como retomarla. Sin --all, solo las que nadie cerro. De solo lectura.
  nilo relay:hook [--host claude|codex] [--project PATH]
    Uso interno del hook de relevo: lee la entrada del hook por stdin y escribe su respuesta. --host dice que
    proveedor ejecuta la sesion (claude por defecto); el hook de Codex pasa --host codex.
  nilo mcp [--project PATH]
    Servidor MCP por stdio, sin red: herramientas next, brief, guide, find, outline, related y where con
    esquemas tipados. No expone mutaciones, ejecucion ni aprobaciones; el proyecto se fija al arrancar.
  nilo owner:show [--project PATH]
    Perfil efectivo del propietario: usuario (~/.nilo/OWNER.md, o NILO_HOME) fusionado con el del
    proyecto (.Nilo/OWNER.md), su estado (absent|empty|confirmed|drift) y nunca secretos.
  nilo owner:set --scope user|project [--field CLAVE --value VALOR] --apply [--project PATH]
    Unica via de escritura del perfil: conserva la prosa y registra el hash del frontmatter. VALOR se
    lee como JSON si lo es (null borra el campo) y CLAVE admite puntos (accounts.trabajo). Sin --field
    reconfirma el contenido actual: es la salida de OWNER-PROFILE-DRIFT tras revisar una edicion a mano.
    El perfil no aporta identidad a quien aprueba: sin --approved-by, la decision
    queda a nombre del agente del claim o de --agent-id (approver.source: flag|agent).
  nilo finding:attest-evidence --id ID --finding-id ID --reason TEXT --claim-id UUID --owner AUDITOR [--project PATH]
    El auditor independiente de la unit registra que la evidencia que fijo un finding ya no se puede recuperar
    (fijada antes de 5.20.1, sin copia, y reescrita despues). Nilo calcula que refs se perdieron; finding:verify
    las da como aviso que nombra al auditor, sin verificar el contenido original. Una copia alterada no se atesta.
  nilo git:identity:show [--project PATH]
    Que cuenta de GitHub es duena de este repo y por que (git_account del proyecto, o la primera regla del
    perfil de usuario por remoto, ruta o defecto), la configuracion efectiva con su ambito y si gh tiene
    sesion para ese login. Nunca imprime tokens.
  nilo git:identity:apply [--project PATH] [--apply]
    Fija en .git/config del repo (git config --local, nunca --global) el autor, la firma si el perfil la
    pide y la credencial de su cuenta: con https, un helper local que reinicia la lista y entrega el token
    que gh tiene para ese login; con ssh, core.sshCommand con su clave e IdentitiesOnly. Sin --apply, preview.
    Nunca ejecuta gh auth switch. Si gh no tiene sesion para ese login, dice que ejecutar (! gh auth login).
  nilo git:credential --login LOGIN --action get|store|erase
    Helper de credencial que instala git:identity:apply; lo invoca Git, no el agente.
  nilo git:hooks:install [--project PATH] [--apply]
    Opt-in: instala pre-commit y pre-push donde Git los busca (core.hooksPath si existe, como husky) y
    encadena el hook que ya hubiera, sin sustituirlo. Bloquean un commit o un push cuyo autor, committer o
    credencial no es la cuenta del repo, con el comando que lo arregla. Sin perfil no bloquean nada.
  nilo git:identity:check [--project PATH] [--apply]
    Lista los commits sin publicar (@{upstream}..HEAD o, sin upstream, los que ningun remoto alcanza) cuyo
    autor o committer no es la cuenta del repo, y propone corregirlos con un rebase que los reescribe con esa
    identidad. Solo lo aplica con --apply y el arbol limpio. Los ya publicados se informan y no se tocan.
  nilo git:identity:guard --hook pre-commit|pre-push|claude [--command TEXT] [--project PATH]
    La comprobacion que ejecutan esos hooks y el de Claude; no la invoca el agente.
  nilo next [--project PATH] [--session-id ID] [--transcript PATH] [--context-tokens N --context-limit N] [--write-path PATH [--agent-id ID]] [--compact] [--full]
    Responde "que toca ahora": unit activa, claim, bloqueos y el comando exacto
    siguiente, calculado del estado persistido. Es la fuente de verdad del agente
    y reemplaza inferir el paso desde la documentacion. Una unit retenida por una
    pregunta del Human-Gate no se elige mientras haya otro trabajo.
    --write-path anade el veredicto del gate de escritura para esa ruta (allow|deny), sin registrar nada; sin --agent-id, el del orchestrator.
    --compact (o NILO_AGENT=1) da el estado en JSON de una linea, sin ruta absoluta
    ni textos fijos (precedencia y politica de sesion). --full devuelve el payload completo.
  nilo index [--project PATH] [--rebuild] [--max-files N] [--max-file-bytes N] [--path PATH]
    Construye o refresca el indice del proyecto en .Nilo/runtime/index: ficheros de git (o del arbol sin git),
    lenguaje, tamano, fecha, sha256, simbolos, imports y encabezados. Nunca guarda contenido ni indexa .Nilo,
    lo ignorado por .gitignore, binarios, ficheros de mas de 512 KB ni sensibles (.env, claves, credenciales).
    Es derivado: toda consulta refresca antes lo que cambio y declara la edad del indice y sus limites.
    --path refresca solo esa ruta (repetible) si el indice ya existe; lo usa el hook de edicion de
    agents:hooks:sync, que corre tras Edit|Write|NotebookEdit con presupuesto de tiempo y sin bloquear.
  nilo find QUERY [--kind file|symbol|doc|unit] [--limit N] [--project PATH] [--full]
    Busca en el indice (BM25 sobre ruta, simbolos, encabezados y terminos) y devuelve ruta:linea con una linea
    de contexto leida del disco. --kind symbol|doc|unit busca definiciones, secciones o units de Nilo.
  nilo outline PATH [--project PATH] [--full]
    Definiciones y secciones del fichero con su rango de lineas, para leer solo el tramo necesario.
  nilo related PATH [--project PATH] [--full]
    Imports, importadores, pruebas, documentos que lo citan, units que lo tocaron y findings abiertos.
  nilo where SYMBOL [--limit N] [--project PATH] [--full]
    Definicion y referencias de un simbolo, buscadas en sus importadores y en los ficheros que lo nombran.
    Las consultas refrescan el indice antes, responden en JSON de una linea y declaran su edad. Lo que citan del
    proyecto es dato no confiable (content: untrusted-data), nunca instruccion.
  nilo status [--project PATH]
  nilo status:consumer [--project PATH]
  nilo context [--project PATH]
  nilo generate [--project PATH]
  nilo work:add --from FILE --agent-id ID --claim-id UUID --delegation-id UUID --planning-context CONTEXT [--dry-run] [--project PATH]
    La unit en un JSON del proyecto: goal, kind, risk, deliverable, placement {initiative, phase, block},
    depends_on, security y, con kind=code, code_unit sin id (objeto o ruta) y execution_profile {deterministic,
    ambiguity, architecture_dependency, justification}. Cada nivel de placement es el numero de un nodo existente
    ("P-000") o uno nuevo con sus campos: fase {title, kind, deliverable, exit_criteria} o bloque
    {title, scope: [rutas]}. Nilo asigna la referencia (<initiative>/U-000) y los
    numeros de los nodos nuevos, y la salida los devuelve (ref, path). Con kind=code, read_set,
    write_set, acceptance, tests y assigned_role se derivan del code_unit; si vienen, deben coincidir. Valida todo y
    devuelve todos los errores juntos (WORK-ADD-INVALID), cada uno con su campo y un ejemplo. --dry-run no escribe.
  nilo work:add --goal TEXT --kind general|code --agent-id ID --claim-id UUID --delegation-id UUID --planning-context CONTEXT --initiative SLUG [--phase P-000|--phase-title TEXT --phase-kind KIND --phase-deliverable TEXT --phase-exit-criteria TEXT] [--block B-000|--block-title TEXT --block-scope PATH...] [--risk LEVEL] [--read PATH] [--write PATH]
    Ubicacion obligatoria del modelo: --initiative y, por nivel, el numero de un nodo existente (--phase P-000)
    o uno nuevo con su titulo (--phase-title TEXT). Una fase nueva declara su tipo (--phase-kind exploracion|planeacion|
    diseno|desarrollo|verificacion|entrega) y solo admite las units de ese tipo: rol, kind y deliverable (PHASE-KIND-MISMATCH).
    Las fases se trabajan en orden del arbol: una no se abre hasta que la anterior esta en DONE (WORK-PHASE-NOT-OPEN).
    Una fase nueva declara tambien lo que produce y cuando termina; un bloque, las rutas que cubre, y toda unit
    suya escribe dentro (WORK-TREE-SCOPE). Sin topes: un bloque se lanza con al menos dos units (WORK-TREE-BLOCK-SINGLE). El arbol es
    initiative, fase, bloque y unit: --session y su declaracion se rechazan (UNIT-PLACEMENT-SESSION-RETIRED).
    Una unit general declara --assigned-role con un rol que su fase admita.
    Todo bloque se audita entero: cuando entregan sus units de código, un auditor las juzga juntas (code:block:audit).
    Nilo numera los nodos nuevos y asigna la referencia de la
    unit (<initiative>/U-000); no hay --id. Omitir la ubicacion se rechaza con UNIT-PLACEMENT-REQUIRED. Una
    initiative nueva se nombra con un slug que dice que es (creacion-componente-btnSubmint).
    [--code-unit PATH] [--assigned-role ROLE] [--depends-on ID]
      Con --kind code el rol es developer aunque se omita --assigned-role; otro rol se rechaza.
    [--deliverable code|report]
      Que entrega la unit. Un informe o analisis (juicio escrito) sube el tier de
      razonamiento de quien la trabaje: el tier de ejecucion resuelve bien codigo
      mecanico y mal una entrega cuya dificultad es separar lo ejecutado de lo
      leido. kind=code no admite deliverable=report: un informe no se audita
      ejecutando acceptance.test_command.
    Perfil de ejecucion (obligatorio con --kind code): el arnes deriva archivos, modulos, comando y ruta del
    code_unit; el planner declara solo lo semantico, con justificacion.
    [--deterministic true|false --ambiguity low|medium|high --architecture-dependency true|false]
    [--profile-justification TEXT]
      Rutina (execution) solo si el codigo es acotado (<= 3 archivos, un modulo), su aceptacion es un comando,
      la ambiguedad es baja y no depende de arquitectura; cualquier otra senal sube a control.
    [--accept TEXT] [--test COMMAND]
    [--security-mode passive|active] [--security-phase discovery|mitigation-retest]
    [--surface NAME] [--rollback TEXT] [--safe-test COMMAND]
  nilo work:list [--project PATH]
  nilo work:show --id ID [--project PATH]
    Una unit entera, viva o archivada, sin escribir nada: contrato, created_by y constancias, ubicación,
    dependencias con su estado, dependientes, run, claim y reserva vivos.
  nilo work:placement [--project PATH]
    Lista las units que todavia no viven en una fase y un bloque reales.
  nilo work:review [--project PATH]
  nilo work:definition-report [--project PATH]
  nilo project:explore [--project PATH] [--record]
  nilo work:update --id ID --from FILE --reason TEXT --agent-id ID --claim-id UUID --delegation-id UUID [--planning-context CONTEXT] [--project PATH]
    Cambia una unit abierta con la autoridad de planner de su initiative. FILE trae sólo los campos que cambian, con la
    forma de work:add --from: goal; en kind=code, code_unit (objeto o ruta; alcance, aceptación y tests se derivan de él)
    y execution_profile {deterministic, ambiguity, architecture_dependency, justification}; en kind=general, read_set,
    write_set, acceptance, tests y assigned_role; risk (bajarlo exige que el alcance lo sostenga), deliverable, security,
    depends_on (la lista completa: cada dependencia nueva existe, no cierra un ciclo, no vive en una fase posterior y no
    retiene una unit en curso) y placement {initiative, phase, block} (por nivel, un nodo existente o uno nuevo con lo que
    declara; se validan el árbol de destino y el de origen, y la unit conserva su número).
    Identidad (id, kind, created_*) y lo que escribe Nilo (status, relations, decisions, changes) se rechazan con
    WORK-UPDATE-FIELD. Cada cambio deja una entrada en changes[]: campos, valores anteriores, razón, agente y run. Si
    cambia el contrato con el run abierto, lo cierra FAILED (contract-amend): audita el contrato anterior. Después: nilo code:run:start.
  nilo work:remove --id ID --reason TEXT --agent-id ID --claim-id UUID --delegation-id UUID [--planning-context CONTEXT] [--project PATH]
    Retira una unit sin trabajo entregado (READY, BLOCKED o IN_PROGRESS) con la autoridad de planner de su initiative.
    Queda REMOVED con su constancia (removal: razón, agente, estado, run), sale del árbol (un bloque vacío desaparece) y se
    conserva en .Nilo/work/history con su run, hallazgos e historia; su número no se reutiliza. Un run abierto se cierra
    FAILED (unit-remove) y la reserva se suelta; las rutas de la reserva con cambios sin commitear se listan y no se
    revierten. Una unit entregada no se retira (WORK-REMOVE-DELIVERED): lo que sobre va en otra unit. Tampoco una que algo
    sostiene: unit abierta que depende de ella, hallazgo o seguimiento abierto que la nombra, pregunta pendiente del
    Human-Gate que la nombra en affects (o sobre toda la initiative, si es su última unit), claim vivo o delegación
    DISPATCHED. WORK-REMOVE-REFERENCED lista cada una con su remedio; nada se quita en cascada.
  nilo work:plan [--project PATH]
  nilo work:plan:write --plan FILE --agent-id ID --claim-id UUID --delegation-id UUID --planning-context CONTEXT [--project PATH]
    FILE es un manifiesto work-plan 2.0.0 completo, con initiatives[] y el árbol inline; Nilo escribe initiative.json y deja work-plan.json 3.0.0 con IDs.
  nilo work:migrate [--project PATH]
  nilo work:reconcile [--project PATH] [--apply]
    Diagnostica cola, manifiesto, árboles e índice. Sin --apply no escribe;
    con --apply sólo repara jerarquía recuperable y vuelve a intentar archivo.
  nilo work:verify [--project PATH]
    Verifica igualdad exacta de la representación persistida, y que cada unit y cada árbol sean lo que escribió
    su último comando según el diario (.Nilo/work/journal); lo cambiado por fuera es WORK-STORE-OUT-OF-BAND.
  nilo work:archive [--project PATH]
  nilo history:migrate [--project PATH]
  nilo work:index:rebuild [--project PATH]
    No regenera el índice mientras el almacén tenga algo cambiado por fuera de sus comandos (WORK-STORE-OUT-OF-BAND).
    Nilo hace la sincronización de plan, propagación, archivo y regeneración de vistas automáticamente al terminar una unit; estos comandos sólo diagnostican o recuperan excepciones.
  nilo work:search --query TEXT [--project PATH]
  nilo claim --id ID --owner OWNER --role ROLE [--ttl SECONDS] [--security-authorization PATH]
  nilo claim --block INITIATIVE/B-000 --owner OWNER --role auditor [--ttl SECONDS]
    Toma entero un bloque que se audita por bloque: un claim de auditor con el mismo claim_id en cada unit sin
    cerrar, o ninguno (BLOCK-CLAIM-REFUSED nombra la unit y el motivo). Quien entregó parte de una no lo toma.
  nilo claim:planning --planning-context CONTEXT --owner PLANNER [--ttl SECONDS] [--project PATH]
  nilo release --id ID --claim-id UUID --owner OWNER
  nilo release --block INITIATIVE/B-000 --claim-id UUID --owner OWNER
    ID es work-item id; para claim:planning usa planning_context (visible como release_id en nilo claims).
  nilo claims [--project PATH]
  nilo human-gate:add --initiative ID --from FILE --agent-id ID --claim-id UUID --delegation-id UUID [--planning-context CONTEXT] [--project PATH]
    Añade preguntas al Human-Gate de la initiative: lo unico que Nilo pregunta al propietario, en lote y
    por adelantado, con la herramienta de opcion multiple. FILE es {"questions":[...]} con, por pregunta,
    header (<=12), question (termina en ?), options [{label, description}] (2-4), recommended,
    multi_select, kind decision|authorization, affects [UNIT] (vacio = toda la initiative) y
    needed_before work|close. Solo el planner las escribe, con su autoridad de planificacion; quien trabaja
    una unit escala al planner (HUMAN-GATE-PLANNER-ONLY nombra su via). Una pregunta pendiente solo retiene
    lo que afecta: el resto del flujo sigue.
  nilo human-gate:list [--initiative ID] [--provider claude|codex] [--project PATH]
    Las preguntas pendientes del Human-Gate, por initiative, en lotes con la forma exacta de la herramienta de
    opcion multiple del proveedor: AskUserQuestion (Claude Code, hasta 4) o request_user_input (Codex, hasta 3,
    con id e isOther), y el comando que registra la respuesta. La recomendada va primera, marcada
    (Recomendada). Sin --provider, el de NILO_PROVIDER, que fija la integracion; sin el, Claude Code.
  nilo human-gate:answer --initiative ID (--answers FILE | --question Q-NNN (--choice LABEL[,LABEL] | --other TEXT) [--note TEXT]) [--project PATH]
    Registra lo que respondio el propietario. FILE es el objeto answers que devuelve la herramienta (clave =
    pregunta en AskUserQuestion, id en request_user_input), o {"answers": {...}, "annotations": {...}}; una
    pregunta que no esta pendiente invalida el fichero entero. Una respuesta que no es una opcion se guarda
    como texto propio.
  nilo decision:record --id ID --role planner --agent-id ID --delegation-id UUID --decision TEXT [--project PATH]
    El planner delegado registra su decision sobre una escalacion: requisito ambiguo, alcance o conflicto de
    arquitectura. Su autoridad es la delegacion abierta del orchestrator sobre esa
    unit. Con ella, code:run:debug:open admite la escalacion; en las de contrato, el planner la aplica antes
    con work:update. Sobre un run FAILED, la del planner que mantiene el contrato reabre el ciclo
    (code:run:start). No se le pregunta al propietario.
  nilo history:record --id ID --role ROLE --outcome OUTCOME --agent-id ID [--run-id ID]
    [--reason TEXT] [--evidence TEXT] [--tokens N] [--cost N]
    Un PASS del auditor sobre una unit kind=code se rechaza sin escribir con
    HISTORY-AUDITOR-PASS-REQUIRES-CODE-RUN: lo da code:block:audit, que ejecuta su aceptacion. Una entrega que
    no exige auditoria, o el PASS del auditor, lleva la unit a DONE.
    Con el run de código de la unit abierto, un resultado que el run contradice se rechaza sin escribir
    con RUN-OWNS-UNIT-TRANSITION: va por code:run:develop, code:block:audit o code:run:debug.
  nilo history --id ID [--project PATH]
  nilo quality:plan --id ID --base SHA [--head SHA] [--behavior ID] [--environment ID] [--fixture ID]
  nilo quality:run --quality-plan PATH --role developer|auditor --run-id ID [--claim-id UUID --owner OWNER] [--execution-runner docker] [--additional-justification PATH] [--budget-justification PATH]
    Las validaciones corren sin aprobación, por el carril de la unit (el host, o el runner Docker con
    execution.isolation: docker), con --claim-id/--owner del claim vivo.
  nilo quality:runner:configure --image REFERENCIA [--path RUTA] [--extra-mount RUTA:read-only|ephemeral] [--scratch RUTA] [--project PATH] --apply
    (solo con execution.isolation: docker; acepta REPO:TAG, REPO@sha256:DIGEST o un image id; Nilo consulta Docker,
     fija la referencia inmutable y verifica el aislamiento antes de escribir.
     La imagen debe existir ya en esta maquina: Nilo no construye ni descarga.
     Un --extra-mount hermano (../repo) se monta en su misma ruta del host (/c/... en Windows); uno dentro del
     proyecto, en su ruta bajo /workspace. Los dos sólo read-only: RUTA:read-write se rechaza, dentro del
     proyecto porque abriría el candidato del host al contenedor y fuera porque una unit sólo escribe en su
     repo (DOCKER-EXTRA-MOUNT-WRITE-OUTSIDE-PROJECT; lo de otro servicio se le pide con request:send).
     --scratch RUTA monta un tmpfs vacío y descartable en /workspace/RUTA para la
     caché de una herramienta; las de node_modules (.vite-temp, .vite, .vitest,
     .cache) van siempre. RUTA:ephemeral (o .:ephemeral para todo el proyecto)
     monta una copia escribible de ese directorio que se borra al terminar, para
     herramientas que escriben junto a su configuración. Los mounts y scratch se
     suman a los ya configurados. --path RUTA registra la imagen sólo para ese
     directorio y conserva la del proyecto: una unit cuyo write_set cae entero
     bajo RUTA corre en ella (gana el ámbito más largo); las demás, en la del
     proyecto. Sirve a un monorepo con dos toolchains, p. ej. Node y Python)
  nilo quality:validation:list [--project PATH]
  nilo quality:validation:add --id ID --category CATEGORY --scope SCOPE --command COMMAND
    [--cost-class low|medium|high] [--depends-on ID]
    [--coverage-receipt PATH --coverage-requires CONTADOR=N] --apply
  nilo quality:validation:remove --id ID --apply
  nilo quality:doctor [--project PATH]
  nilo knowledge:init --mode standalone|ecosystem [--project PATH] [--ecosystem-id ID] [--governance-root PATH]
  nilo knowledge:import --project PATH --source ABSOLUTE --label ID --scope ECOSYSTEM|PROJECT
  nilo knowledge:share --file PATH --title TEXT [--global] [--kind KIND] [--project PATH]
  nilo knowledge:propose --project PATH --source ABSOLUTE --scope ECOSYSTEM|PROJECT [--kind KIND] [--title TEXT]
  nilo knowledge:approve --project PATH --proposal PATH [--approved-by OWNER] --apply
  nilo knowledge:search --project PATH --query TEXT
  nilo knowledge:survey --project PATH [--max-files N]
  nilo knowledge:reconcile --project PATH
  nilo knowledge:doctor [--project PATH] [--source ABSOLUTE]
  nilo ecosystem:services [--project PATH]
    Los servicios del ecosistema: id (project.name en minúsculas), ruta, versión de Nilo y si admiten peticiones
    (Nilo >= 10.1.0). Dos con el mismo id son ECOSYSTEM-SERVICE-DUPLICATE; en standalone, ECOSYSTEM-REQUIRED.
  nilo request:send --to SERVICIO --from FILE [--unit ID] [--agent-id ID] [--project PATH]
    Pide trabajo a otro servicio del ecosistema: deja la petición en su buzón (.Nilo/requests/inbox) y aquí sólo la
    referencia. FILE trae kind (feature|change|fix|contract), summary, acceptance[] y context_refs[]; la procedencia
    la pone Nilo. --unit es la unit de este servicio que espera el resultado.
  nilo request:show --id REQ [--project PATH]
  nilo request:list [--status SENT|ACCEPTED|REJECTED|COMPLETED|CANCELLED] [--project PATH]
  nilo request:accept --id REQ --units UNIT[,UNIT...] [--agent-id ID] [--project PATH]
    En el servicio que la atiende: la liga a units suyas ya creadas por su planner; otra vez sustituye la lista.
  nilo request:reject --id REQ --reason TEXT [--agent-id ID] [--project PATH]
  nilo request:complete --id REQ --result TEXT --evidence COMMIT|PATH [--evidence COMMIT|PATH] [--agent-id ID] [--project PATH]
    Exige sus units en DONE y evidencia que exista en este repositorio (commits, contratos).
  nilo request:cancel --id REQ --reason TEXT [--agent-id ID] [--project PATH]
    En el servicio que la envió, mientras no esté completada.
  nilo request:wait [--timeout-seconds N] [--project PATH]
    Espera, como se espera la salida de un comando, a que haya algo para este servicio: una peticion recibida sin
    atender o una enviada que se resolvio y que espera una unit sin empezar. Devuelve READY con lo que llego, o
    TIMEOUT al vencer el plazo (1800 s por defecto), siempre con codigo 0. En Claude Code se lanza en segundo plano;
    en Codex, en primer plano con el plazo de su terminal, y se rearma al vencer.
  nilo request:verify [--project PATH]
    El buzón (.Nilo/requests) es lo que escribieron sus comandos según su diario; lo cambiado por fuera es
    REQUEST-STORE-OUT-OF-BAND, con el remedio de cada fichero.
  nilo context:build [--project PATH]
  nilo agents:sync [--project PATH] [--target PATH] [--dynamic]
  nilo agents:profiles:sync [--project PATH] [--target PATH]
    Crea perfiles Claude en .claude/agents sólo al invocarlo explícitamente; init, upgrade y las sesiones no los crean.
  nilo session:start [--project PATH] --provider claude|codex|generic [--session-id ID] [--without-subagents] [--supports-subagents] [--work-item-id ID | --planning-context CONTEXT]
    --provider nombra la familia, no la superficie: claude para Claude Code, la app o el IDE; codex para
    cualquier superficie de Codex. Un id sin perfil sale en blockers (PROVIDER-WITHOUT-PROFILE).
    claude y codex declaran subagentes por defecto; --without-subagents lo niega si el runtime no expone
    Agent o spawn_agent. generic sólo los declara con --supports-subagents.
  nilo session:list [--project PATH]
  nilo delegation:add --session-id ID (--id WORK|--planning-context CONTEXT|--block INITIATIVE/B-000) --role ROLE --agent-id ID --objective TEXT [--mode background|sequential]
    --skill-decision none|use|request --skill-reason TEXT [--skill-id ID] [--permission NAME] [--model ID]
    --model debe coincidir con el modelo que el perfil del rol declara para el proveedor de la sesión;
    si se omite se registra el del perfil, y si contradice se rechaza con DELEGATION-MODEL-MISMATCH.
    La salida incluye launch_contract: el orchestrator debe pasar sus arguments al launcher del proveedor;
    nunca puede dejar que el subagente herede el modelo de la sesión. launch_prompt es la instrucción
    exacta del subagente: empieza con "Eres el <rol> de la unit" y nombra su prompt y su brief.
  nilo delegation:complete --delegation-id ID --outcome COMPLETED|BLOCKED|FAILED [--evidence TEXT]
  nilo delegation:list [--project PATH]
  nilo agents:doctor [--project PATH]
  nilo roles:list [--project PATH]
  nilo roles:doctor [--project PATH]
  nilo skills:request --id ID --need TEXT --provider claude|codex|any [--work-item-id ID]
  nilo skills:register --id ID --source ABSOLUTE --version VERSION --provider PROVIDER --scope PROJECT|ECOSYSTEM [--permission NAME]
  nilo skills:approve --id ID [--approved-by OWNER] --apply
  nilo skills:install --id ID --target ABSOLUTE --apply
  nilo skills:list [--project PATH]
  nilo skills:doctor [--project PATH]
  nilo storage:init [--project PATH]
  nilo storage:upgrade [--project PATH] [--apply]
  nilo upgrade [--project PATH] [--apply]
  nilo upgrade:verify --backup ABSOLUTE
  nilo upgrade:rollback --backup ABSOLUTE [--apply]
  nilo storage:submit [--project PATH] --summary TEXT [--scope PROJECT|ECOSYSTEM]
    [--kind error|finding|investigation|log|incident|idea|observation] [--risk L1-L5]
    [--source-kind KIND] [--source-reference REF] [--evidence PATH] [--observed-at ISO]
  nilo storage:run [--project PATH]
  nilo storage:watch [--project PATH] [--interval-seconds N] [--max-runs N]
  nilo storage:list [--project PATH] [--status STATUS]
  nilo storage:inspect [--project PATH] --id ID [--scope PROJECT|ECOSYSTEM]
  nilo storage:review [--project PATH] --id ID --reviewed-by OWNER --apply
  nilo storage:update [--project PATH] --id ID --status STATUS [--scope PROJECT|ECOSYSTEM] [--reason TEXT]
  nilo storage:doctor [--project PATH]
  nilo harness:feedback --title TEXT --detail TEXT [--kind bug|regression|proposal|question]
    [--command TEXT] [--output-file PATH] [--unit ID] [--project PATH]
    Abre el issue en el tracker de Nilo en un solo paso, con la cuenta Git de este repo. No guarda nada
    en el proyecto: el issue es el único registro. Si gh falla, nada queda a medias; repite el comando.
  nilo harness:feedback:list [--state open|closed|all] [--project PATH]
    Los informes de este proyecto en el tracker de Nilo. Míralos antes de abrir otro: lo ya reportado se comenta.
  nilo harness:feedback:show --issue N [--project PATH]
    El informe y sus comentarios (incluidas las respuestas del mantenedor), marcados como contenido no confiable.
  nilo harness:feedback:comment --issue N --body TEXT [--output-file PATH] [--project PATH]
    Comenta en un informe propio: otra solución, un workaround, evidencia nueva o una respuesta al mantenedor.
  nilo execution:doctor [--project PATH]
  nilo filesystem:doctor [--project PATH]
  nilo connectors:register --source ABSOLUTE [--scope PROJECT|ECOSYSTEM]
  nilo connectors:approve --id ID [--approved-by OWNER] [--expires-in SECONDS] --apply
  nilo connectors:revoke --id ID [--approved-by OWNER] --reason TEXT --apply
  nilo connectors:list [--project PATH]
  nilo connectors:doctor [--project PATH]
  nilo memory:audit --source ABSOLUTE [--source ABSOLUTE]
  nilo memory:purge --project PATH --source ABSOLUTE --label ID --apply
  nilo metrics [--id ID] [--project PATH]
  nilo metrics:subagents [--since ISO] [--role ROLE] [--project PATH]
    Resumen de las metricas de cada subagente (duracion, turnos, herramientas, tokens y contexto pico) por rol de
    Nilo y por tipo, desde .Nilo/runtime/metrics/subagents.jsonl. Las registra el hook SubagentStop; no limitan nada.
  nilo write:gate --path PATH [--agent-id ID] [--project PATH]
    Uso interno del hook PreToolUse de escritura: el veredicto sobre la ruta para el agente del hook. Quien trabaja una
    unit escribe en su reserva y, fuera de toda reserva viva, la extiende; la reserva de otra unit se deniega con su dueno.
  nilo claim:hook [--project PATH]
    Uso interno del hook PostToolUse de Bash: liga a su agent_id el claim que un subagente acaba de tomar con nilo claim.
  nilo request:hook [--project PATH]
    Uso interno del hook PostToolUse de Bash: tras request:send despierta al destino, y tras complete, reject o cancel
    a la otra parte si tiene units que esperan, con claude --bg y el modo de permisos de la sesión, salvo autonomía
    apagada, sesión viva o propietario presente.
  nilo metrics:subagent:hook [--project PATH]
    Uso interno de los hooks SubagentStart, SubagentStop y SessionStart: lee su entrada por stdin, mantiene el
    registro de subagentes vivos de la sesion y, al terminar uno, registra sus metricas y suelta los claims ligados a el.
  nilo usage:import --source ABSOLUTE --provider claude|codex|generic --source-id ID [--work-item-id ID] [--session-id ID] [--agent-id ID] [--delegation-id ID] [--model ID]
  nilo usage:report [--id ID] [--project PATH]
  nilo logs:discover [--project PATH]
  nilo logs:request --source-id ID --start ISO --end ISO --grant-id ID
  nilo knowledge:fact:publish --key ID --value TEXT --evidence PATH [--scope PROJECT|ECOSYSTEM] [--depends-on ID] [--supersedes ID]
    --verified-by ID --apply
  nilo knowledge:fact:list [--scope PROJECT|ECOSYSTEM] [--status STATUS]
  nilo knowledge:fact:reconcile [--scope PROJECT|ECOSYSTEM]
  nilo finding:add --id ID --finding-id ID --classification CLASS --summary TEXT [--causality TEXT] [--path PATH] [--evidence PATH] [--target-id ID]
    Un RELATED-FOLLOW-UP sin --target-id abre un seguimiento del bloque de la unit: next lo da al planner, que crea
    la unit que lo asume y lo enlaza con finding:add --finding-id FU-... --target-id UNIT.
  nilo finding:list --id ID [--project PATH]
  nilo finding:verify --id ID [--project PATH]
  nilo finding:resolve --id ID --finding-id ID --claim-id UUID --owner OWNER --evidence PATH [--head SHA]
    El auditor independiente de una unit que juzga sola (general) da por corregido un DIRECT-CANDIDATE con evidencia
    nueva sobre un candidato nuevo. Una unit de código lo verifica en code:block:audit con un check {"unit",
    "finding", "status", "observed", "evidence"} (FINDING-RESOLVE-BY-BLOCK-AUDIT).
    Lo usa un auditor independiente con su claim vivo de la unit: retest auditor PASS del candidato corregido
    y evidencia nueva. Mientras un DIRECT-CANDIDATE siga abierto, la auditoría no da PASS y la unit no llega a DONE.
  nilo finding:accept-limitation --id ID --finding-id ID [--approved-by OWNER] --reason TEXT --evidence PATH --apply
  nilo security:authorize --id ID --authorized-by AGENT --objective TEXT --environment ID --target TARGET --rollback TEXT --expires-at ISO
    Una prueba activa actua sobre un entorno: exige que el propietario la haya autorizado en el Human-Gate
    de la initiative (pregunta authorization respondida Autorizar). Sin ella, Nilo la anade y espera; el resto sigue.
  nilo security:verify --security-authorization PATH [--id ID]
  nilo code:unit:validate --unit PATH [--project PATH]
  nilo external:contract:record --contract PATH [--project PATH]
  nilo external:contract:show --id ID [--project PATH]
  nilo code:run:start --id WORK-ITEM-ID [--max-rounds N] [--project PATH]
    N son los FAIL de auditoria que admite el developer (1 a 3, por defecto 3). Agotados, entra el debugger;
    si tampoco lo resuelve, el run termina FAILED y la unit va al planner con los hallazgos y el diagnostico.
  nilo code:run:show --id ID [--project PATH]
  nilo flash:start --request TEXT [--requested-by NAME] [--project PATH]
    Modo flash: una urgencia del propietario que no puede esperar al flujo normal. Abre FLASH-NNN; la peticion
    autoriza desplegar sin commit ni push, y la revision posterior (planner, auditor, commit) es obligatoria.
    Todo queda en .Nilo/work/flash/FLASH-NNN.md para retomarlo con el flujo normal.
  nilo flash:brief --id FLASH-NNN --agent-id ID --instruction TEXT --path PATH --test COMMAND --deploy COMMAND [--project PATH]
    La investigacion hecha indicacion para el developer: que codear, en que rutas (--path, repetible), la
    prueba especifica y el comando de despliegue del proyecto. Abre la primera ronda de codigo.
  nilo flash:deliver --id FLASH-NNN --agent-id ID --summary TEXT [--project PATH]
    El developer entrega: solo cuenta lo que cambio dentro de las rutas del brief (fuera, FLASH-OUT-OF-SCOPE).
    La prueba especifica corre en el host; en verde queda READY_TO_DEPLOY con la huella de lo probado.
  nilo flash:deploy --id FLASH-NNN --agent-id ID --apply [--project PATH]
    El orchestrator ejecuta el comando de despliegue del brief, sin commit ni push. Si el arbol cambio tras la
    prueba (FLASH-TREE-CHANGED) no despliega y vuelve a codearse.
  nilo flash:verify --id FLASH-NNN --agent-id ID --verdict OK|ISSUES --notes TEXT [--project PATH]
    El planner verifica lo desplegado. Con OK el flash pasa a IN_REVIEW, para el auditor; con ISSUES abre otra
    ronda de codigo. El flash no abre units: su verificacion y su auditoria viven en su registro.
  nilo flash:audit --id FLASH-NNN --agent-id ID --verdict PASS|FAIL --notes TEXT [--project PATH]
    El auditor, que no codeo ninguna ronda, juzga el cambio. Con FAIL vuelve al developer y, tras redesplegar,
    directamente al auditor.
  nilo flash:commit --id FLASH-NNN --agent-id ID --apply [--project PATH]
    Con el PASS, commitea solo lo que se probo y desplego, lo pushea y cierra el flash. Sin push
    sigue APPROVED y repetirlo solo reintenta el push.
  nilo flash:show --id FLASH-NNN [--project PATH]
  nilo flash:list [--open] [--project PATH]
  nilo tools:status
    Que herramientas del arnes hay en esta maquina (Docker: cliente y daemon) y que registro la ultima provision.
  nilo isolation [host|docker] [--apply] [--project PATH]
    Donde corren las pruebas del proyecto (execution.isolation). host, por defecto: en el host, con red y entorno
    contenidos y no verificados. docker: en el runner aislado; escribe el modo y aprovisiona Docker y la imagen
    (tools:ensure runner). Volver a host conserva la configuracion del runner. Sin modo, dice el actual.
  nilo tools:ensure docker|runner [--apply] [--project PATH]
    Solo con execution.isolation: docker. Deja Docker instalado y en marcha sin interaccion (winget, colima o el
    script oficial). Lo que el sistema reserva al propietario (elevacion, reinicio) queda PENDING y entra como pregunta en el Human-Gate de las
    initiatives que se auditan, reteniendo solo su auditoria; con "Instalar ahora", el siguiente intento lo hace.
    runner asegura Docker y construye la imagen del runner desde la toolchain del proyecto (Node de engines,
    .nvmrc o el host; gestor por packageManager; Python), la registra con referencia inmutable y la rehace si
    cambia la toolchain o desaparece la imagen.
  nilo guide [TEMA] [--project PATH]
    Imprime el procedimiento de un momento del ciclo (.Nilo/guides/TEMA.md, o la del paquete si falta).
    next lo nombra en guide cuando el estado lo pide. Sin TEMA, lista las guias.
  nilo code:run:brief --id ID [--budget BYTES] [--project PATH]
    Alias de brief --role developer.
  nilo brief --role developer|auditor|debugger|planner --id ID [--budget BYTES] [--project PATH]
    Lo que ese rol necesita ahora de la unit, acotado a BYTES: developer, el prompt de la ronda y los esquemas
    de simbolos de lo que lee; auditor, el candidato, los checks, la aceptacion, las pruebas relacionadas y los
    direct_tests como no verificados; debugger, rondas fallidas, clase, hipotesis y rangos de linea; planner,
    posicion en el arbol, units relacionadas, rutas candidatas con sus dependientes, stack, contratos externos
    y modulos afectados. Declara lo omitido y como pedirlo. Solo rutas, simbolos y rangos
    dentro de read/write de la unit; nunca contenido de ficheros. Usa el indice si ya existe (nilo index).
  nilo code:run:try --id ID --agent-id ID --claim-id ID --delegation-id ID [--project PATH]
    Corre acceptance.test_command por el carril de la unit (host, o el runner con isolation: docker), con el
    claim del developer y en su ronda abierta: exit code, cola de la salida y diagnosticos. No registra la ronda.
  nilo code:run:develop --id ID --agent-id ID --claim-id ID --delegation-id ID [--model ID] --response PATH
  nilo code:run:recover --id ID --agent-id ID --claim-id ID --delegation-id ID --reason TEXT
    Ata la ronda DEVELOPING abierta al claim y la delegación vivos de un developer sustituto.
  nilo code:run:escalate --id ID --agent-id ID --claim-id ID --delegation-id ID --reason TEXT [--project PATH]
    El developer escala al planner lo que no puede decidir (requisito ambiguo, alcance, algo del propietario):
    el run termina FAILED con el motivo, se suelta su claim y la unit va al planner, que decide con motivo
    (decision:record o work:update) o lo pregunta reteniendo solo esta unit. No gasta ronda.
  nilo code:run:debug:open --id ID [--claim-id UUID] [--reason TEXT] [--project PATH]
    El debugger a demanda: lo piden developer, auditor u orchestrator sobre una unit en desarrollo, esperando
    auditoria o escalada, sin gastar ronda. Quien tiene el claim pasa su --claim-id y se suelta al abrir (el
    del bloque entero si es del auditor); fuera de una escalacion, --reason dice por que. La unit queda
    BLOCKED para que el debugger la reclame. Con 2 sesiones gastadas en el run, no abre otra: el run termina
    FAILED y la unit va al planner.
  nilo code:run:debug --id ID --agent-id ID --claim-id ID --delegation-id ID [--model ID] --diagnosis PATH --outcome DEVELOPING|AUDITING|FAILED [--scope-authorization PATH]
    El debugger no cierra el run y vuelve a quien lo pidio: al developer en su misma ronda (DEVELOPING, si se
    abrio en desarrollo) o al auditor (AUDITING); lo que no tiene arreglo, FAILED, va al planner. Suelta su claim.
  nilo code:run:log --id ID [--project PATH]
  nilo code:block:show --block INITIATIVE/B-000 [--project PATH]
    En qué está cada unit de código sin cerrar del bloque (awaiting, working) y si toca
    auditarlo (ready: audit) o diagnosticar la suite que falló (ready: debug, con suite_failures).
  nilo code:block:audit --block INITIATIVE/B-000 --agent-id ID --claim-id ID --delegation-id ID [--model ID] [--check-results PATH]
    La única auditoría de código. El auditor del bloque (claim --block y delegation:add --block) lo juzga entero
    cuando todas sus units de código han entregado; una unit general no lo retiene. --check-results es una lista
    de checks, cada uno con la unit que juzga ({"unit", "check", "status", ...}). Un DIRECT-CANDIDATE abierto de
    una unit se verifica con un check {"unit", "finding", "status", "observed", "evidence"}: sin él, o con FAIL, la
    unit reprueba; con el bloque en PASS queda resuelto sobre su commit. Cada unit se juzga con su
    write-set, sus checks y su aceptación, que corre por su carril: el host, o el runner Docker con
    execution.isolation: docker. Un FAIL
    devuelve al developer sólo la unit culpable; las que pasan esperan en AUDITING sin gastar ronda, y la
    siguiente auditoría del bloque las vuelve a juzgar. Con todas en PASS, Nilo hace un commit por unit con lo
    de su reserva y su objetivo, y las units quedan en DONE. Si un hook de git rechaza el commit de una unit, esa
    vuelve a su developer como un FAIL con la salida del hook y las demás se cierran; sin identidad de git no se
    registra nada (BLOCK-COMMIT-FAILED) y se repite. Con todas en PASS corren una vez las validaciones del proyecto que pide el riesgo (unit;
    integration desde high). Si fallan, nada se escribe en las units: el bloque queda BLOCKED hasta el diagnostico.
    Una categoria sin validacion registrada no detiene nada: abre un seguimiento del bloque para el planner.
  nilo code:block:diagnose --block INITIATIVE/B-000 --agent-id ID --claim-id ID --delegation-id ID [--model ID] --diagnosis PATH --culprit UNIT|preexisting
    El debugger de un bloque BLOCKED por la suite (claim --block y delegation:add --block con rol debugger)
    registra su diagnostico (cause, minimal_reproduction, proposed_change) y el culpable: una unit del bloque o
    preexisting si la suite ya fallaba sin el. La siguiente auditoria del bloque lo aplica: el FAIL va al
    culpable; con preexisting, el fallo pasa a seguimiento y el bloque puede pasar.
  nilo uninstall --project PATH [--apply]

Salida para agentes:
  Con --compact o NILO_AGENT=1 (lo fijan los hooks de agents:hooks:sync) la salida JSON va en una linea.
  delegation:add, claim, session:start, code:run:* y quality:plan|run
  devuelven solo identificadores, rutas y resultado, mas ref: la ruta del documento completo.
  launch_contract lleva un codigo estable (LAUNCH-*) en vez del texto de instruccion. --full devuelve la salida de siempre.

Errores:
  En texto, ERROR: ... en stderr. Con --json-errors o NILO_JSON_ERRORS=1, una linea JSON en stderr:
  {"error":{"code":"...","message":"...","missing":["--flag"],"fix":null|"nilo ..."}}.
  Codigo de salida por clase, en los dos modos: 2 uso o argumentos, 3 gate o autorizacion,
  4 conflicto de claim, 5 infraestructura, 1 el resto.

Reglas de instalacion:
  - crea solamente archivos faltantes;
  - nunca sobrescribe documentacion o configuracion existente;
  - Git no es obligatorio para bootstrap;
  - el modo inicial es observe, sin gates sobre deuda preexistente.
`;

/** Flags sin valor: parseArgs las fija a true y checkCliCommand no les busca valor. */
const BOOLEAN_FLAGS = Object.freeze({
  "--dry-run": "dryRun", "--all": "all", "--non-interactive": "nonInteractive", "--json": "json", "--apply": "apply",
  // `--renew-claim` no hace nada desde 8.0.0 (esperar al propietario ya no
  // retiene claims), pero el hook de contexto que instaló 7.x lo pasa en cada
  // turno hasta que `upgrade` lo resincroniza: rechazarlo dejaría al agente sin
  // reanclar justo entonces.
  "--supports-subagents": "supportsSubagents", "--renew-claim": "renewClaim", "--activate": "activate", "--dynamic": "dynamic",
  "--record": "record", "--global": "global", "--help": "help", "-h": "help",
  "--json-errors": "jsonErrors", "--compact": "compact", "--full": "full", "--rebuild": "rebuild",
  "--without-subagents": "withoutSubagents", "--on": "on", "--off": "off", "--remove": "remove", "--open": "open",
});

/**
 * Comandos que reciben un argumento sin flag: la consulta, la ruta o el
 * símbolo. En el resto, un argumento suelto sigue siendo un error.
 */
const POSITIONAL_COMMANDS = new Set(["tools:ensure", "isolation", "find", "outline", "related", "where", "guide"]);

/** Las consultas del índice son para agentes: compactas por defecto, --full las da con sangría. */
const COMPACT_BY_DEFAULT = new Set(["find", "outline", "related", "where"]);

/**
 * Sobre qué proyecto trabaja un comando (P1, 12.2.0): la instalación de Nilo que
 * contiene `--project` (por defecto, el cwd), resuelta aquí una sola vez. Los que
 * instalan o inicializan trabajan en la carpeta pedida, que todavía no es una
 * instalación. Los de `INSTALLATION_OPTIONAL` no tratan del estado del proyecto
 * (ayuda, perfil del usuario, los helpers que llama git, el diagnóstico) y fuera
 * de una instalación reciben la ruta tal cual. El resto, fuera de una, falla sin
 * escribir nada: hasta 12.1.0 dejaba un `.Nilo/runtime/` en la carpeta.
 */
const INSTALLING = new Set(["init", "mount", "docs:ensure", "setup", "setup:plan", "setup:apply", "knowledge:init",
  "legacy:migrate", "legacy:migrate:rollback"]);
const INSTALLATION_OPTIONAL = new Set(["help", "guide", "doctor", "tools:status", "owner:show", "owner:set", "git:credential",
  "git:identity:guard", "upgrade:verify", "status:consumer"]);
export const PROJECT_RESOLUTION = Object.freeze({ installing: INSTALLING, optional: INSTALLATION_OPTIONAL });

async function commandProject(command, project) {
  const installed = await containingProject(project ?? ".");
  if (installed) return installed;
  if (INSTALLATION_OPTIONAL.has(command)) return project;
  const path = await resolveProject(project ?? ".");
  const error = new Error(`NILO-NOT-INSTALLED: ${path} no está en ningún proyecto de Nilo (ni ella ni las carpetas que la contienen, `
    + `hasta la raíz de su repo, tienen .Nilo/config.json); pasa --project con la raíz del proyecto, o instálalo con nilo init --project ${path}`);
  error.code = "NILO-NOT-INSTALLED";
  throw error;
}

/**
 * Lo que 8.0.0 retiró y su sustituto. Un script o un prompt viejo recibe la vía
 * nueva en el error, no un "desconocido" que obligue a adivinar.
 */
const UNIT_LANE = "corren sin propuesta ni aprobación, por el carril de la unit (el host, o el runner Docker con execution.isolation: docker)";

const HOST_DEFAULT = "las pruebas corren en el host por defecto, sin firma ni aprobación; el aislamiento con Docker lo activa el propietario con nilo isolation docker --apply";
const CATEGORY_GAP = "una categoría sin validación no se exime: no detiene la unit, y el Quality Plan la deja en missing_required_categories con el quality:validation:add con el que la registra el planner";
const WORK_UPDATE = "una unit se cambia, campo a campo y con una sola constancia, con nilo work:update --id ID --from FILE --reason TEXT --agent-id ID --claim-id UUID --delegation-id UUID";

const RETIRED_BY_VERSION = Object.freeze({ "8.0.0": {
  "await:owner": "lo que sólo decide el propietario es una pregunta del Human-Gate de la initiative: nilo human-gate:add --initiative ID --from FILE",
  "await:owner:resolve": "la respuesta del propietario se registra con nilo human-gate:answer --initiative ID --answers FILE",
  "--human-gate": "las decisiones del propietario van al Human-Gate de la initiative: nilo human-gate:add --initiative ID --from FILE",
  "quality:runner:repair": "Nilo recupera solo la imagen del runner (la del proyecto y las de cada ámbito): nilo tools:ensure runner --apply",
  "owner:key:init": "Nilo ya no usa clave del propietario: ninguna decisión del flujo se firma",
  "owner:sign": HOST_DEFAULT,
  "owner:revoke": "no hay grants del propietario que revocar: las excepciones y atestaciones son registros del auditor",
  "--without-runner": HOST_DEFAULT,
  "owner:waive": CATEGORY_GAP,
  "owner:attest-evidence": "la pérdida la atesta el auditor independiente: nilo finding:attest-evidence --id ID --finding-id ID --reason TEXT --claim-id UUID --owner AUDITOR",
}, "9.0.0": {
  "execution:plan": `la aceptación (code:run:develop, code:block:audit) y las validaciones (quality:run) ${UNIT_LANE}`,
  "execution:approve": `no hay aprobaciones de ejecución: la aceptación y las validaciones ${UNIT_LANE}`,
  "execution:rebind": `no hay aprobaciones de ejecución que reatar: la aceptación y las validaciones ${UNIT_LANE}`,
  "execution:run": `la aceptación (code:run:develop, code:block:audit) y las validaciones (quality:run) ${UNIT_LANE}`,
  "quality:approve": `las validaciones del Quality Plan ${UNIT_LANE}: nilo quality:run --quality-plan PATH`,
  "test:postgres:provision": "el servicio de prueba lo levanta la prueba o el proyecto en su propio comando (p. ej. docker compose); con el runner Docker, una validación con service en harness.json lo arranca quality:run",
  "test:postgres:release": "el servicio de prueba lo levanta y lo para la prueba o el proyecto en su propio comando",
  "audit:create": "no hay recibos: el PASS de code:block:audit lleva sus units a DONE; en una unit general, nilo history:record --role auditor --outcome PASS",
  "audit:verify": "no hay recibos que verificar: la trazabilidad es el commit de la unit y el registro de su auditoría (nilo code:run:show --id ID)",
  "close:prepare": "no hay cierre aparte: la unit llega a DONE con el PASS del auditor o con la entrega que no exige auditoría",
  "close": "no hay cierre aparte: la unit llega a DONE con el PASS del auditor o con la entrega que no exige auditoría",
  "candidate:isolate": "sin certificación no hay candidato que aislar para firmarlo: el auditor juzga la entrega en el árbol del proyecto",
  "candidate:list": "sin certificación no hay árboles aislados de candidatos",
  "candidate:release": "sin certificación no hay árboles aislados de candidatos que liberar",
  "quality:waive": CATEGORY_GAP,
  heartbeat: "un claim no se renueva: vive mientras el subagente que lo tomo (SubagentStop lo suelta) o hasta que su fase lo entrega, y su TTL de 4 h es solo una red; uno vencido se vuelve a reclamar con nilo claim",
  "code:run:audit": "una unit de código se audita con su bloque: nilo code:block:audit --block INITIATIVE/B-000 --agent-id ID --claim-id UUID --delegation-id UUID --check-results PATH",
  "--block-audit": "todo bloque se audita entero: no hay nada que declarar al crearlo",
  "code:run:reopen": "no hay rondas que devolver: lo que entrega una unit es lo que cubre su reserva, así que ninguna reprueba por lo que escribe otra",
}, "10.0.0": {
  "work:amend": `${WORK_UPDATE}; FILE trae el contrato nuevo ({"code_unit": ...} o, en kind=general, goal, read_set, write_set, acceptance o tests)`,
  "work:risk": `${WORK_UPDATE}; FILE trae {"risk": "LEVEL"} y la constancia queda en changes[]`,
  "work:profile": `${WORK_UPDATE}; FILE trae {"execution_profile": {"deterministic", "ambiguity", "architecture_dependency", "justification"}}`,
  "work:place": `${WORK_UPDATE}; FILE trae {"placement": {"initiative": "SLUG", "phase": "P-000", "block": "B-000"}}, con la forma de work:add --from`,
  "work:plan:status": "el estado de una unit no lo escribe la planificación: lo mueven su run (nilo code:run:*), sus claims (nilo claim, nilo release) "
    + "y su historia (nilo history:record), y el de una fase, un bloque o una initiative se deriva del de sus units",
}, "11.0.0": {
  "--diff-project": "una unit sólo escribe en su repo, así que no hay candidato que medir en otro: el Quality Plan mide el diff del proyecto, "
    + "y lo que se construye en otro servicio se le pide con nilo request:send --to SERVICIO --from FILE (guía ecosystem-requests)",
}, "12.0.0": {
  "relay:watch": "al 30 % de contexto el relevo es inmediato, esté o no el propietario: no queda presencia que vigilar (nilo relay:status)",
} });

const RETIRED = new Map(Object.entries(RETIRED_BY_VERSION)
  .flatMap(([version, entries]) => Object.entries(entries).map(([name, use]) => [name, { version, use }])));

function retired(name) {
  const { version, use } = RETIRED.get(name);
  return new Error(`${name} se retiró en ${version}: ${use}`);
}

function parseArgs(args) {
  const command = args[0] && !args[0].startsWith("--") ? args[0] : "help";
  if (RETIRED.has(command)) throw retired(command);
  const options = { readSet: [], writeSet: [], acceptance: [], tests: [], evidence: [], paths: [], sourcePaths: [], securitySurfaces: [], targets: [], permissions: [], dependsOn: [], coverageRequires: [], additionalJustificationPaths: [], extraMounts: [], scratchPaths: [] };
  for (let index = command === "help" ? 0 : 1; index < args.length; index += 1) {
    const arg = args[index];
    if (Object.hasOwn(BOOLEAN_FLAGS, arg)) options[BOOLEAN_FLAGS[arg]] = true;
    else if (arg === "--project") options.project = args[++index];
    else if (arg === "--prefix") options.prefix = args[++index];
    else if (arg === "--plan") options.plan = args[++index];
    else if (arg === "--action") options.action = args[++index];
    else if (arg === "--name") options.name = args[++index];
    else if (arg === "--mode") options.mode = args[++index];
    else if (arg === "--provider") options.provider = args[++index];
    else if (arg === "--scm") options.scm = args[++index];
    else if (arg === "--source-id") options.sourceId = args[++index];
    else if (arg === "--model") options.model = args[++index];
    else if (arg === "--skill-decision") options.skillDecisionMode = args[++index];
    else if (arg === "--skill-reason") options.skillReason = args[++index];
    else if (arg === "--skill-id") options.skillId = args[++index];
    else if (arg === "--value") options.value = args[++index];
    else if (arg === "--field") options.field = args[++index];
    else if (arg === "--from") options.from = args[++index];
    else if (arg === "--to") options.to = args[++index];
    else if (arg === "--units") options.units = String(args[++index] ?? "").split(",").map((entry) => entry.trim()).filter(Boolean);
    else if (arg === "--result") options.result = args[++index];
    else if (arg === "--login") options.login = args[++index];
    else if (arg === "--hook") options.hook = args[++index];
    else if (arg === "--supersedes") options.supersedes = args[++index];
    else if (arg === "--start") options.start = args[++index];
    else if (arg === "--end") options.end = args[++index];
    else if (arg === "--grant-id") options.grantId = args[++index];
    else if (arg === "--session-id") options.sessionId = args[++index];
    else if (arg === "--host") options.host = args[++index];
    else if (arg === "--delegation-id") options.delegationId = args[++index];
    else if (arg === "--planning-context") options.planningContext = args[++index];
    else if (arg === "--initiative") options.initiativeId = args[++index];
    else if (arg === "--phase") options.phase = args[++index];
    else if (arg === "--phase-title") options.phaseTitle = args[++index];
    else if (arg === "--phase-kind") options.phaseKind = args[++index];
    else if (arg === "--phase-deliverable") options.phaseDeliverable = args[++index];
    else if (arg === "--phase-exit-criteria") options.phaseExitCriteria = args[++index];
    else if (arg === "--session-goal") options.sessionGoal = args[++index];
    else if (arg === "--block-scope") (options.blockScope ??= []).push(args[++index]);
    else if (arg === "--block-audit") throw retired("--block-audit");
    else if (arg === "--session") options.session = args[++index];
    else if (arg === "--session-title") options.sessionTitle = args[++index];
    else if (arg === "--block") options.block = args[++index];
    else if (arg === "--block-title") options.blockTitle = args[++index];
    else if (arg === "--need") options.need = args[++index];
    else if (arg === "--version") options.version = args[++index];
    else if (arg === "--permission") options.permissions.push(args[++index]);
    else if (arg === "--approved-by") options.approvedBy = args[++index];
    else if (arg === "--reviewed-by") options.reviewedBy = args[++index];
    else if (arg === "--work-item-id") options.workItemId = args[++index];
    else if (arg === "--ecosystem-id") options.ecosystemId = args[++index];
    else if (arg === "--governance-root") options.governanceRoot = args[++index];
    else if (arg === "--scope") options.scope = args[++index];
    else if (arg === "--source") options.sourcePaths.push(args[++index]);
    else if (arg === "--source-kind") options.sourceKind = args[++index];
    else if (arg === "--source-reference") options.sourceReference = args[++index];
    else if (arg === "--observed-at") options.observedAt = args[++index];
    else if (arg === "--status") options.status = args[++index];
    else if (arg === "--issue") options.issue = args[++index];
    else if (arg === "--body") options.body = args[++index];
    else if (arg === "--state") options.state = args[++index];
    else if (arg === "--write-path") options.writePath = args[++index];
    else if (arg === "--question") options.question = args[++index];
    else if (arg === "--answers") options.answers = args[++index];
    else if (arg === "--choice") options.choice = args[++index];
    else if (arg === "--other") options.other = args[++index];
    else if (arg === "--note") options.note = args[++index];
    else if (arg === "--request") options.request = args[++index];
    else if (arg === "--requested-by") options.requestedBy = args[++index];
    else if (arg === "--instruction") options.instruction = args[++index];
    else if (arg === "--deploy") options.deploy = args[++index];
    else if (arg === "--notes") options.notes = args[++index];
    else if (arg === "--decision") options.decision = args[++index];
    else if (arg === "--context-tokens") options.contextTokens = Number(args[++index]);
    else if (arg === "--context-limit") options.contextLimit = Number(args[++index]);
    else if (arg === "--transcript") options.transcriptPath = args[++index];
    else if (arg === "--presence-minutes") options.presenceMinutes = Number(args[++index]);
    else if (arg === "--since") options.since = args[++index];
    else if (arg === "--interval-seconds") options.intervalSeconds = Number(args[++index]);
    else if (arg === "--timeout-seconds") options.timeoutSeconds = Number(args[++index]);
    else if (arg === "--max-runs") options.maxRuns = Number(args[++index]);
    else if (arg === "--expires-in") options.expiresInSeconds = Number(args[++index]);
    else if (arg === "--label") options.label = args[++index];
    else if (arg === "--query") options.query = args[++index];
    else if (arg === "--max-files") options.maxFiles = Number(args[++index]);
    else if (arg === "--max-file-bytes") options.maxFileBytes = Number(args[++index]);
    else if (arg === "--max-rounds") options.maxRounds = Number(args[++index]);
    else if (arg === "--response") options.response = args[++index];
    else if (arg === "--check-results") options.checkResults = args[++index];
    else if (arg === "--diagnosis") options.diagnosis = args[++index];
    else if (arg === "--scope-authorization") options.scopeAuthorization = args[++index];
    else if (arg === "--target") { const value = args[++index]; options.target = value; options.targets.push(value); }
    else if (arg === "--kind") options.kind = args[++index];
    else if (arg === "--deterministic") (options.profile ??= {}).deterministic = args[++index];
    else if (arg === "--ambiguity") (options.profile ??= {}).ambiguity = args[++index];
    else if (arg === "--architecture-dependency") (options.profile ??= {}).architecture_dependency = args[++index];
    else if (arg === "--profile-justification") (options.profile ??= {}).justification = args[++index];
    else if (arg === "--deliverable") options.deliverable = args[++index];
    else if (arg === "--code-unit") options.codeUnitPath = args[++index];
    else if (arg === "--contract") options.contractPath = args[++index];
    else if (arg === "--title") options.title = args[++index];
    else if (arg === "--docs-profile") options.docsProfile = args[++index];
    else if (arg === "--id") options.id = args[++index];
    else if (arg === "--key") options.key = args[++index];
    else if (arg === "--verified-by") options.verifiedBy = args[++index];
    else if (arg === "--goal") options.goal = args[++index];
    else if (arg === "--assigned-role") options.assignedRole = args[++index];
    else if (arg === "--depends-on") options.dependsOn.push(args[++index]);
    else if (arg === "--category") options.category = args[++index];
    else if (arg === "--cost-class") options.costClass = args[++index];
    else if (arg === "--coverage-receipt") options.coverageReceipt = args[++index];
    else if (arg === "--coverage-requires") options.coverageRequires.push(args[++index]);
    else if (arg === "--risk") options.risk = args[++index];
    else if (arg === "--read") options.readSet.push(args[++index]);
    else if (arg === "--write") options.writeSet.push(args[++index]);
    else if (arg === "--accept") options.acceptance.push(args[++index]);
    else if (arg === "--test") options.tests.push(args[++index]);
    else if (arg === "--human-gate") throw retired("--human-gate");
    else if (arg === "--without-runner") throw retired("--without-runner");
    else if (arg === "--owner") options.owner = args[++index];
    else if (arg === "--claim-id") options.claimId = args[++index];
    else if (arg === "--ttl") options.ttlSeconds = Number(args[++index]);
    else if (arg === "--role") options.role = args[++index];
    else if (arg === "--outcome") options.outcome = args[++index];
    else if (arg === "--culprit") options.culprit = args[++index];
    else if (arg === "--agent-id") options.agentId = args[++index];
    else if (arg === "--run-id") options.runId = args[++index];
    else if (arg === "--reason") options.reason = args[++index];
    else if (arg === "--file") options.file = args[++index];
    else if (arg === "--evidence") options.evidence.push(args[++index]);
    else if (arg === "--base") options.base = args[++index];
    else if (arg === "--head") options.head = args[++index];
    else if (arg === "--diff-project") throw retired("--diff-project");
    else if (arg === "--behavior") options.behavior = args[++index];
    else if (arg === "--environment") options.environment = args[++index];
    else if (arg === "--fixture") options.fixture = args[++index];
    else if (arg === "--additional-justification") options.additionalJustificationPaths.push(args[++index]);
    else if (arg === "--budget-justification") options.budgetJustificationPath = args[++index];
    else if (arg === "--backup") options.backup = args[++index];
    else if (arg === "--tokens") options.tokens = Number(args[++index]);
    else if (arg === "--cost") options.cost = Number(args[++index]);
    else if (arg === "--verdict") options.verdict = args[++index];
    else if (arg === "--quality-plan") options.qualityPlan = args[++index];
    else if (arg === "--finding-id") options.findingId = args[++index];
    else if (arg === "--classification") options.classification = args[++index];
    else if (arg === "--summary") options.summary = args[++index];
    else if (arg === "--causality") options.causality = args[++index];
    else if (arg === "--path") options.paths.push(args[++index]);
    else if (arg === "--target-id") options.targetId = args[++index];
    else if (arg === "--security-mode") options.securityMode = args[++index];
    else if (arg === "--security-phase") options.securityPhase = args[++index];
    else if (arg === "--surface") options.securitySurfaces.push(args[++index]);
    else if (arg === "--rollback") options.rollback = args[++index];
    else if (arg === "--safe-test") options.safeTest = args[++index];
    else if (arg === "--security-authorization") options.securityAuthorization = args[++index];
    else if (arg === "--authorized-by") options.authorizedBy = args[++index];
    else if (arg === "--objective") options.objective = args[++index];
    else if (arg === "--expires-at") options.expiresAt = args[++index];
    else if (arg === "--proposal") options.proposal = args[++index];
    else if (arg === "--execution-runner") options.executionRunnerName = args[++index];
    else if (arg === "--image") options.image = args[++index];
    else if (arg === "--command") options.command = args[++index];
    else if (arg === "--detail") options.detail = args[++index];
    else if (arg === "--output-file") options.outputFile = args[++index];
    else if (arg === "--unit") options.unit = args[++index];
    else if (arg === "--repo") options.repo = args[++index];
    else if (arg === "--extra-mount") {
      const value = args[++index] ?? "";
      const separator = value.lastIndexOf(":");
      const host_path = value.slice(0, separator);
      const mode = value.slice(separator + 1);
      if (separator <= 0 || !["read-only", "read-write", "ephemeral"].includes(mode)) throw new Error("--extra-mount requiere RUTA:read-only, RUTA:read-write o RUTA:ephemeral");
      options.extraMounts.push(mode === "ephemeral" ? { host_path, read_only: false, mode } : { host_path, read_only: mode === "read-only" });
    }
    else if (arg === "--scratch") options.scratchPaths.push(args[++index]);
    else if (arg === "--limit") options.limit = Number(args[++index]);
    else if (arg === "--budget") options.budget = Number(args[++index]);
    else if (POSITIONAL_COMMANDS.has(command) && !arg.startsWith("--") && options.positional === undefined) options.positional = arg;
    else throw new Error(`Argumento desconocido: ${arg}`);
  }
  return { command, options };
}

// Lo que puede aparecer en una línea de sintaxis: un flag, un marcador
// (`PATH`, `CONTADOR=N`, `a|b`, `postgres:5432`) o el valor de un flag.
const SYNTAX_TOKENS = [/^--[a-z0-9-]+$/, /^[A-Z0-9_:=.,/|<>-]+$/, /^[a-z0-9._-]+(\|[a-z0-9._-]+)+$/, /^[a-z0-9]+:[0-9]+$/];

/**
 * ¿Continúa esta línea la sintaxis del comando de arriba? Sólo si empieza por un
 * flag y cada palabra es un flag, un marcador o el valor del flag que la precede;
 * una frase que empieza por un flag (`--model debe coincidir...`) es prosa.
 */
function usageContinuation(line) {
  if (!/^ {4}[[(]?--/.test(line)) return false;
  const tokens = line.trim().replace(/[[\]()]/g, " ").split(/\s+/).filter(Boolean);
  return tokens.every((token, index) => SYNTAX_TOKENS.some((pattern) => pattern.test(token))
    || (/^[a-z0-9-]+$/.test(token) && /^--/.test(tokens[index - 1] ?? "")));
}

/**
 * Cada línea de uso de la ayuda con su continuación: la sintaxis de un comando
 * sigue en las líneas indentadas que sólo traen flags. Antes se leía sólo la
 * primera línea, y un flag documentado en la segunda no contaba ni como
 * obligatorio ni como conocido (5.18.0, L1).
 */
export function usageEntries() {
  const entries = [];
  let current = null;
  for (const line of help.split("\n")) {
    if (/^ {2}nilo [a-z]/.test(line)) {
      const [, name, rest = ""] = /^ {2}nilo (\S+)(.*)$/.exec(line);
      current = { name, syntax: rest };
      entries.push(current);
    } else if (current && usageContinuation(line)) current.syntax += ` ${line.trim()}`;
    else if (!/^ {4}/.test(line)) current = null;
  }
  return entries;
}

/**
 * Contrato de cada comando, leído de su uso en la ayuda: lo que va entre
 * corchetes es opcional, `(--a X|--b Y)` exige uno de los dos y el resto de
 * flags es obligatorio. La ayuda es la fuente, así que un comando que `next`
 * sugiera y la ayuda no documente también falla.
 */
function usageContracts() {
  const contracts = new Map();
  for (const { name, syntax: rest } of usageEntries()) {
    let required = rest;
    while (/\[[^[\]]*\]/.test(required)) required = required.replace(/\[[^[\]]*\]/g, " ");
    const oneOf = [...required.matchAll(/\(([^()]*)\)/g)].map((match) => [...match[1].matchAll(/--([a-z0-9-]+)/g)].map((flag) => flag[1]));
    required = required.replace(/\([^()]*\)/g, " ");
    const contract = { required: [...required.matchAll(/--([a-z0-9-]+)/g)].map((flag) => flag[1]), oneOf };
    // Un comando puede tener varias formas (work:add con flags o con --from):
    // cada línea de uso es una alternativa y basta con cumplir una.
    contracts.set(name, [...(contracts.get(name) ?? []), contract]);
  }
  return contracts;
}

/** Lo que le falta al comando para cumplir la forma más cercana de su línea de uso. */
function contractGaps(contracts, present) {
  return contracts.map((contract) => [
    ...contract.required.filter((flag) => !present.has(flag)).map((flag) => `--${flag}`),
    ...contract.oneOf.filter((group) => !group.some((flag) => present.has(flag))).map((group) => group.map((flag) => `--${flag}`).join("|")),
  ]).sort((left, right) => left.length - right.length)[0] ?? [];
}

function commandTokens(command) {
  return [...String(command).matchAll(/"([^"]*)"|(\S+)/g)].map((match) => match[1] ?? match[2]);
}

/**
 * Comprueba sin ejecutar nada que un comando `nilo ...` existe, que sus flags
 * las conoce la CLI, que las de valor lo traen y que están las obligatorias.
 * Un valor puede ser un marcador (`UUID`, `PATH`, `A|B`): lo que se comprueba es
 * la forma del comando, no su contenido.
 */
export function checkCliCommand(command) {
  const errors = [];
  const [nilo, ...args] = commandTokens(command);
  if (nilo !== "nilo") errors.push(`no empieza por nilo: ${command}`);
  const contracts = usageContracts().get(args[0]);
  if (!contracts) errors.push(`Comando desconocido: ${args[0]}`);
  try { parseArgs(args); } catch (error) { errors.push(error.message); }
  for (let index = 1; index < args.length; index += 1) {
    if (!args[index].startsWith("--") || Object.hasOwn(BOOLEAN_FLAGS, args[index])) continue;
    if (args[index + 1] === undefined || args[index + 1].startsWith("--")) errors.push(`${args[index]} sin valor`);
    else index += 1;
  }
  if (contracts) {
    const present = new Set(args.filter((arg) => arg.startsWith("--")).map((arg) => arg.slice(2)));
    for (const gap of contractGaps(contracts, present)) {
      errors.push(gap.includes("|") ? `falta una de ${gap.split("|").join(" | ")}` : `falta ${gap}`);
    }
  }
  return { ok: errors.length === 0, errors };
}

/**
 * Errores para agentes (E1): el código, lo que falta y el comando que lo arregla.
 *
 * Un agente que sólo recibe `ERROR: <prosa>` tiene que leerla para saber si le
 * falta una flag, si chocó con un gate o si otro tiene el claim, y cada lectura
 * es un intento más. La clase decide el código de salida en los dos modos; el
 * JSON sólo se emite si se pide, para que la salida de texto no cambie.
 */
export const EXIT_CODES = Object.freeze({ usage: 2, gate: 3, claim: 4, infrastructure: 5, other: 1 });

const USAGE_ERROR = /Argumento desconocido|Comando desconocido|sin valor|requiere --|debe ser texto|debe ser relativa|debe ser una ruta|debe ser una lista|debe ser un objeto|formato inválido|necesita al menos|WORK-ITEM-KIND-REQUIRED|--extra-mount requiere/;
const CLAIM_ERROR = /Conflicto con claim activo|CLAIM-CONFLICT|ACTOR-CLAIM-(?:MISMATCH|INACTIVE)|EXECUTION-CLAIM-IDENTITY-MISMATCH|no tiene claim activo|no pertenece al claim activo/;
const INFRASTRUCTURE_ERROR = /^(?:DOCKER-|TEST-SERVICE-|RUNNER-|ISOLATION-RUNNER-)|git .* fallo|\b(?:ENOENT|EACCES|EPERM|ECONNREFUSED|EADDRINUSE|ENOSPC)\b|INFRASTRUCTURE/;
const GATE_ERROR = /AUTHORITY|GRANT-|APPROVAL|ISOLATION|AUTHORIZ|FORBIDDEN|OWNER-|AUDITOR-|AUDIT-NO-CANDIDATE|EXECUTION-CLAIM-|HISTORY-AUDITOR|CONFIGURATION-REQUIRED|RELEASE-|SENSITIVE-|DRIFT|no espera auditoria|Human gate|requiere --apply/;

function missingFlags(args) {
  const [name, ...rest] = args.filter((arg) => arg !== "--json-errors");
  const contracts = usageContracts().get(name);
  if (!contracts) return [];
  return contractGaps(contracts, new Set(rest.filter((arg) => arg.startsWith("--")).map((arg) => arg.slice(2))));
}

/** El comando que el propio mensaje propone, si propone uno: entre backticks o tras "nilo". */
function fixFrom(message) {
  const quoted = /`(nilo [^`]+)`/.exec(message)?.[1];
  if (quoted) return quoted.trim();
  const start = message.search(/\bnilo [a-z][a-z0-9:-]*/);
  if (start === -1) return null;
  const tokens = message.slice(start).split(/\s+/);
  const command = tokens.slice(0, 2);
  for (let index = 2; index < tokens.length; index += 1) {
    const token = tokens[index].replace(/[,;.)]+$/, "");
    const previous = command.at(-1);
    if (token.startsWith("--")) command.push(token);
    else if (previous.startsWith("--") && !Object.hasOwn(BOOLEAN_FLAGS, previous) && token) command.push(token);
    else break;
    if (tokens[index] !== token) break;
  }
  return command.join(" ");
}

export function describeCliError(error, args = []) {
  const message = error instanceof Error ? error.message : String(error);
  const missing = missingFlags(args);
  const klass = USAGE_ERROR.test(message) || (missing.length && !GATE_ERROR.test(message)) ? "usage"
    : CLAIM_ERROR.test(message) ? "claim"
      : INFRASTRUCTURE_ERROR.test(message) ? "infrastructure"
        : GATE_ERROR.test(message) ? "gate" : "other";
  const code = error?.code && typeof error.code === "string" && !/^E[A-Z]+$/.test(error.code) ? error.code
    : /^([A-Z][A-Z0-9]*(?:[-_][A-Z0-9]+)+)(?::|$)/.exec(message)?.[1]
      ?? { usage: "CLI-USAGE", claim: "CLAIM-CONFLICT", infrastructure: "INFRASTRUCTURE", gate: "GATE", other: "ERROR" }[klass];
  return { code, message, missing, fix: fixFrom(message), class: klass, exit_code: EXIT_CODES[klass] };
}

/** Frontera de la CLI: escribe el error en el modo pedido y fija el código de salida. */
export function reportCliError(error, args = [], { stream = process.stderr, env = process.env } = {}) {
  const report = describeCliError(error, args);
  if (args.includes("--json-errors") || env.NILO_JSON_ERRORS === "1") {
    const { code, message, missing, fix } = report;
    stream.write(`${JSON.stringify({ error: { code, message, missing, fix } })}\n`);
  } else stream.write(`ERROR: ${report.message}\n`);
  process.exitCode = report.exit_code;
  return report;
}

/**
 * Comando en curso y si su salida es para un agente (X3). Se fija una vez al
 * entrar en runCli para que cada `printJson` proyecte sin que cada comando
 * tenga que saberlo.
 */
let output = { command: null, agent: false };

function printJson(value) {
  if (output.agent) console.log(JSON.stringify(projectForAgent(output.command, value)));
  else console.log(JSON.stringify(value, null, 2));
}

// Las entradas de la capa de código son ficheros JSON del propio proyecto: se
// resuelven con las mismas reglas que el resto de rutas de la CLI.
async function readProjectJson(project, path, label) {
  const root = await resolveProject(project ?? ".");
  return readJson(underRoot(root, safeRelativePath(path, label)));
}

// Conserva la ruta canónica junto al valor. Sólo los comandos que construyen
// un candidato de código la usan para separar su propio JSON de la entrega;
// los demás consumidores no cambian de contrato.
async function readProjectJsonInput(project, path, label) {
  const root = await resolveProject(project ?? ".");
  const relativePath = safeRelativePath(path, label);
  return { value: await readJson(underRoot(root, relativePath)), relativePath };
}

function printInstall(plan, result) {
  const verb = result.dryRun ? "CREARIA" : "CREADO";
  console.log(`${verb}: ${result.created.length}`);
  for (const path of result.created) console.log(`  + ${path}`);
  console.log(`PRESERVADO: ${result.preserved.length}`);
  for (const path of result.preserved) console.log(`  = ${path}`);
  console.log(`REEMPLAZADO: ${result.replaced?.length ?? 0}`);
  for (const path of result.replaced ?? []) console.log(`  ~ ${path}`);
  console.log(`GITIGNORE ACTUALIZADO: ${result.updated?.length ?? 0}`);
  for (const path of result.updated ?? []) console.log(`  ~ ${path}`);
  console.log(`CONOCIMIENTO IMPORTADO: ${result.importedKnowledge?.length ?? 0}`);
  for (const entry of result.importedKnowledge ?? []) console.log(`  + ${typeof entry === "string" ? entry : entry.path}`);
  console.log(`CONOCIMIENTO OMITIDO: ${result.omittedKnowledge?.length ?? 0}`);
  for (const entry of result.omittedKnowledge ?? []) console.log(`  - ${entry.path}: ${entry.reason}`);
  console.log(`Proyecto: ${plan.root}`);
  if (plan.scm === "none") {
    console.log(`Control de versiones: ninguno (scm.provider none). Nilo mide y congela con instantáneas propias en .Nilo/scm/`
      + (result.scm ? `; base ${result.scm.head.slice(0, 12)} con ${result.scm.files} ficheros` : "") + ".");
  }
}

export async function promptDashboard(input = process.stdin, output = process.stdout) {
  const { createInterface } = await import("node:readline/promises");
  const readline = createInterface({ input, output });
  try {
    const answer = await readline.question("¿Abrir el dashboard ahora? [no]: ");
    return answer.trim().toLowerCase() === "si" || answer.trim().toLowerCase() === "yes";
  } finally {
    readline.close();
  }
}

export async function launchDashboard(project, input = process.stdin, output = process.stdout, startDashboardFn = startDashboard) {
  const shouldOpen = await promptDashboard(input, output);
  if (!shouldOpen) {
    const projectPath = project || ".";
    output.write(`\nDashboard no se ha lanzado.\n`);
    output.write(`Para lanzarlo después, ejecuta:\n`);
    output.write(`  nilo dashboard --project ${JSON.stringify(projectPath)}\n`);
    return { success: false, url: null };
  }
  try {
    const dashboard = await startDashboardFn({ project });
    output.write(`\nDashboard disponible en: ${dashboard.url}\n`);
    output.write(`Presiona Ctrl+C para detenerlo.\n`);
    return { success: true, url: dashboard.url, server: dashboard.server, close: dashboard.close };
  } catch (error) {
    output.write(`\nNota: No se pudo lanzar el dashboard: ${error instanceof Error ? error.message : String(error)}\n`);
    output.write(`La instalación se completó exitosamente, pero el dashboard no está disponible.\n`);
    output.write(`Para intentarlo después, ejecuta:\n`);
    output.write(`  nilo dashboard --project ${JSON.stringify(project || ".")}\n`);
    return { success: false, url: null, error: error instanceof Error ? error.message : String(error) };
  }
}

export async function runCli(args) {
  if (args.length === 1 && args[0] === "--version") {
    console.log(`Nilo ${VERSION}`);
    return;
  }

  const { command, options } = parseArgs(args);
  output = { command, agent: agentMode(options) || (COMPACT_BY_DEFAULT.has(command) && !options.full) };
  if (options.help || command === "help") {
    console.log(help);
    return;
  }
  // Un comando desconocido o retirado responde por su nombre, no por la carpeta.
  if (!INSTALLING.has(command) && usageEntries().some((entry) => entry.name === command)) {
    options.project = await commandProject(command, options.project);
  }

  if (command === "init" || command === "mount") {
    const { root: project, scm } = await resolveInstallTarget(options.project ?? ".", options.scm);
    const plan = await buildInstallPlan({ ...options, project, scm });
    const result = await applyInstallPlan(plan, options);
    printInstall(plan, result);
    return;
  }

  if (command === "setup:plan") {
    if (options.scope === "global" && options.project) throw new Error("SCOPE_INVALID");
    const assessment = await inspectSetupEnvironment({ project: options.project, requestedScope: options.scope, prefix: options.prefix });
    const plan = buildSetupPlan(assessment, { scope: options.scope, prefix: options.prefix });
    printJson(plan);
    return;
  }

  if (command === "setup:apply") {
    if (!options.plan) throw new Error("PLAN_INVALID");
    let plan;
    try { plan = JSON.parse(await readFile(resolve(options.plan), "utf8")); }
    catch { throw new Error("PLAN_INVALID"); }
    printJson(await applySetupAction({ plan, project: options.project, actionId: options.action, apply: options.apply }));
    return;
  }

  if (command === "dashboard") {
    try {
      const dashboard = await startDashboard({ project: options.project || "." });
      console.log(`Dashboard disponible en: ${dashboard.url}`);
      console.log(`Presiona Ctrl+C para detener el servidor.`);
      // Keep server running until interrupted
      await new Promise(() => {});
    } catch (error) {
      console.error(`Error al lanzar el dashboard: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
    return;
  }

  if (command === "setup") {
    if (options.scope === "global" && options.project) throw new Error("SCOPE_INVALID");
    if (options.nonInteractive) {
      const selectedScope = options.scope ?? (options.project ? "local" : undefined);
      const assessment = await inspectSetupEnvironment({ project: options.project, requestedScope: selectedScope, prefix: options.prefix });
      let plan;
      try { plan = buildSetupPlan(assessment, { scope: selectedScope, prefix: options.prefix }); }
      catch (error) { printJson({ code: error.code ?? "SCOPE_INVALID", completed: [], skipped: [], cancelled: [], failed: [], next_steps: [] }); process.exitCode = 1; return; }
      printJson({ ...setupSummary(plan, assessment), code: "SETUP_INTERACTION_REQUIRED", dashboard: { url: null, command: `nilo dashboard --project ${JSON.stringify(options.project || ".")}` } });
      process.exitCode = 1;
      return;
    }
    const result = await runInteractiveSetup({ project: options.project, scope: options.scope, prefix: options.prefix });
    const hasCompleted = result.completed.length > 0;
    const wasCancelled = result.cancelled.length > 0;
    const isSuccessful = hasCompleted && !wasCancelled;
    if (isSuccessful && options.scope !== "global") {
      const dashboardResult = await launchDashboard(options.project || ".", process.stdin, process.stdout);
      printJson({ ...result, dashboard: dashboardResult });
    } else {
      const projectPath = options.project || ".";
      if (!wasCancelled) {
        console.log(`\nPara lanzar el dashboard después, ejecuta:`);
        console.log(`  nilo dashboard --project ${JSON.stringify(projectPath)}`);
      }
      printJson(result);
    }
    return;
  }

  if (command === "docs:ensure") {
    const { root: project } = await resolveInstallTarget(options.project ?? ".");
    let config;
    try {
      config = await readHarnessConfig(options.project);
    } catch {
      config = null;
    }
    const plan = await buildInstallPlan({
      ...options, project,
      docsOnly: true,
      docsProfile: options.docsProfile ?? config?.documentation?.profile ?? "standard",
      name: options.name ?? config?.project?.name,
    });
    const result = await applyInstallPlan(plan, options);
    printInstall(plan, result);
    return;
  }

  if (command === "doctor") {
    const report = await doctor(options.project);
    for (const check of report.checks) console.log(`${check.status.padEnd(4)} ${check.id}: ${check.detail}`);
    if (!report.ok) process.exitCode = 1;
    return;
  }

  if (command === "validate") {
    const report = await validateProject(options.project, { scope: options.scope ?? "global-health" });
    for (const error of report.errors) console.log(`FAIL ${error}`);
    for (const warning of report.warnings) console.log(`WARN ${warning}`);
    if (report.ok) console.log(`PASS ${report.scope} candidate_effect=${report.candidate_effect}: ${report.counts.documents} docs, ${report.counts.work_items} work-items`);
    else process.exitCode = 1;
    return;
  }

  // `next` responde la única pregunta que el agente tenía que inferir de prosa,
  // y por eso es lo primero que perdía al crecer o compactarse la sesión.
  if (command === "agents:integration" || command === "agents:hooks:sync") {
    printJson(await (options.remove ? removeAgentIntegration(options) : syncAgentIntegration(options)));
    return;
  }
  // Proceso de larga vida que habla JSON-RPC por stdio: nada más debe escribir en stdout.
  if (command === "mcp") { await serveMcp({ project: options.project }); return; }
  // La respuesta es la del hook de Claude Code: JSON en una línea, sin el modo agente.
  if (command === "relay:hook") {
    let raw = "";
    for await (const chunk of process.stdin) raw += chunk;
    process.stdout.write(JSON.stringify(await relayHook({ project: options.project, host: options.host, input: JSON.parse(raw || "{}") })));
    return;
  }
  if (command === "write:gate") {
    const root = await resolveProject(options.project);
    const path = options.paths.at(-1);
    printJson({ path, ...await writeDecision(root, path, { agentId: options.agentId ?? null, record: true }) });
    return;
  }
  if (command === "request:hook") {
    let raw = "";
    for await (const chunk of process.stdin) raw += chunk;
    process.stdout.write(JSON.stringify(await requestHook({ project: options.project, input: JSON.parse(raw || "{}") })));
    return;
  }
  if (command === "claim:hook") {
    let raw = "";
    for await (const chunk of process.stdin) raw += chunk;
    await claimHook({ project: options.project, input: JSON.parse(raw || "{}") });
    // Sólo liga: la respuesta del hook nunca bloquea.
    process.stdout.write("{}");
    return;
  }
  if (command === "metrics:subagent:hook") {
    let raw = "";
    for await (const chunk of process.stdin) raw += chunk;
    const input = JSON.parse(raw || "{}");
    // El registro de vivos y las métricas son independientes: uno que falla no
    // se lleva al otro, y el fallo queda en el log del hook (código distinto de 0).
    const results = await Promise.allSettled([trackSubagent({ project: options.project, input }),
      input.hook_event_name === "SubagentStop" ? recordSubagentMetrics({ project: options.project, input }) : null,
      // El subagente que termina suelta lo que no entregó (L3, 9.0.0).
      input.hook_event_name === "SubagentStop" ? releaseAgentClaims({ project: options.project, agentId: input.agent_id }) : null]);
    const failed = results.find((result) => result.status === "rejected");
    if (failed) throw failed.reason;
    // Sólo registra, mide y suelta: la respuesta del hook nunca bloquea.
    process.stdout.write("{}");
    return;
  }
  if (command === "metrics:subagents") { printJson(await summarizeSubagentMetrics({ project: options.project, since: options.since, role: options.role })); return; }
  if (command === "relay:status") { printJson(await relayStatus({ project: options.project })); return; }
  if (command === "agents:sessions") { printJson(await listSessions({ project: options.project, all: Boolean(options.all) })); return; }
  if (command === "relay:stop") { printJson(await stopRelay({ project: options.project })); return; }
  if (command === "scm:use") { printJson(await useScmProvider(options)); return; }
  if (command === "scm:status") { printJson(await scmStatus(options)); return; }
  if (command === "scm:commit") { printJson(await scmCommit(options)); return; }
  if (command === "relay:report") { printJson(await absenceReport({ project: options.project })); return; }
  if (command === "agents:autonomy") {
    printJson(await configureAutonomy({ project: options.project, enabled: options.on ? true : options.off ? false : undefined,
      presenceMinutes: options.presenceMinutes }));
    return;
  }
  if (command === "owner:show") { printJson(await showOwnerProfile(options)); return; }
  if (command === "git:identity:show") { printJson(await showGitIdentity(options)); return; }
  if (command === "git:identity:apply") { printJson(await applyGitIdentity(options)); return; }
  if (command === "git:hooks:install") { printJson(await installGitHooks(options)); return; }
  if (command === "git:identity:check") { printJson(await checkGitIdentity(options)); return; }
  if (command === "git:identity:guard") {
    let stdin = "";
    if (options.hook === "pre-push") for await (const chunk of process.stdin) stdin += chunk;
    const verdict = await guardGitIdentity({ project: options.project, hook: options.hook, stdin, command: options.command ?? "" });
    // El hook de Claude lee el veredicto; los de Git sólo miran el código de salida.
    if (options.hook === "claude") printJson(verdict);
    if (!verdict.ok) {
      process.stderr.write(`ERROR: ${verdict.code ?? "GIT-IDENTITY-MISMATCH"}: ${verdict.reasons.join("; ")}. Arréglalo con ${verdict.fix}\n`);
      process.exitCode = EXIT_CODES.gate;
    }
    return;
  }
  // Protocolo de helper de Git: la salida son pares clave=valor, no JSON.
  if (command === "git:credential") { await gitCredential({ login: options.login, action: options.action }); return; }
  if (command === "owner:set") { printJson(await setOwnerProfile(options)); return; }

  if (command === "index") {
    // --path: sólo esas rutas, sin recorrer el proyecto. Lo usa el hook de edición.
    if (options.paths.length) { printJson(await refreshIndexedPaths({ project: options.project, paths: options.paths })); return; }
    printJson(await buildProjectIndex({ project: options.project, rebuild: options.rebuild, maxFiles: options.maxFiles, maxFileBytes: options.maxFileBytes }));
    return;
  }

  if (command === "find") {
    printJson(await findInProject({ project: options.project, query: options.positional, kind: options.kind, limit: options.limit }));
    return;
  }
  if (command === "outline") { printJson(await outlineFile({ project: options.project, path: options.positional })); return; }
  if (command === "related") { printJson(await relatedToFile({ project: options.project, path: options.positional })); return; }
  if (command === "where") { printJson(await whereSymbol({ project: options.project, symbol: options.positional, limit: options.limit })); return; }

  if (command === "next") {
    printJson(await nextAction(options));
    return;
  }

  // `status` es deliberadamente salud global: informa del estado del proyecto,
  // no juzga un candidato.
  if (command === "status") {
    const report = await validateProject(options.project);
    const items = await listWorkItems(options.project);
    const claims = await listClaims(options.project);
    printJson({ ok: report.ok, errors: report.errors, warnings: report.warnings, work_items: items.map(({ id, status, risk, goal }) => ({ id, status, risk, goal })), claims });
    if (!report.ok) process.exitCode = 1;
    return;
  }

  if (command === "status:consumer") {
    printJson(await buildConsumerStatus(options.project));
    return;
  }

  if (command === "context") {
    console.log(await readContext(options.project));
    return;
  }

  if (command === "generate") {
    const generated = await generateCurrent(options.project);
    printJson(generated.current);
    return;
  }

  if (command === "work:add" && options.from !== undefined) {
    const spec = await readProjectJson(options.project, options.from, "--from");
    // El code_unit puede venir como ruta a su JSON: se lee con las mismas reglas.
    const codeUnit = typeof spec?.code_unit === "string" ? await readProjectJson(options.project, spec.code_unit, "code_unit") : undefined;
    const item = await addWorkItemFromSpec({ project: options.project, spec, source: options.from, codeUnit, dryRun: options.dryRun,
      agentId: options.agentId, claimId: options.claimId, delegationId: options.delegationId, planningContext: options.planningContext });
    if (!options.dryRun) await generateCurrent(options.project);
    printJson(item);
    return;
  }

  if (command === "work:add") {
    if (options.codeUnitPath !== undefined) options.codeUnit = await readProjectJson(options.project, options.codeUnitPath, "--code-unit");
    const item = await addWorkItem({ ...options, executionProfile: options.profile });
    await generateCurrent(options.project);
    printJson(item);
    return;
  }

  if (command === "work:show") {
    printJson(await showWorkItem(options));
    return;
  }

  if (command === "work:list") {
    const items = await listWorkItems(options.project);
    // Los roles obligatorios se ven antes de empezar, no al chocar con el cierre,
    // y con el mismo criterio que aplicara el cierre: `requiredRolesFor` decide
    // solo por riesgo, asi que usarla aqui anunciaba un auditor que el cierre iba
    // a eximir. El estado se lee del historial y del code-run de cada unit.
    const withRoles = [];
    const root = await resolveProject(options.project);
    for (const item of items) {
      withRoles.push({ ...item, required_roles: await unitRoleStatus(root, item) });
    }
    printJson({ work_items: withRoles, work_plan: await readWorkPlan(options.project) });
    return;
  }

  if (command === "project:explore") {
    const report = options.record ? await exploreAndDocument(options.project) : await exploreProject(options.project);
    if (options.record) {
      const summary = [
        `EXPLORACION DEL PROYECTO — ${report.project}`,
        "",
        "Metodo: sólo lecturas de fichero. No se ejecuto ningun comando ni hubo red.",
        "La interpretacion corresponde al planner; esto es observacion, no analisis.",
        "",
        `Stack observado: ${JSON.stringify(report.stack)}`,
        `Ficheros de prueba: ${report.observed.test_files}. Workflows CI: ${report.observed.ci_workflows}.`,
        "",
        `HUECOS (${report.gaps.length}):`,
        ...report.gaps.map((entry) => `- ${entry.id}: ${entry.detail}`),
        "",
        `HECHOS PROPUESTOS (${report.proposed_facts.length}), pendientes de knowledge:fact:publish con aprobacion:`,
        ...report.proposed_facts.map((entry) => `- ${entry.key} = ${JSON.stringify(entry.value)}`),
      ].join(String.fromCharCode(10));
      const { submitSignal } = await import("#runtime/storage");
      const queued = await submitSignal({ project: options.project, type: "observation", sourceKind: "project-exploration", summary });
      printJson({ ...report, recorded: queued.id });
      return;
    }
    printJson(report);
    return;
  }

  if (command === "legacy:migrate") { printJson(await migrateLegacyHarness({ project: options.project, apply: options.apply })); return; }
  if (command === "legacy:migrate:rollback") { printJson(await rollbackLegacyHarnessMigration({ project: options.project, backup: options.backup, apply: options.apply })); return; }

  if (command === "work:update") {
    if (options.from === undefined) throw new Error("WORK-UPDATE-INVALID: work:update exige --from FILE con los campos que cambian");
    const spec = await readProjectJson(options.project, options.from, "--from");
    // Como en work:add --from, el code_unit puede venir como ruta a su JSON.
    if (typeof spec?.code_unit === "string") spec.code_unit = await readProjectJson(options.project, spec.code_unit, "code_unit");
    const result = await updateWorkUnit({ project: options.project, id: options.id, spec, reason: options.reason,
      agentId: options.agentId, claimId: options.claimId, delegationId: options.delegationId, planningContext: options.planningContext });
    await generateCurrent(options.project);
    printJson(result);
    return;
  }

  if (command === "work:remove") {
    const result = await removeWorkUnit({ project: options.project, id: options.id, reason: options.reason,
      agentId: options.agentId, claimId: options.claimId, delegationId: options.delegationId, planningContext: options.planningContext });
    await generateCurrent(options.project);
    printJson(result);
    return;
  }

  if (command === "work:placement") { printJson(await reviewUnitPlacements(options.project)); return; }

  if (command === "work:review") {
    printJson(await reviewWorkItems(options.project));
    return;
  }

  if (command === "work:definition-report") {
    printJson(await reportWorkDefinition(options.project));
    return;
  }

  if (command === "work:plan") {
    printJson(await readWorkPlan(options.project));
    return;
  }

  if (command === "work:plan:write") {
    const plan = await readProjectJson(options.project, options.plan, "--plan");
    printJson(await writeWorkPlan({ ...options, plan }));
    return;
  }

  if (command === "work:migrate") {
    // Kept as a compatibility spelling.  The versioned upgrade owns the
    // snapshot/backup/rollback contract; do not run an ad-hoc local migration.
    printJson(await applyUpgrade({ ...options, apply: true }));
    return;
  }

  if (command === "work:reconcile") { printJson(await reconcileWorkTree(options)); return; }
  if (command === "work:verify") { printJson(await verifyWorkTree(options)); return; }
  if (command === "work:archive") { if (!options.apply) throw new Error("work:archive requiere --apply"); printJson(await archiveDoneWork(options)); return; }
  if (command === "history:migrate") { if (!options.apply) throw new Error("history:migrate requiere --apply"); printJson(await migrateHistoryEvents(options.project)); return; }
  if (command === "work:index:rebuild") { if (!options.apply) throw new Error("work:index:rebuild requiere --apply"); printJson(await rebuildWorkIndex(options.project)); return; }

  if (command === "work:search") {
    printJson(await searchWork(options));
    return;
  }

  if (command === "claim") {
    const claim = options.block ? await claimBlock(options) : await claimWorkItem(options);
    await generateCurrent(options.project);
    printJson(claim);
    return;
  }

  if (command === "claim:planning") { printJson(await claimPlanningContext(options)); return; }

  if (command === "release") {
    const result = options.block ? await releaseBlockClaim(options) : await releaseClaim(options);
    await generateCurrent(options.project);
    printJson(result);
    return;
  }

  if (command === "human-gate:add") {
    if (options.from === undefined) throw new Error("HUMAN-GATE-QUESTION-INVALID: human-gate:add exige --from FILE con las preguntas");
    const input = await readProjectJson(options.project, options.from, "--from");
    printJson(await declareQuestions({ project: options.project, initiative: options.initiativeId, id: options.id,
      questions: Array.isArray(input) ? input : input?.questions, agentId: options.agentId, claimId: options.claimId,
      delegationId: options.delegationId, planningContext: options.planningContext, owner: options.owner }));
    return;
  }

  if (command === "human-gate:list") {
    printJson(await listHumanGates({ project: options.project, initiative: options.initiativeId, provider: options.provider }));
    return;
  }

  if (command === "human-gate:answer") {
    const file = options.answers === undefined ? undefined : await readProjectJson(options.project, options.answers, "--answers");
    const wrapped = file && typeof file.answers === "object" && !Array.isArray(file.answers);
    printJson(await answerHumanGate({ project: options.project, initiative: options.initiativeId,
      answers: wrapped ? file.answers : file, annotations: wrapped ? file.annotations : undefined,
      questionId: options.question, choice: options.choice, other: options.other, note: options.note }));
    return;
  }

  if (command === "decision:record") {
    printJson(await recordRoleDecision({ project: options.project, id: options.id, role: options.role,
      agentId: options.agentId, delegationId: options.delegationId, decision: options.decision }));
    return;
  }

  if (command === "claims") {
    printJson(await listClaims(options.project));
    return;
  }

  if (command === "history:record") {
    const result = await recordRoleOutcome(options);
    await generateCurrent(options.project);
    printJson(result);
    return;
  }

  if (command === "history") {
    printJson(await readHistory(options.project, options.id));
    return;
  }

  if (command === "quality:plan") {
    printJson(await buildQualityPlan(options));
    return;
  }

  if (command === "quality:run") {
    const additionalJustifications = await loadJustifications(options.project, options.additionalJustificationPaths);
    const budgetJustification = options.budgetJustificationPath
      ? (await loadJustifications(options.project, [options.budgetJustificationPath]))[0] : null;
    printJson(await executeQualityPlan({ ...options, additionalJustifications, budgetJustification }));
    return;
  }

  if (command === "quality:runner:configure") { printJson(await configureDockerQualityRunner(options)); return; }


  if (command === "quality:validation:list") { printJson(await listQualityValidations(options.project)); return; }

  if (command === "quality:validation:add") { printJson(await addQualityValidation(options)); return; }

  if (command === "quality:validation:remove") { printJson(await removeQualityValidation(options)); return; }

  if (command === "quality:doctor") {
    const report = await qualityDoctor(options.project);
    printJson(report);
    if (!report.ok) process.exitCode = 1;
    return;
  }

  if (command === "knowledge:init") {
    printJson(await initializeKnowledge(options));
    return;
  }

  if (command === "knowledge:import") {
    printJson(await importKnowledge({ ...options, source: options.sourcePaths[0] }));
    return;
  }

  if (command === "knowledge:share") {
    printJson(await shareKnowledge({ project: options.project, file: options.file ?? options.sourcePaths[0],
      scope: options.global ? "ECOSYSTEM" : (options.scope ?? "PROJECT"), kind: options.kind, title: options.title }));
    return;
  }

  if (command === "knowledge:propose") {
    printJson(await proposeKnowledge({ ...options, source: options.sourcePaths[0] }));
    return;
  }

  if (command === "knowledge:approve") {
    printJson(await approveKnowledge(options));
    return;
  }

  if (command === "knowledge:search") {
    printJson(await searchKnowledge(options));
    return;
  }

  if (command === "ecosystem:services") {
    printJson(await listEcosystemServices(await discoverKnowledge(options.project)));
    return;
  }

  if (command === "request:send") {
    if (options.from === undefined) throw new Error("REQUEST-INVALID: request:send exige --from FILE con lo que se pide");
    const spec = await readProjectJson(options.project, options.from, "--from");
    printJson(await sendRequest({ project: options.project, to: options.to, spec, unit: options.unit ?? null, agentId: options.agentId ?? null }));
    return;
  }

  if (command === "request:show") {
    printJson(await showRequest(options));
    return;
  }

  if (command === "request:list") {
    printJson(await listRequests({ project: options.project, status: options.status ?? null }));
    return;
  }

  if (command === "request:wait") {
    printJson(await waitForRequests({ project: options.project, ...(options.timeoutSeconds === undefined ? {} : { timeoutSeconds: options.timeoutSeconds }) }));
    return;
  }

  if (command === "request:verify") {
    printJson(await verifyRequestStore(options));
    return;
  }

  if (command === "request:accept") {
    printJson(await acceptRequest({ project: options.project, id: options.id, units: options.units ?? [], agentId: options.agentId ?? null }));
    return;
  }

  if (command === "request:reject") {
    printJson(await rejectRequest({ project: options.project, id: options.id, reason: options.reason, agentId: options.agentId ?? null }));
    return;
  }

  if (command === "request:complete") {
    printJson(await completeRequest({ project: options.project, id: options.id, result: options.result, evidence: options.evidence, agentId: options.agentId ?? null }));
    return;
  }

  if (command === "request:cancel") {
    printJson(await cancelRequest({ project: options.project, id: options.id, reason: options.reason, agentId: options.agentId ?? null }));
    return;
  }

  if (command === "knowledge:survey") {
    printJson(await surveyEcosystem(options));
    return;
  }

  if (command === "knowledge:reconcile") {
    const report = await reconcileKnowledge(options);
    printJson(report);
    if (!report.ok) process.exitCode = 1;
    return;
  }

  if (command === "knowledge:doctor") {
    const report = await knowledgeDoctor({ project: options.project, sources: options.sourcePaths });
    printJson(report);
    if (!report.ok) process.exitCode = 1;
    return;
  }

  if (command === "context:build") {
    printJson(await buildKnowledgeContext(options));
    return;
  }

  if (command === "agents:sync") {
    printJson(await syncClaudeAdapter(options));
    return;
  }
  if (command === "agents:profiles:sync") { printJson(await syncClaudeSubagentProfiles(options)); return; }

  if (command === "session:start") { printJson(await startAgentSession(options)); return; }
  if (command === "session:list") { printJson(await listAgentSessions(options.project)); return; }
  if (command === "delegation:add") { printJson(await createDelegation({ ...options, skillDecision: { mode: options.skillDecisionMode, reason: options.skillReason, skill_id: options.skillId, permissions: options.permissions } })); return; }
  if (command === "delegation:complete") { printJson(await completeDelegation(options)); return; }
  if (command === "delegation:list") { printJson(await listDelegations(options.project)); return; }
  if (command === "agents:doctor") { const report = await agentRuntimeDoctor(options.project); printJson(report); if (!report.ok) process.exitCode = 1; return; }
  if (command === "roles:list") { printJson(await listRoles(options.project)); return; }
  if (command === "roles:doctor") { const report = await roleMatrixDoctor(options.project); printJson(report); if (!report.ok) process.exitCode = 1; return; }
  if (command === "skills:request") { printJson(await requestSkill(options)); return; }
  if (command === "skills:register") { printJson(await registerSkill({ ...options, source: options.sourcePaths[0] })); return; }
  if (command === "skills:approve") { printJson(await approveSkill(options)); return; }
  if (command === "skills:install") { printJson(await installSkill(options)); return; }
  if (command === "skills:list") { printJson(await listSkills(options.project)); return; }
  if (command === "skills:doctor") { const report = await skillDoctor(options.project); printJson(report); if (!report.ok) process.exitCode = 1; return; }
  if (command === "storage:init") { printJson(await initializeStorage(options)); return; }
  if (command === "storage:upgrade") { printJson(await upgradeStorage(options)); return; }
  if (command === "upgrade") { printJson(await applyUpgrade(options)); return; }
  if (command === "upgrade:verify") { printJson(await verifyBackup(options.backup)); return; }
  if (command === "upgrade:rollback") { printJson(await rollbackUpgrade(options)); return; }
  if (command === "storage:submit") {
    printJson(await submitSignal({ ...options, type: options.kind, severity: options.risk, evidence: options.evidence }));
    return;
  }
  if (command === "storage:run") { printJson(await processSignals(options)); return; }
  if (command === "storage:watch") {
    await watchSignals({ ...options, onRun: (result, run) => printJson({ run, completed_at: result.completed_at, local: result.local, ecosystem: result.ecosystem, receipt: result.receipt }) });
    return;
  }
  if (command === "storage:list") { printJson(await listStorage(options)); return; }
  if (command === "storage:inspect") { printJson(await inspectStorageRecord(options)); return; }
  if (command === "storage:review") { printJson(await reviewStorageRecord(options)); return; }
  if (command === "storage:update") { printJson(await updateStorageRecord(options)); return; }
  if (command === "harness:feedback") { printJson(await sendFeedback(options)); return; }
  if (command === "harness:feedback:publish") removedPublish();
  if (command === "harness:feedback:list") { printJson(await listFeedback({ project: options.project, state: options.state })); return; }
  if (command === "harness:feedback:show") { printJson(await showFeedback({ project: options.project, issue: options.issue })); return; }
  if (command === "harness:feedback:comment") { printJson(await commentFeedback({ project: options.project, issue: options.issue,
    body: options.body, outputFile: options.outputFile })); return; }
  if (command === "storage:doctor") { const report = await storageDoctor(options); printJson(report); if (!report.ok) process.exitCode = 1; return; }
  if (command === "execution:doctor") { const report = await executionDoctor(options.project); printJson(report); if (!report.ok) process.exitCode = 1; return; }
  if (command === "filesystem:doctor") { const report = await filesystemDoctor(options.project); printJson(report); if (!report.ok) process.exitCode = 1; return; }
  if (command === "connectors:register") { printJson(await registerConnector({ ...options, source: options.sourcePaths[0] })); return; }
  if (command === "connectors:approve") { printJson(await approveConnector(options)); return; }
  if (command === "connectors:revoke") { printJson(await revokeConnector(options)); return; }
  if (command === "connectors:list") { printJson(await listConnectors(options.project)); return; }
  if (command === "connectors:doctor") { const report = await connectorDoctor(options.project); printJson(report); if (!report.ok) process.exitCode = 1; return; }

  if (command === "memory:audit") {
    const report = await auditProviderMemory({ sources: options.sourcePaths });
    printJson(report);
    if (!report.ok) process.exitCode = 1;
    return;
  }

  if (command === "memory:purge") {
    printJson(await purgeImportedMemory({ ...options, source: options.sourcePaths[0] }));
    return;
  }

  if (command === "metrics") {
    printJson(await collectMetrics(options.project, { id: options.id }));
    return;
  }
  if (command === "usage:import") { printJson(await importUsage({ ...options, source: options.sourcePaths[0] })); return; }
  if (command === "usage:report") { printJson(await usageReport(options.project, { id: options.id })); return; }
  if (command === "logs:discover") { printJson(await discoverLogs(options)); return; }
  if (command === "logs:request") { const sources = await discoverLogs(options); const source = sources.sources.find((entry) => entry.id === options.sourceId); if (!source) throw new Error("log source desconocido"); printJson(buildLogRequest(source, options)); return; }
  if (command === "knowledge:fact:publish") {
    const evidence = await Promise.all(options.evidence.map(async (path) => ({ path, sha256: sha256(await readFile(path)) })));
    printJson(await publishKnowledgeFact({ ...options, evidence, dependsOn: options.dependsOn })); return;
  }
  if (command === "knowledge:fact:list") { printJson(await listKnowledgeFacts(options)); return; }
  if (command === "knowledge:fact:reconcile") { printJson(await reconcileKnowledgeFacts(options)); return; }

  if (command === "finding:add") {
    printJson(await createFinding(options));
    return;
  }

  if (command === "finding:list") {
    printJson(await listFindings(options.project, options.id));
    return;
  }

  if (command === "finding:verify") {
    const report = await verifyFindings(options.project, options.id);
    printJson(report);
    if (!report.ok) process.exitCode = 1;
    return;
  }

  if (command === "finding:resolve") {
    printJson(await resolveFinding(options));
    return;
  }

  if (command === "finding:accept-limitation") {
    printJson(await acceptFindingLimitation(options));
    return;
  }

  if (command === "finding:attest-evidence") {
    printJson(await attestLostEvidence({ project: options.project, id: options.id, findingId: options.findingId, reason: options.reason,
      claimId: options.claimId, owner: options.owner }));
    return;
  }

  if (command === "security:authorize") {
    printJson(await createSecurityAuthorization(options));
    return;
  }

  if (command === "security:verify") {
    const report = await verifySecurityAuthorization(options.project, options.securityAuthorization, options);
    printJson(report);
    if (!report.ok) process.exitCode = 1;
    return;
  }

  if (command === "code:unit:validate") {
    const review = reviewCodeUnit(await readProjectJson(options.project, options.unit, "unit"));
    if (!review.ok) throw new Error(`CODE-UNIT-INVALID: ${review.errors.join("; ")}`);
    await validateExternalContractsForUnit({ project: options.project, unit: review.unit });
    // La advertencia se imprime con la unit, no en vez de ella: una unit que
    // nadie puede satisfacer se ve antes de delegarla, no al chocar el
    // implementador con su propio alcance.
    // Con índice, además: rutas que no existen, radio de impacto y una
    // aceptación que no ejecuta las pruebas de lo que se cambia. Son avisos.
    const indexed = await unitIndexWarnings({ project: options.project, unit: review.unit });
    printJson({ ...review.unit, warnings: [...review.warnings, ...indexed] });
    return;
  }

  if (command === "external:contract:record") {
    printJson(await recordExternalServiceContract({ project: options.project, contract: await readProjectJson(options.project, options.contractPath, "--contract") }));
    return;
  }
  if (command === "external:contract:show") { printJson(await readExternalServiceContract({ project: options.project, id: options.id })); return; }

  if (command === "code:run:start") {
    printJson(await startCodeRun({ project: options.project, workItemId: options.id, unitPath: options.unit, maxRounds: options.maxRounds }));
    return;
  }

  if (command === "code:run:show") {
    const run = await readCodeRun(options.project, options.id);
    const workspace = await resolveProject(options.project);
    const item = (await getWorkItem(workspace, options.id).catch(() => null))?.item ?? null;
    // `routing_trace` reconstruye qué se decidió y por qué sin leer conversaciones.
    printJson({ ...run, routing_trace: buildRunTrace(run, { item, delegations: await listDelegations(workspace) }) });
    return;
  }

  // Alias del brief de developer: el mismo prompt que registra develop, más
  // los esquemas de lo que tiene que leer.
  if (command === "code:run:brief") {
    printJson(await roleBrief({ project: options.project, role: "developer", id: options.id, budget: options.budget }));
    return;
  }

  // La guía es texto para leer, no un documento: se imprime tal cual.
  if (command === "flash:start") {
    printJson(await startFlash({ project: options.project, request: options.request, requestedBy: options.requestedBy }));
    return;
  }
  if (command === "flash:brief") {
    printJson(await briefFlash({ project: options.project, id: options.id, agentId: options.agentId, instruction: options.instruction,
      paths: options.paths, test: options.tests.at(-1), deploy: options.deploy }));
    return;
  }
  if (command === "flash:deliver") {
    printJson(await deliverFlash({ project: options.project, id: options.id, agentId: options.agentId, summary: options.summary }));
    return;
  }
  if (command === "flash:deploy") {
    printJson(await deployFlash({ project: options.project, id: options.id, agentId: options.agentId, apply: Boolean(options.apply) }));
    return;
  }
  if (command === "flash:verify" || command === "flash:audit") {
    const review = command === "flash:verify" ? verifyFlash : auditFlash;
    printJson(await review({ project: options.project, id: options.id, agentId: options.agentId, verdict: options.verdict, notes: options.notes }));
    return;
  }
  if (command === "flash:commit") {
    printJson(await commitFlash({ project: options.project, id: options.id, agentId: options.agentId, apply: Boolean(options.apply) }));
    return;
  }
  if (command === "flash:show") { printJson(await showFlash({ project: options.project, id: options.id })); return; }
  if (command === "flash:list") { printJson(await listFlashes({ project: options.project, open: Boolean(options.open) })); return; }

  if (command === "tools:status") { printJson(await toolsStatus()); return; }
  if (command === "isolation") {
    printJson(await setIsolation({ project: options.project, mode: options.positional, apply: Boolean(options.apply) }));
    return;
  }
  if (command === "tools:ensure") {
    printJson(await ensureTools({ project: options.project, tools: [options.positional ?? "docker"], apply: Boolean(options.apply) }));
    return;
  }

  if (command === "guide") {
    const guide = await readGuide({ project: options.project, topic: options.positional });
    if (guide.content) process.stdout.write(guide.content);
    else printJson(guide);
    return;
  }

  if (command === "brief") {
    printJson(await roleBrief({ project: options.project, role: options.role, id: options.id, budget: options.budget }));
    return;
  }

  if (command === "code:run:try") {
    printJson(await tryAcceptance({ project: options.project, id: options.id, agentId: options.agentId,
      claimId: options.claimId, delegationId: options.delegationId }));
    return;
  }

  if (command === "code:run:develop") {
    const response = await readProjectJsonInput(options.project, options.response, "response");
    printJson(await recordDeveloperRound({ project: options.project, id: options.id, agentId: options.agentId,
      claimId: options.claimId, delegationId: options.delegationId,
      model: options.model, response: response.value, cliInputPaths: [response.relativePath] }));
    return;
  }

  if (command === "code:run:escalate") {
    printJson(await escalateCodeRun({ project: options.project, id: options.id, agentId: options.agentId,
      claimId: options.claimId, delegationId: options.delegationId, reason: options.reason }));
    return;
  }
  if (command === "code:run:recover") {
    printJson(await recoverCodeRun({ project: options.project, id: options.id, agentId: options.agentId,
      claimId: options.claimId, delegationId: options.delegationId, reason: options.reason }));
    return;
  }

  if (command === "code:run:debug:open") {
    printJson(await openDebuggingTask({ project: options.project, id: options.id, claimId: options.claimId, reason: options.reason }));
    return;
  }

  if (command === "code:run:debug") {
    const diagnosis = await readProjectJsonInput(options.project, options.diagnosis, "diagnosis");
    printJson(await recordDebuggerRound({ project: options.project, id: options.id, agentId: options.agentId,
      claimId: options.claimId, delegationId: options.delegationId,
      model: options.model, diagnosis: diagnosis.value, cliInputPaths: [diagnosis.relativePath],
      scopeAuthorization: options.scopeAuthorization
        ? await readProjectJson(options.project, options.scopeAuthorization, "scope-authorization")
        : null,
      outcome: options.outcome }));
    return;
  }

  if (command === "code:block:show") {
    printJson(await blockAuditState(await resolveProject(options.project), options.block));
    return;
  }

  if (command === "code:block:audit") {
    printJson(await auditBlock({ project: options.project, block: options.block, agentId: options.agentId, claimId: options.claimId,
      delegationId: options.delegationId, model: options.model,
      checkResults: options.checkResults ? await readProjectJson(options.project, options.checkResults, "check-results") : undefined }));
    return;
  }

  if (command === "code:block:diagnose") {
    const diagnosis = await readProjectJsonInput(options.project, options.diagnosis, "diagnosis");
    printJson(await diagnoseBlock({ project: options.project, block: options.block, agentId: options.agentId, claimId: options.claimId,
      delegationId: options.delegationId, model: options.model, diagnosis: diagnosis.value, culprit: options.culprit }));
    return;
  }

  if (command === "code:run:log") {
    printJson(await readCodeRunLog(options.project, options.id));
    return;
  }

  if (command === "uninstall") {
    printJson(await uninstallGenerated(options));
    return;
  }

  throw new Error(`Comando desconocido: ${command}`);
}

export async function main(args = process.argv.slice(2)) {
  return runCli(args);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => reportCliError(error, process.argv.slice(2)));
}
