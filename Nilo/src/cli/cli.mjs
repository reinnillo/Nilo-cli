import { buildInstallPlan, applyInstallPlan, readHarnessConfig } from "#install/install";
import { doctor } from "#validation/doctor";
import { validateProject } from "#validation/validate";
import { addWorkItem, addWorkItemFromSpec, getWorkItem, listWorkItems, reportWorkDefinition, reviewWorkItems } from "#work/work-items";
import { showWorkItem } from "#work/work-show";
import { applyNextEffects, nextDetail, recordNextTurn } from "#work/next";
import { reusableNextDecision } from "#work/next-reuse";
import { writeDecision } from "#work/reservations";
import { updateWorkUnit } from "#work/work-update";
import { expandBlockScope } from "#work/block-scope";
import { splitInitiative } from "#work/work-split";
import { quickRequest } from "#work/quick-request";
import { removeWorkUnit } from "#work/work-remove";
import { agentMode, projectForAgent } from "#cli/agent-output";
import { buildRunTrace } from "#execution/routing-trace";
import { roleBrief } from "#agents/briefs";
import { readGuide } from "#agents/guides";
import { agentIntegrationStatus, removeAgentIntegration, syncAgentIntegration } from "#agents/hooks";
import { uiPathsCommand } from "#work/ui-paths";
import { configureDeploy, runDeploy } from "#execution/deploy";
import { credentialsHook, runCredentials } from "#agents/caller-identity";
import { absenceReport, autonomyHook } from "#agents/relay";
import { projectView } from "#view/project-view";
import { foregroundView, launchView, stopView } from "#view/launch";
import { exportView } from "#view/export";
import { openInBrowser } from "#view/browser";
import { configureAutonomy } from "#agents/relay-state";
import { autonomyStatus, installAutonomy, setupAutonomy, setInspection, uninstallAutonomy } from "#autonomy/autonomy";
import { runInspection } from "#knowledge/inspection";
import { startInspectionExplore } from "#knowledge/inspection-explore";
import { decideInspection, triageInspection } from "#knowledge/inspection-triage";
import { activateAutonomy, deactivateAutonomy } from "#autonomy/activation";
import { wakeRuns } from "#autonomy/wake-records";
import { UNATTENDED_ENV } from "#autonomy/machine";
import { runWake } from "#autonomy/wake";
import { probeBeat, runWakeProbe } from "#autonomy/install-probe";
import { initHub, joinHub, publishHub } from "#hub/commands";
import { publishHubContract, readHubContract } from "#hub/contracts";
import { showHub } from "#hub/hub-index";
import { deliverPart, shareInitiative } from "#hub/shares";
import { hubReport } from "#hub/report";
import { launchUnattended, superviseUnattended, takeoverUnattended } from "#autonomy/unattended";
import { recordSubagentMetrics, summarizeSubagentMetrics } from "#runtime/subagent-metrics";
import { recordSessionUsage } from "#runtime/session-usage";
import { trackSubagent } from "#runtime/live-subagents";
import { setOwnerProfile, showOwnerProfile } from "#governance/owner-profile";
import { applyGitIdentity, checkGitIdentity, gitCredential, guardGitIdentity, installGitHooks, showGitIdentity } from "#install/git-identity";
import { unitRoleStatus } from "#agents/role-requirements";
import { commentFeedback, listFeedback, removedPublish, sendFeedback, showFeedback } from "#runtime/harness-feedback";
import { runUpdate } from "#runtime/self-update";
import { memoryStatus, removeMemory, searchMemory, showMemory, syncMemoryIndex, writeMemory } from "#knowledge/memory";
import { addNote, closeNote, listNotes, relatedNotes, reopenNote, reviewNotes, searchNotes, showNotes } from "#knowledge/notes";
import { importNote, importReport, restoreImport } from "#knowledge/note-import";
import { cancelMemoryReview, checkMemorySources, finishMemoryReview, memoryReviewBrief, memoryReviewHistory, prepareMemoryReview, recoverMemory, restoreMemoryReview, showMemoryReview } from "#knowledge/memory-maintenance";
import { PROBE_HOST_RETIRED, parseProbeParams, probeCatalog, runProbe } from "#knowledge/probes";
import { applyExploration, classifyExploration, startExploration, verifyExploration } from "#knowledge/explore";
import { writeExplorationReport } from "#knowledge/exploration-report";
import { annotateExplorationFinding, listExplorationFindings, readExplorationFinding, recordExplorationFinding } from "#knowledge/findings-ledger";
import { pauseStreams, resumeStream } from "#work/stream-pause";
import { archiveDoneWork, assignStream, listStreams, readWorkPlan, rebuildWorkIndex, reconcileWorkTree, searchWork, setInitiativePriority, verifyWorkTree, writeWorkPlan } from "#work/work-plan";
import { recordPlanAudit } from "#work/plan-audit";
import { lintPlan } from "#work/plan-lint";
import { inspectEnvironment } from "#install/environment";
import { bindClaim, claimBlock, claimHook, claimWorkItem, listClaims, releaseAgentClaims, releaseBlockClaim, releaseClaim } from "#work/claims";
import { generateCurrent, renderCurrentHandoff, writeHandoff } from "#work/handoff";
import { recordRoleOutcome } from "#work/history";
import { readHistory } from "#work/history-store";
import { answerHumanGate, declareQuestions, listHumanGates } from "#work/human-gate";
import { recordDecision } from "#work/role-decision";
import { collectMetrics } from "#runtime/metrics";
import { flowMetrics } from "#runtime/flow-metrics";
import { acceptFindingLimitation, createFinding, listFindings, resolveFinding, verifyFindings } from "#governance/findings";
import { checkFailures, dismissFailures, listFailures } from "#quality/failure-checks";
import { addQualityValidation, listQualityValidations, removeQualityValidation } from "#quality/quality-validations";
import { uninstallGenerated } from "#install/uninstall";
import { VERSION } from "#core/version";
import { qualityDoctor } from "#quality/quality-doctor";
import { agentRuntimeDoctor, createDelegation, declareSubagentCapability, listAgentSessions, listRoles, roleMatrixDoctor, sessionHook } from "#agents/agents";
import { completeDelegation, confirmDelegationLaunch, launchHook, listDelegations, readAgentSession, resetMemoryContext } from "#agents/delegation-store";
import { externalRunStatus, listExternalAgents, planExternalNeed, runExternalAgent, superviseExternalRun } from "#agents/external-agents";
import { applyUpgrade, rollbackUpgrade, verifyBackup } from "#install/migrations";
import { filesystemDoctor } from "#validation/filesystem-doctor";
import { blockCheckTemplate, diagnoseBlock } from "#execution/block-audit";
import { blockRunStatus, launchBlockRun, launchDeliveredBlock, launchReadyUnits, superviseBlockRun } from "#execution/block-run";
import { blockOf } from "#work/blocks";
import { blockAuditState } from "#work/block-state";
import { developerBrief, openDebuggingTask, readCodeRun, readCodeRunLog, recordDebuggerRound, recordDeveloperRound, recoverCodeRun, escalateCodeRun, startCodeRun, tryAcceptance } from "#execution/code-run";
import { reviewCodeUnit } from "#execution/code-unit";
import { readExternalServiceContract, recordExternalServiceContract, validateExternalContractsForUnit } from "#knowledge/external-service-contracts";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { readJson, sha256 } from "#core/json";
import { cliInputPath, containingProject, exists, resolveInstallTarget, resolveProject } from "#core/paths";
import { ECOSYSTEM_LOCATOR } from "#install/release-16-migration";
import { scmCommit, scmStatus, useScmProvider } from "#install/scm-provider";
import { fileURLToPath } from "node:url";
import { setModelProfile, showModelProfile } from "#agents/model-profile";
import { refreshObservations, roleExecutorProviders } from "#agents/role-executor";
import { EXTERNAL_ENV, ROLE_AGENT_ENV } from "#agents/roles";
import { assertWorkSession, setSessionPurpose } from "#agents/session-purpose";
import { SESSION_ENV } from "#work/planning-authority";
import { hostOutput, toolDecision } from "#agents/tool-policy";
import { answerAutonomyOffer } from "#autonomy/offer";
import { applyArchitecture, proposeArchitecture, showArchitecture } from "#work/architecture-gate";
import { structureCheck } from "#quality/structure";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const help = `Nilo ${VERSION}

Uso:
  nilo init [--project PATH] [--name NAME] [--scm git|none] [--dry-run]
  nilo mount [mismas opciones que init]
    Sin --scm, git si la raiz es la de un repositorio y none (instantaneas de Nilo en .Nilo/scm/) si no hay
    ninguno; dentro de un repositorio que no empieza en la raiz, se instala en su raiz o se pide --scm none.
    Al terminar dice lo que falta del entorno (Node 20, git, GitHub CLI), para que lo usa Nilo y como tenerlo;
    no instala herramientas. Una instalación nueva se explora antes de cualquier otro trabajo (nilo explore).
  nilo scm:use --provider git|none [--project PATH]
    Cambia el control de versiones del proyecto. none toma la instantanea base de lo que hay, salvo lo que
    reservan las units en marcha, que cuenta como cambio suyo; git exige que la raiz sea la de un repositorio.
  nilo scm:status [--project PATH]
    El control de versiones, su cabeza (commit o instantanea) y lo que esta sin congelar fuera de .Nilo;
    con repos anidados, agrupado por el repo que contiene cada ruta y su proveedor (repositories).
  nilo scm:commit --path PATH [--path PATH] --summary TEXT [--project PATH]
    Congela esas rutas tal como estan, y solo ellas, cada una en el repo que la contiene: un commit por repo
    git y una instantanea en la raiz sin git. Con repos anidados, commits dice que commit hizo cada repo. Sin git,
    un fichero de credenciales (.env*, claves privadas) es entorno y no se congela (SCM-PATH-EXCLUDED), y HEAD
    y las instantaneas llevan su diario: lo cambiado fuera de la CLI se rechaza con SCM-STORE-OUT-OF-BAND.
  nilo doctor [--project PATH] [--probe]
    Con --probe repite la prueba de instalacion de la autonomia a traves del timer y la guarda.
  nilo validate [--project PATH] [--scope global-health|integrity]
  nilo agents:integration [--project PATH] [--apply] [--remove]
    Integracion de agente con Claude Code, activa por defecto (init la instala y upgrade la activa): hooks que
    reinyectan el estado de next al abrir sesion (incluido tras /clear), en cada turno y antes de compactar; un
    gate que consulta el write_set al editar (deniega fuera con el comando que lo resuelve y deja al host decidir
    lo demas; nunca pregunta ni autoaprueba); la autonomia de la sesion (sigue sin el propietario mientras el trabajo avance); el indice
    comun de .Nilo/memory al iniciar agentes; la statusline que mide el contexto real; los comandos de
    Nilo autorizados con una regla por shell, Bash(nilo:*) y PowerShell(nilo *); y el env de los agentes. Todo va a
    .claude/settings.local.json, que lleva rutas de esta maquina y no se comparte; de .claude/settings.json se
    quitan las entradas de Nilo y se conserva lo ajeno, y de .mcp.json el servidor nilo de antes de 17.0.0. Una
    statusline previa se guarda y --remove la restaura; la ruta de memoria que escribio Nilo se retira al actualizar.
    Para Codex escribe .codex/hooks.json (autonomia y apertura de sesion; va al .gitignore) y, en
    .codex/config.toml, [features] default_mode_request_user_input = true y [shell_environment_policy.set]
    NILO_PROVIDER = "codex", sin tocar lo ajeno. Codex los carga en un proyecto de confianza y tras aprobarlos
    en /hooks (otra vez si cambian). En Codex el PreToolUse protege escritura y Git; la identidad y credenciales
    de un run de rol salen de su entorno. No hay reanclaje por turno ni registro equivalente de subagentes.
  nilo agents:hooks:sync [--project PATH] [--apply]
    Alias de agents:integration.
  nilo report [--project PATH]
    Parte de ausencia: units que cambiaron, commits, preguntas del Human-Gate sin responder y paso actual desde la
    ultima vez que el propietario escribio. Sale del estado de Nilo y de git, no de la conversacion. Incluye la
    autonomia: la lista autorizada, los despertares de nilo wake, lo que hizo cada sesion desatendida y los
    tokens de cuenta a punto de caducar.
  nilo agents:autonomy [--project PATH] [--on|--off] [--presence-minutes N]
    Activa o desactiva el trabajo autonomo del proyecto y fija cuantos minutos sin mensajes del propietario
    cuentan como ausencia (10 por defecto). Sin flags, muestra la configuracion.
  nilo autonomy:hook [--project PATH]
    Uso interno del hook de autonomia (Claude Code y Codex): lee la entrada del hook por stdin y escribe su respuesta.
    En UserPromptSubmit registra la presencia del propietario y anade lo que la memoria sabe de su mensaje; en Stop
    hace seguir a la sesion con el paso de next.
  nilo autonomy:setup --initiatives ID[,ID...] [--type server|pc] [--account PROVEEDOR:CUENTA] [--project PATH]
    Todo lo de la maquina en un paso, para la sesion cuando el propietario dice que si: el tipo (el dado o el detectado),
    la cuenta (la dada o la de la CLI de la sesion, :default), comprobada antes de instalar; el registro y el timer
    con su PATH, su linger y su prueba (si falla, se detiene), y la lista autorizada. Se niega en una sesion desatendida.
  nilo autonomy:offer --decline|--later [--project PATH]
    La respuesta del propietario a la propuesta de autonomia de next (autonomy_offer): --decline no la vuelve a
    proponer en el proyecto; --later la propone de nuevo a los 7 dias. La corre la sesion, no el propietario.
  nilo autonomy:install --type server|pc --account PROVEEDOR:CUENTA [--token-created FECHA] [--project PATH]
    Registra el proyecto en esta maquina (NILO_HOME/machine.json) con la cuenta de IA con que trabaja (claude:cuenta-a,
    codex:default; sin tokens: el de cada cuenta lo pone el propietario en NILO_HOME/accounts/PROVEEDOR@CUENTA.env) y
    escribe el timer del sistema que corre nilo wake: systemd con Persistent=true en Linux, el Programador de tareas en
    Windows, launchd en macOS. Reinstalar no duplica. Instalar no activa la autonomia. NILO_WAKE_DISABLED=1 en el entorno
    o en NILO_HOME/autonomy.env la apaga por encima de todo. --token-created AAAA-MM-DD registra cuando generaste el
    token de la cuenta (claude setup-token dura un ano): doctor y el parte avisan desde 30 dias antes. No hay umbral de
    uso del plan: Claude Code no lo expone a un proceso; la autonomia puede consumir el cupo disponible.
  nilo autonomy:uninstall [--project PATH]
    Quita el proyecto del registro; sin proyectos, quita tambien el timer y el registro.
  nilo autonomy:inspect:on [--project PATH]
    Enciende la inspeccion diaria del proyecto registrado (apagada por defecto y al instalar; reinstalar conserva lo
    elegido). Es un vigilante aparte: corre una vez al dia aunque la autonomia de initiatives este apagada, sin
    escribir codigo ni commitear (sus permisos se lo niegan) y sin crear trabajo: deja el resumen para que el
    propietario decida (inspect:decide). Activar la autonomia no la enciende. Un proyecto sin registrar es un error.
    Se niega en una sesion desatendida.
  nilo autonomy:inspect:off [--project PATH]
    Apaga la inspeccion diaria del proyecto: wake no la lanza y la sesion de inspeccion en curso termina en el
    siguiente latido de su supervisor. Los hallazgos y la initiative de mantenimiento ya creados se quedan. Se niega
    en una sesion desatendida.
  nilo autonomy:on --initiatives ID[,ID...] [--dry-run] [--project PATH]
    Autoriza las initiatives indicadas, en ese orden, para la sesion desatendida: trabaja la primera con algo ejecutable
    y pasa a la siguiente solo mientras una espera al propietario. Al terminar la lista se apaga sola; sin final de
    hora, puede gastar el cupo disponible (el tope por sesion, la pausa por cupo y autonomy:off la frenan). Rechaza
    --daily, --zone y las fechas (AUTONOMY-SCHEDULE-RETIRED). Se niega en una sesion desatendida. La respuesta trae
    preview: las units del primer lote (con el tope de lo desatendido), su rol, modelo y esfuerzo, y los tokens medios
    por unit terminada de ese rol (o sin datos); con --dry-run da solo eso, sin encender nada.
  nilo autonomy:takeover --session-id ID [--project PATH]
    El relevo: sigues tu con lo que hacia la sesion desatendida. Su supervisor la termina en el siguiente latido, lo que
    dejo a medias (claims de sus subagentes, delegaciones abiertas) se suelta para que tu sesion lo retome, sus
    initiatives pasan a tu sesion y la respuesta trae el paso de next donde quedo. Tu chat abierto no la detiene: solo
    esto o autonomy:off. Se niega en una sesion desatendida y sin una desatendida viva.
  nilo autonomy:off [--project PATH]
    Apaga la autonomia del proyecto; la sesion en curso termina en el siguiente latido. Solo lo hace el propietario.
  nilo initiative:priority --initiative ID --priority N|none [--project PATH]
    La prioridad de una initiative, la fija el propietario: del 1 (lo primero) al 9, o none para quitarla. Una
    initiative sin prioridad va detras de las que la tienen; a igual prioridad, por id. next trabaja en ese orden y
    wake elige entre proyectos con la misma regla. Reescribir el arbol no la cambia, y se niega en una sesion
    desatendida: si el orchestrator cree que debe cambiar, lo pregunta en el Human-Gate.
  nilo stream:list [--project PATH]
    Los frentes (las initiatives que nacieron de un mismo pedido), cada uno con sus initiatives y las units cerradas
    sobre el total. Una initiative anterior sin frente es un frente de una hasta que se agrupe.
  nilo stream:assign --stream ID [--title TEXT] --initiatives A,B [--project PATH]
    Agrupa initiatives existentes en un frente, nuevo (con --title) o existente. Se aplica cuando el propietario
    confirma la agrupacion.
  nilo stream:pause --stream ID[,ID...] | --all [--except ID] [--reason TEXT] [--session-id ID] [--project PATH]
    Pausa frentes, del propietario y en una sesion atendida: salen de next para todas las sesiones, de CURRENT.json,
    de la autonomia y de wake, sin tocar sus units; lo reclamado termina su paso. next, report, stream:list y la vista
    los ensenan en pausa con su avance, desde cuando y por que. --all pausa todos los activos salvo --except, cuando
    algo urgente pasa delante; cada uno se retoma con stream:resume.
  nilo stream:resume --stream ID [--project PATH]
    Retoma un frente en pausa: vuelve a next con sus units como quedaron.
  nilo wake
    El tick que corre el timer del sistema, sin modelo: con la autonomia activa, sin el
    apagado de administrador, en una PC inactiva y enchufada, y por proyecto sin el propietario presente, con la
    cuenta sin pausa y con trabajo ejecutable en next, abre una sesion desatendida (claude -p o codex exec con la
    cuenta del proyecto) supervisada como un run, con el tope de tiempo de la maquina. Sin trabajo
    de initiatives, con la inspeccion del proyecto encendida (autonomy:inspect:on) y vencida (una vez al dia; tras un
    apagado, una sola), abre la sesion de inspeccion, que su supervisor termina si se apaga la
    inspeccion; si no, el motivo es inspect-off o inspect-not-due, u owner-waiting si lo ejecutable espera respuestas
    del propietario (con sus initiatives y preguntas), o budget si el automatico llego al corte de agent_runtime.budget
    (no lanza nada hasta que lo gastado sale de la ventana). Deja un registro de cada despertar en NILO_HOME/wake.
  nilo wake --probe
    La prueba de instalacion: la corre la unidad hermana del timer, con su entorno. No decide ni lanza trabajo:
    resuelve la CLI de cada cuenta registrada y nilo, y desacopla un hijo que late tras terminar wake.
    autonomy:install la arranca y guarda su resultado.
  nilo wake:probe-beat --wake-pid PID --after-ms MS
    Uso interno: el hijo de la prueba de instalacion. Espera a que termine wake, deja pasar MS y escribe su latido.
  nilo unattended:supervise --run SESION [--project PATH]
    Uso interno: el supervisor desacoplado de una sesion desatendida (late, la termina si se apaga la autonomia o
    entra el propietario y deja su final).
  nilo wake:runs [--since FECHA] [--project PATH]
    Los despertares de nilo wake, del mas reciente al mas antiguo (los 20 ultimos sin --since): su resultado
    (skipped, launched o failed), el motivo de cada proyecto y la sesion desatendida que lanzo.
  nilo autonomy:status
    La maquina: su tipo, cada proyecto con su cuenta, su lista autorizada y su inspeccion, el timer y el apagado
    de administrador.
  nilo hub:init --remote URL [--project PATH]
    Crea el hub en un repo Git privado vacio y une esta maquina: el clon vive en NILO_HOME/hub y la configuracion en
    NILO_HOME/hub.json. El hub es la memoria comun de las maquinas del propietario: cada una escribe solo sus rutas
    (nodes/MAQUINA, projects/PROYECTO de los que es casa, el encargo de sus initiatives compartidas y sus partes) y
    nada con forma de secreto. Con --project, publica tambien ese proyecto. Un remoto con historia ya es un hub:
    hub:join. Se niega en una sesion desatendida.
  nilo hub:join --remote URL [--project PATH]
    Clona el hub y une esta maquina con su ficha; cada maquina usa su propia clave de despliegue, revocable sola. Un
    remoto vacio todavia no es un hub: hub:init. Se niega en una sesion desatendida.
  nilo hub:sync [--project PATH]
    Baja lo de las demas maquinas y sube lo propio: commitea solo sus rutas, rebasa sobre el remoto y, si otra maquina
    subio entre medias, vuelve a bajar y rebasar. Un cambio fuera de sus rutas o con material sensible se rechaza
    antes de commitear (HUB-SYNC-REFUSED). Con --project, anade ese proyecto a los que publica esta maquina.
  nilo initiative:share --initiative ID --part PROYECTO --objective TEXT --session-id ID [--contract ID] [--project PATH]
    Comparte una initiative local con un proyecto de otra maquina del hub: deja en el hub el encargo de su parte
    (initiatives/PROYECTO.INITIATIVE/request/PARTE.json), con el objetivo y el contrato que se espera que publique.
    Esta maquina no entra en la otra ni planifica por ella: la otra lo toma en su wake y lo trabaja con su propia
    cuenta. Repetirlo igual no cambia nada; con otro objetivo o contrato es un encargo nuevo (otra revision), que es
    como se corrige un contrato que no sirve. Devuelve la dependencia part:COMPARTIDA/PARTE que una unit de la
    initiative pone en su depends_on para esperar la entrega.
  nilo hub:part:deliver --share ID --session-id ID [--contract ID] [--project PATH]
    La parte marca su entrega, con la sesion de su orchestrator: si el encargo esperaba un contrato, tiene que estar
    publicado por este proyecto en el hub (hub:contract:publish) y se entrega con su huella. Publica el estado de la
    parte; en la maquina del coordinador, las units que la esperaban (depends_on part:COMPARTIDA/PARTE) quedan listas.
    Mientras no entrega, cada sincronizacion publica en que esta: trabajando, en pausa hasta X o esperando al
    propietario, y next del coordinador lo dice.
  nilo hub:report
    El parte de todas las maquinas, desde cualquiera: baja lo ultimo del hub (sin red, lo ultimo que bajo, y lo dice)
    y junta lo que cada una publico en su ficha: las preguntas del Human-Gate que esperan al propietario en sus
    proyectos, con en que maquina se responden, y su parte (autonomia, despertares y sesiones desatendidas).
  nilo hub:show [--machine ID] [--project-id ID] [--contract PROYECTO/ID]
    El detalle del hub, de lo ultimo que bajo esta maquina: la ficha entera de una maquina o de un proyecto, o un
    contrato; sin flags, el indice entero (una linea por maquina, proyecto y contrato). Al abrir sesion, SessionStart
    inyecta ese indice dentro de un presupuesto fijo y nombra lo que no cupo («N mas: nilo hub:show»).
  nilo hub:contract:publish --id ID --from FILE [--project PATH]
    El proyecto que expone publica en el hub el contrato de lo que ofrece a otros proyectos (FILE: un objeto JSON
    con lo que el consumidor necesita: operacion, peticion y respuesta, identidad, autorizacion, red), con la
    revision de su codigo y la huella de su contenido. Republicar lo mismo no cambia nada; otra revision lo
    reemplaza y quien lo anclo lo ve como cambio. Nada con forma de secreto (HUB-SENSITIVE).
  nilo hub:contract:read --project-id ID --id ID [--pin] [--project PATH]
    Lee del hub el contrato de otro proyecto (antes baja lo ultimo; sin red, lo ultimo que bajo) y comprueba su
    huella: uno alterado no valida (HUB-CONTRACT-TAMPERED). --pin lo ancla en .Nilo/knowledge/hub-contracts; uno
    ya anclado con otra huella no se pisa (HUB-CONTRACT-PINNED): el cambio se revisa antes.
  nilo owner:show [--project PATH]
    Perfil efectivo del propietario: usuario (~/.nilo/OWNER.md, o NILO_HOME) fusionado con el del
    proyecto (.Nilo/OWNER.md), su estado (absent|empty|confirmed|drift), identidad, contacto y redes.
  nilo owner:set --scope user|project [--field CLAVE --value VALOR | --from FILE] [--apply] [--project PATH]
    Unica via de escritura del perfil: conserva la prosa y registra el hash del frontmatter. VALOR se
    lee como JSON si lo es (null borra el campo); CLAVE admite puntos (accounts.trabajo). --from lee un
    objeto JSON de la instalacion y valida todos los cambios juntos. Sin --apply muestra una vista previa.
    Sin --field ni --from reconfirma el contenido actual tras revisar una edicion que causo deriva.
    El perfil del proyecto es privado: Git debe ignorarlo y no rastrearlo si contiene datos personales.
    El perfil no aporta identidad a quien aprueba: sin --approved-by, la decision
    queda a nombre del agente del claim o de --agent-id (approver.source: flag|agent).
  nilo git:identity:show [--repository PATH] [--project PATH]
    Con varios repos bajo la instalacion, uno por repo (--repository, una ruta dentro de uno, lo acota).
    Que cuenta de GitHub es duena de este repo y por que (git_account del proyecto, o la primera regla del
    perfil de usuario por remoto, ruta o defecto), la configuracion efectiva con su ambito y si gh tiene
    sesion para ese login. Nunca imprime tokens.
  nilo git:identity:apply [--repository PATH] [--project PATH] [--apply]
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
  nilo git:identity:check [--repository PATH] [--project PATH] [--apply]
    Lista los commits sin publicar (@{upstream}..HEAD o, sin upstream, los que ningun remoto alcanza) cuyo
    autor o committer no es la cuenta del repo, y propone corregirlos con un rebase que los reescribe con esa
    identidad. Solo lo aplica con --apply y el arbol limpio. Los ya publicados se informan y no se tocan.
  nilo git:identity:guard --hook pre-commit|pre-push|claude [--command TEXT] [--agent-id ID --session-id ID] [--repository PATH] [--project PATH]
    La comprobacion que ejecutan esos hooks y el de Claude; no la invoca el agente.
  nilo next [--project PATH] [--session-id ID] [--transcript PATH] [--context-tokens N --context-limit N] [--write-path PATH [--agent-id ID]] [--compact] [--full] [--detail SECCION]
    Responde "que toca ahora": unit activa, claim, bloqueos y el comando exacto
    siguiente, calculado del estado persistido. Es la fuente de verdad del agente
    y reemplaza inferir el paso desde la documentacion. Una unit retenida por una
    pregunta del Human-Gate no se elige mientras haya otro trabajo.
    --session-id identifica esta conversacion: sin el, next no atribuye una sesion historica ni su autoridad.
    --write-path anade el veredicto del gate de escritura para esa ruta (allow|deny), sin registrar nada; sin --agent-id, el del orchestrator.
    --compact (o NILO_AGENT=1) da el estado en JSON de una linea, sin ruta absoluta
    ni textos fijos (precedencia y politica de sesion). --full devuelve el payload completo.
    En la compacta, lo de otras initiatives (bloqueos, units en curso, bloques, dependencias) va contado en
    elsewhere; --detail blockers|in_flight|blocks|external_needs|blocked_dependencies da esa seccion entera.
  nilo memory:add --name SLUG --description TEXT --body TEXT [--type user|feedback|project|reference] [--path PATH]
    [--topic TEMA] [--core] [--project PATH]
    Escribe o reescribe una entrada de la memoria del proyecto (.Nilo/memory/SLUG.md) y rehace MEMORY.md, la vista
    que Nilo entrega al iniciar agentes. Cada --path (repetible) es una fuente que el hecho cita: se guarda con su
    sha256, y reescribir la entrada lo renueva. Rechaza secretos y una descripcion que ya tiene otra entrada
    (MEMORY-DUPLICATE), y devuelve en similar las tres mas parecidas: si una dice lo mismo, actualiza esa con su
    nombre y borra la nueva. Un parecido no prueba equivalencia. La memoria no tiene tope: la vista lleva el nucleo (lo fijado con --core, las preferencias
    --type feedback y lo del propietario --type user) y el mapa de temas; lo demas se busca con memory:search.
    Cada entrada tiene un tema: --topic, o el repo bajo la raiz que contiene sus fuentes (varios: ecosistema;
    sin fuentes: general). Es la unica forma en que un agente escribe la memoria: el gate le deniega Edit y Write ahi.
  nilo memory:list [--project PATH]
    Cada entrada con su tipo, sus fuentes y si esta obsoleta o sus fuentes cambiaron; las descripciones repetidas
    son candidatas, no prueba de equivalencia; tambien muestra cuanto
    ocupa la vista que se entrega y que deja fuera. El PASS de un bloque marca obsoletas las entradas que
    citan lo que commitea si su contenido cambio, y next propone ponerlas al dia. Da tambien cuantas hay de cada tema.
  nilo memory:search "CONSULTA" [--topic TEMA] [--type user|feedback|project|reference] [--max N] [--project PATH]
    Busca en la memoria por nombre, descripcion, tema, rutas citadas y cuerpo, sin mayusculas ni acentos: cada
    resultado con su linea del indice, su tema y si esta obsoleta, y cuantas coinciden de cada tema (--max, 10).
  nilo memory:show NOMBRE... [--project PATH]
    Cada entrada entera, leida de su fichero, con su tema y sus fuentes.
  nilo memory:sync [--project PATH]
    Rehace el catalogo, el indice de busqueda y MEMORY.md desde las entradas sin cambiar sus contenidos.
  nilo memory:recover [--project PATH]
    Recupera una transaccion interrumpida sin sobrescribir cambios ajenos.
  nilo memory:review [--project PATH]
    Prepara o muestra la revision pendiente de memorias y sus fuentes. Compara cada entrada con sus vecinas mas
    parecidas de toda la memoria: primero las cambiadas y las de fuentes cambiadas, luego las demas por turno, y
    coverage.round dice cuanto lleva la vuelta y cuantas pasadas faltan. Un par ya juzgado no vuelve mientras
    ninguna de las dos ni sus fuentes cambien. Sin candidatos, termina sin llamar a un agente.
  nilo memory:review:check [--project PATH]
    Comprueba un lote acotado de fuentes como maximo una vez por hora, sin llamar a un agente.
  nilo memory:review:finish --response PATH [--project PATH]
    Aplica el juicio JSON del agente para cada par, conserva originales y deja dudas y contradicciones sin fusionar.
  nilo memory:review:restore --id ID [--project PATH]
    Restaura los originales de una revision si sus memorias fusionadas no cambiaron desde entonces.
  nilo note:add --title TEXTO --body TEXTO [--kind idea|mejora|error] [--topic TEMA] [--path PATH] [--origin TEXTO]
    [--project PATH]
    Guarda lo que queda para despues (una idea, una mejora o un error que no es prioridad, con lo investigado) como
    una nota en .Nilo/notes/N-NNN-titulo.md, abierta, con su numero y su tema; no es memoria ni un documento. Cada
    --path (repetible) es una fuente que cita, con su sha256. Rechaza secretos. Devuelve en similar las notas
    abiertas mas parecidas: si una trata lo mismo, amplia esa.
  nilo note:add --to N-NNN --body TEXTO [--path PATH] [--origin TEXTO] [--project PATH]
    Anade una observacion con su fecha a una nota que ya existe, en vez de abrir otra.
  nilo note:search "CONSULTA" [--topic TEMA] [--kind idea|mejora|error] [--status abierta|cerrada|todas] [--max N]
    [--project PATH]
    Busca notas por numero, titulo, tema, rutas citadas y cuerpo, sin mayusculas ni acentos; por defecto las abiertas.
  nilo note:list [--topic TEMA] [--status abierta|cerrada|todas] [--project PATH]
    Las notas por tema, con cuantas hay abiertas y cerradas de cada uno, y los numeros repetidos.
  nilo note:show N-NNN... [--project PATH]
    Cada nota entera, con su estado, su cierre y sus fuentes.
  nilo note:close N-NNN --resolved --evidence TEXTO [--path PATH] [--by TEXTO] [--project PATH]
    Cierra una nota como resuelta, con lo que la resolvio y como se comprueba (y las rutas que lo respaldan).
  nilo note:close N-NNN --discarded --reason TEXTO [--by TEXTO] [--project PATH]
    Cierra una nota como descartada, con el motivo.
  nilo note:close N-NNN --duplicate-of N-NNN [--by TEXTO] [--project PATH]
    Cierra una nota como duplicada de otra, que recibe su contenido como observacion.
  nilo note:reopen N-NNN [--by TEXTO] [--project PATH]
    Reabre una nota cerrada; el cierre queda como observacion.
  nilo note:import --memory NOMBRE | --doc RUTA [--title T] [--kind idea|mejora|error] [--project PATH]
    Pasa a una nota (contenido, fuentes y fecha) una entrada de memoria o un documento .md de .Nilo/docs/ que guarda
    algo para mas adelante, y retira el original en la misma operacion, archivado. Lo vigente no se pasa.
  nilo note:import:restore --id import-ID [--project PATH]
    Devuelve el original de un traslado a su sitio, sin sustituir lo que lo ocupe, y descarta su nota.
  nilo note:import:list [--project PATH]
    Los traslados hechos y los restaurados, y el indice de la memoria antes de la revision y ahora.
  nilo note:review [--max N] [--project PATH]
    Pasa por las fuentes de las notas abiertas desde donde quedo la anterior y da hasta 10 notas por comprobar (citan
    un fichero que cambio) con sus fuentes de ahora. Cierra las resueltas con su prueba; a las demas, note:add --to
    con lo comprobado, que renueva sus fuentes y les quita la marca.
  nilo memory:review:cancel --id ID [--project PATH]
    Cancela un juicio pendiente que ya no corresponde a los originales y permite preparar otro.
  nilo memory:review:history [--project PATH]
    Lista las ultimas 100 revisiones y sus identificadores.
  nilo memory:review:show --id ID [--project PATH]
    Muestra el informe de una revision, sus dudas, fusiones y medidas.
  nilo memory:reset-context --session-id ID [--project PATH]
    Descarta la huella de memoria de una sesion; la siguiente reanudacion recibe la vista de apertura otra vez.
  nilo memory:remove --name SLUG [--project PATH]
    Borra una entrada (la que se fundio en otra) y su linea de MEMORY.md.
  nilo explore --session-id ID [--project PATH]
    Abre la exploracion del proyecto con la sesion del orchestrator: la initiative exploracion-proyecto con una unit
    del explorer por grupo de dimensiones (infraestructura: topologia, despliegue y operacion; datos y seguridad;
    codigo: arquitectura, pruebas, metodologia, practicas e interfaz) en un mismo bloque, para lanzarlas en paralelo,
    cada una con las categorias de deteccion de sus dimensiones, sus sondas y la regla de solo lectura (el gate de
    escritura no las deja escribir fuera de .Nilo/), y la unit de planeacion que clasifica la sesion. La corrida queda en .Nilo/exploration/runs.json. Metodo: nilo guide explore.
  nilo explore:classify --session-id ID [--project PATH]
    La sesion del orchestrator lleva al Human-Gate, en un solo lote, cada hallazgo de la
    corrida que muta (una autorizacion) y cada mejora (una decision). Nilo compone cada pregunta de los campos del
    hallazgo, en palabras de todos los dias: que es, la prueba y que pasa si se hace. Las preguntas retienen la unit
    de clasificacion hasta que el propietario responda; el resto del flujo sigue.
  nilo explore:apply --session-id ID [--project PATH]
    Con el lote respondido, la limpieza autorizada entra al plan de exploracion-proyecto: una unit de codigo por tema
    (proxy, programas, definiciones, documentacion, publicado, datos, seguridad, restos) con las rutas de sus
    hallazgos, cuya aceptacion es explore:verify, y una unit de entrega por hallazgo que toca produccion, datos o algo
    vivo, que entrega su programa y su diff. Cada unit nace ligada a su autorizacion; una denegada no crea nada.
  nilo explore:verify --finding H-NNN [--project PATH]
    La aceptacion de una unit de limpieza (--finding repetible): la autorizacion sigue concedida y el efecto se ve.
    Lo publicado sin registrar sigue igual a lo que corre; lo demas cambio o ya no existe. Sale con 1 si no.
  nilo explore:report [--project PATH]
    Genera EXPLORACION.md en la raiz desde los hallazgos y las respuestas del propietario: los problemas reales, lo
    limpiado, lo que espera decision, lo no verificado con lo que falto y las mejoras por gravedad; repetida la
    exploracion, que se resolvio frente a la anterior. No se edita a mano: classify y apply lo regeneran, y next
    propone regenerarlo cuando el registro cambia.
  nilo inspect [--project PATH]
    La capa sin modelo de la inspeccion: corre las validaciones que el proyecto declara y, de cada ecosistema
    detectado, la compilacion, las pruebas y la auditoria de dependencias que no declare (cada orden con su limite de
    tiempo), el detector de material sensible sobre lo versionado y, otra vez, las sondas http que la exploracion ya
    registro contra esta maquina. Cada fallo es un hallazgo con huella en .Nilo/exploration/findings: repetido no se
    duplica, arreglado se resuelve, y uno que el propietario descarto no se reabre si no cambia. No gasta tokens. En
    una sesion desatendida se niega con la inspeccion del proyecto apagada (autonomy:inspect:on).
  nilo inspect:explore --session-id ID [--project PATH]
    La capa con modelo de la inspeccion, con la sesion del orchestrator: abre la initiative inspeccion-proyecto con
    un explorer por grupo que pida el alcance (codigo si algo cambio; el grupo de cada dimension que marco la capa
    sin modelo), cuyo brief lleva solo lo que cambio desde la linea base (el HEAD de la ultima pasada terminada) y lo
    que marco nilo inspect, y la unit que cierra la pasada con su resumen (inspect:triage). Sin cambios y con la capa sin
    modelo limpia no lanza nada; la primera vez, sin nada marcado, solo fija la linea base. Se niega con la
    exploracion o otra inspeccion en el plan, y en una sesion desatendida con la inspeccion del proyecto apagada.
  nilo inspect:triage --session-id ID [--project PATH]
    Cierra la pasada de la inspeccion sin decidir nada, con la sesion del orchestrator: cada hallazgo abierto queda
    pendiente del propietario, el resumen se reescribe en .Nilo/exploration/INSPECCION.md (por gravedad: que, prueba,
    impacto y propuesta) y la pasada con modelo en curso se cierra (su linea base avanza). Ningun hallazgo se vuelve
    trabajo aqui. Lo critico abre ademas un issue (wake). El hook del mensaje del propietario le plantea los
    pendientes una vez por conversacion y por cambio, y next los trae en inspection_pending.
  nilo inspect:decide --finding H-NNN --authorize|--decline|--later [--initiative ID] --session-id ID [--project PATH]
    La decision del propietario sobre un hallazgo que la espera, aplicada por la sesion del orchestrator: autorizado,
    se vuelve una unit del orchestrator que diagnostica y planifica su arreglo en la initiative que el elija
    (mantenimiento si no dice otra; un archivo que acumula, la reorganizacion); descartado, no vuelve mientras su
    detalle no cambie; --later lo deja en una nota (nueva, o la abierta que ya habla de lo mismo) y sale de la
    pregunta con la misma regla. Es la unica via de un hallazgo al trabajo. Se niega en una sesion desatendida.
  nilo explore:probe [--project PATH]
    El catalogo de sondas de la exploracion: cada tipo, que responde, sus parametros y en que plataforma corre.
  nilo explore:probe --type TYPE [--param NOMBRE=VALOR] [--query NOMBRE] [--url URL] [--project PATH]
    Corre la consulta fija de solo lectura del tipo (repos, containers, processes, ports, schedules, proxy, traffic,
    schema, storage, compare, usage, definitions, http, pm2env, db-read, browser) en esta maquina y la registra en .Nilo/exploration/probes/ con
    su id, hora, codigo de salida y el sha256 de su salida. Guarda un resumen y un extracto redactados: ningun secreto
    en claro. Sin Docker, sin permisos o sin logs queda unavailable con su motivo, y no prueba nada. --param
    (repetible) da cada parametro del catalogo. --host se retiro en 22.0.0 (PROBE-HOST-RETIRED): ningun Nilo trabaja
    sobre otra maquina por ssh; esa maquina se inspecciona con su propio Nilo y lo publica en el hub.
    http admite --param fields=RUTA,RUTA sólo en exploration.http_fields por URL exacta. pm2env requiere
    --param process=NOMBRE_O_ID: presencia de variables y booleanos sólo de exploration.flags; sin cuerpo ni entorno.
    db-read --query NOMBRE ejecuta sólo exploration.queries.NOMBRE.command, autorizado por huella en el gate del
    proyecto; cambiar el comando pierde el permiso. Guarda salida redactada y huellas, nunca credenciales.
    browser --url URL exige exploration.browser.domains y el permiso por huella de exploration.browser.command.
    El comando recibe NILO_PROBE_URL y NILO_PROBE_OUT; entrega screenshot.png, console.json, failed-requests.json
    y accessibility.json. Guarda captura local, JSON redactados y huellas; si falta un fichero queda unavailable.
  nilo explore:finding --from FILE [--id H-NNN] [--agent-id ID] [--project PATH]
    Registra un hallazgo de la exploracion (o, con --id, reescribe uno que aun no esta en el Human-Gate). FILE trae
    dimension, category, class, severity, subject, title, proof, consequence, impact, action, mutates, effect,
    deletes, paths, smoke (lo que la verificacion prueba despues), missing, discovered y evidence ([{"probe": ID} o
    {"source": "ruta:linea"}]). Cada clase exige su prueba (FINDING-EVIDENCE-MISSING): publicado-sin-registrar
    una sonda compare con huellas iguales,
    trabajo-ajeno con huellas distintas, muerto una sonda de vida y una de trafico de 7 dias o mas sin personas,
    duplicado la vida y el trafico de cada instancia, caida-o-exposicion la ruta del proxy y su puerto,
    falsa-alarma la sonda que lo desmiente; una sonda unavailable no prueba nada. Lo que no se pudo probar va como
    no-verificado con missing. title, proof y consequence los lee el propietario: sin terminos tecnicos.
  nilo explore:finding --id H-NNN (--request SLUG|--rollback TEXT) [--project PATH]
    Anota la initiative que llevo al flujo una mejora aprobada, o la vuelta atras que dejo su limpieza.
  nilo explore:findings [--project PATH]
    Los hallazgos registrados, por numero.
  nilo view [--port N] [--no-open] [--foreground] [--project PATH]
    Abre en el navegador una pagina local con lo que hace Nilo, en que punto del flujo esta y que espera del
    propietario. La deja sirviendo en su propio proceso y devuelve la terminal con la URL; si ya hay una abierta,
    abre esa. Solo escucha en 127.0.0.1 y no escribe nada. --foreground la sirve en esta terminal hasta Ctrl+C.
  nilo view --stop [--project PATH]
    Cierra la vista abierta del proyecto.
  nilo view --json [--project PATH]
    El estado del proyecto para su propietario en un solo modelo: que hace Nilo ahora, el flujo, el arbol con su avance,
    agentes, auditorias, Human-Gate, exploracion, despliegue y memoria. No escribe nada.
  nilo view --export FILE [--project PATH]
    La vista en un solo HTML que se abre sin servidor, con el estado de ahora dentro, para compartirla sin el repo.
  nilo status [--project PATH]
  nilo context [--project PATH]
    El handoff del estado actual (unit, Human-Gate, objetivo, alcance, aceptacion y pruebas), calculado al pedirlo.
  nilo generate [--handoff] [--project PATH]
    Deja CURRENT.json al dia; con --handoff escribe ademas .Nilo/HANDOFF.md, que ya no se escribe en cada comando.
  nilo deploy:config [--command TEXT] [--project PATH]
    Como se despliega el proyecto tras el PASS de un bloque (config.deploy.command). Sin --command, el comando, su
    autorizacion y lo pendiente; con el, lo fija y pregunta su autorizacion una vez en el gate del proyecto
    (human-gate:list --initiative @proyecto). Un comando nuevo vuelve a pedirla.
  nilo deploy [--project PATH]
    Despliega lo aprobado y commiteado que espera (next lo propone tras el PASS), una vez y desde la raiz. Sin la
    autorizacion del propietario no ejecuta nada (HUMAN-GATE-AUTHORIZATION-PENDING, DEPLOY-DENIED). El resultado y su
    salida van al registro de cada bloque; un fallo (status FAILED, exit 1) deja lo pendiente como estaba.
  nilo ui:paths [--path PATTERN ...] [--project PATH]
    Rutas de interfaz (config.ui.paths): sin --path las lee; con --path las fija. Se reservan al UI/UX salvo una
    unit developer visual:false sin señales visuales (config.ui.visual_signals amplía las predeterminadas).
  nilo work:add --from FILE --session-id ID [--dry-run] [--project PATH]
    La unit en un JSON del proyecto: goal, kind, risk, deliverable, placement {initiative, phase, block},
    depends_on, security y, con kind=code, visual (true: UI/UX; false: lógica sin señales visuales),
    code_unit sin id (objeto o ruta) y execution_profile {deterministic,
    ambiguity, architecture_dependency, justification}. Cada nivel de placement es el numero de un nodo existente
    ("P-000") o uno nuevo con sus campos: fase {title, kind, deliverable, exit_criteria} o bloque
    {title, scope: [rutas]}. Nilo asigna la referencia (<initiative>/U-000) y los
    numeros de los nodos nuevos, y la salida los devuelve (ref, path). Con kind=code, read_set,
    write_set, acceptance, tests y assigned_role se derivan del code_unit; si vienen, deben coincidir. Valida todo y
    devuelve todos los errores juntos (WORK-ADD-INVALID), cada uno con su campo y un ejemplo. --dry-run no escribe.
    code_unit.intent "refactor" es una reorganización: conserva el comportamiento y su aceptación pasa en la base y
    en el candidato. Una unit change que escribe un archivo con hallazgo de estructura abierto (nilo inspect) depende
    antes de una unit refactor de su initiative que lo cubra, o lleva structure_decision: por qué no se reorganiza
    ahora (WORK-HOTSPOT-UNADDRESSED). Lo decide la sesión, sin firma del propietario.
    Una unit visual:true con riesgo high, critical o l5 declara code_unit.acceptance.visual_evidence: el directorio
    donde test_command deja capturas, consola y peticiones fallidas. La aceptación exige archivos y el auditor los juzga.
    FILE, como todo fichero de entrada, es absoluto o relativo al directorio actual y cae dentro de la instalacion;
    la ruta del code_unit que nombra es relativa a la raiz. Sin risk, la unit toma el minimo que exige su alcance.
    definition_review.scope_notes dice que parte de cada write recorta un forbidden.
    Planifica la sesion del orchestrator, con su sesion como autoridad (el hook completa --session-id): cualquier
    unit de cualquier initiative. created_by guarda la sesion. --agent-id, --claim-id, --delegation-id y
    --planning-context ya no planifican (PLANNING-AUTHORITY-PLANNER-RETIRED).
  nilo work:add --goal TEXT --kind general|code --session-id ID --initiative SLUG [--stream ID --stream-title TEXT] [--initiative-purpose TEXT --initiative-release TEXT] [--phase P-000|--phase-title TEXT --phase-kind KIND --phase-deliverable TEXT --phase-exit-criteria TEXT] [--block B-000|--block-title TEXT --block-scope PATH...] [--risk LEVEL] [--read PATH] [--write PATH]
    Ubicacion obligatoria del modelo: --initiative y, por nivel, el numero de un nodo existente (--phase P-000)
    o uno nuevo con su titulo (--phase-title TEXT). Una initiative nueva declara el unico problema que resuelve
    (--initiative-purpose) y que ve el propietario en produccion cuando termina, sin las demas (--initiative-release);
    en --from, initiative_purpose e initiative_release. Una fase nueva declara su tipo (--phase-kind exploracion|planeacion|
    diseno|desarrollo|verificacion|entrega) y solo admite las units de ese tipo: rol, kind y deliverable (PHASE-KIND-MISMATCH).
    Las fases se trabajan en orden del arbol: una no se abre hasta que la anterior esta en DONE (WORK-PHASE-NOT-OPEN).
    Una fase nueva declara tambien lo que produce y cuando termina; un bloque, las rutas que cubre, y toda unit
    suya escribe dentro (WORK-TREE-SCOPE). Sin topes ni minimo: un bloque de una sola unit se lanza y se audita. El arbol es
    initiative, fase, bloque y unit: --session y su declaracion se rechazan (UNIT-PLACEMENT-SESSION-RETIRED).
    Una unit general declara --assigned-role con un rol que su fase admita.
    Cada entrega de código se juzga en cuanto llega: la de riesgo alto, un auditor (code:block:audit); las demás,
    su aceptación (code:block:accept). Con la última, el bloque se comprueba junto.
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
    code_unit; quien planifica declara solo lo semantico, con justificacion.
    [--deterministic true|false --ambiguity low|medium|high --architecture-dependency true|false]
    [--profile-justification TEXT] [--acceptance-isolated TEXT] [--independent-of ID=TEXT]
      --acceptance-isolated justifica que la aceptación no lee lo que cambian las demás units (acceptance-broad y
      acceptance-collision); --independent-of (repetible), que no depende de lo que escribe esa unit (missing-dependency).
      Rutina (execution) solo si el codigo es acotado (<= 3 archivos, un modulo), su aceptacion es un comando,
      la ambiguedad es baja y no depende de arquitectura; cualquier otra senal sube a control.
    [--accept TEXT] [--test COMMAND]
    [--security-mode passive|active] [--security-phase discovery|mitigation-retest]
    [--surface NAME] [--rollback TEXT] [--safe-test COMMAND]
  nilo work:quick --session-id ID --goal TEXT --file FILE [--file FILE...] --test COMMAND [--accept TEXT...] [--read PATH...]
    [--risk low|medium] [--role developer|ui-ux] [--stream ID] [--model ID] [--dry-run] [--project PATH]
    El pedido pequeño, en una orden: crea la unit de código con su initiative, su bloque y su contrato derivados de lo que
    dices, la delega y devuelve la llamada que la lanza (delegation.launch). La entrega se juzga con --test al llegar, como
    cualquier otra. Se niega sin escribir nada (QUICK-NOT-SMALL) con más de 3 ficheros o un patrón, con riesgo alto o si
    toca lo que protege la arquitectura: eso se planifica con work:add. Si ahora no se puede lanzar, la unit queda
    registrada y not_launched dice por qué.
  nilo work:list [--project PATH]
  nilo work:show --id ID [--project PATH]
    Una unit entera, viva o archivada, sin escribir nada: contrato, created_by y constancias, ubicación,
    dependencias con su estado, dependientes, run, claim y reserva vivos.
    Lista las units que todavia no viven en una fase y un bloque reales.
  nilo work:review [--project PATH]
  nilo work:definition-report [--project PATH]
  nilo work:update --id ID --from FILE --reason TEXT --session-id ID [--project PATH]
    Cambia una unit abierta con la sesion del orchestrator. FILE trae sólo los campos que cambian, con la
    forma de work:add --from: goal; en kind=code, code_unit (objeto o ruta; alcance, aceptación y tests se derivan de él),
    visual y execution_profile {deterministic, ambiguity, architecture_dependency, justification, y opcionales acceptance_isolated e
    independent_of, que justifican la revisión del plan}; en kind=general, read_set,
    write_set, acceptance, tests y assigned_role; risk (bajarlo exige que el alcance lo sostenga), deliverable, security,
    depends_on (la lista completa: cada dependencia nueva existe, no cierra un ciclo, no vive en una fase posterior y no
    retiene una unit en curso), structure_decision (por qué no se reorganiza ahora el archivo que acumula; null la quita)
    y placement {initiative, phase, block} (por nivel, un nodo existente o uno nuevo con lo que
    declara; se validan el árbol de destino y el de origen, y la unit conserva su número).
    Identidad (id, kind, created_*) y lo que escribe Nilo (status, relations, decisions, changes) se rechazan con
    WORK-UPDATE-FIELD. Cada cambio deja una entrada en changes[]: campos, valores anteriores, razón, agente y run. Si
    cambia el contrato con el run abierto, lo cierra FAILED (contract-amend): audita el contrato anterior. Al volver a delegarla se abre el nuevo.
    Si sólo amplía el alcance del code_unit (más write_paths o read_paths, menos forbidden_paths, max_files_changed
    mayor), el run sigue con su ronda (contract-widen) y la entrega reprobada por el alcance vuelve a juzgarse.
  nilo work:block:scope --block INITIATIVE/B-000 --add PATH [--add PATH...] --reason TEXT --session-id ID [--project PATH]
    Amplía las rutas que cubre un bloque, en vez de abrir otro y mover la unit (WORK-TREE-SCOPE). Pasa por el
    validador del árbol y deja constancia en el bloque (scope_changes). Se niega con su auditoría en curso
    (BLOCK-SCOPE-AUDITING), con units cerradas (BLOCK-SCOPE-CLOSED) o si lo añadido pisa la reserva viva de una unit
    de otro bloque (BLOCK-SCOPE-RESERVED).
  nilo work:split --initiative ID --units U-000,U-001 --title TEXT --initiative-purpose TEXT --initiative-release TEXT --session-id ID [--reason TEXT] [--project PATH]
    Parte una initiative que ya tiene trabajo hecho: las units nombradas, sin empezar (READY o BLOCKED), pasan a una
    initiative nueva (su id sale del título) con su contenido, su fase y su bloque equivalentes y moved_from; las
    originales quedan REMOVED con removal.moved_to. Lo cerrado se queda donde está. Se niega, sin escribir nada, con una
    unit empezada, con run abierto o con algo vivo que la sostenga (WORK-SPLIT-REFUSED), y si deja una dependencia
    esperando entre las dos initiatives (WORK-DEPENDENCY-CROSS-INITIATIVE).
  nilo work:remove --id ID --reason TEXT --session-id ID [--project PATH]
    Retira una unit sin trabajo entregado (READY, BLOCKED o IN_PROGRESS) con la sesion del orchestrator.
    Queda REMOVED con su constancia (removal: razón, agente, estado, run), sale del árbol (un bloque vacío desaparece) y se
    conserva en .Nilo/work/history con su run, hallazgos e historia; su número no se reutiliza. Un run abierto se cierra
    FAILED (unit-remove) y la reserva se suelta; las rutas de la reserva con cambios sin commitear se listan y no se
    revierten. Una unit entregada no se retira (WORK-REMOVE-DELIVERED): lo que sobre va en otra unit. Tampoco una que algo
    sostiene: unit abierta que depende de ella, hallazgo o seguimiento abierto que la nombra, pregunta pendiente del
    Human-Gate que la nombra en affects (o sobre toda la initiative, si es su última unit), claim vivo o delegación
    PREPARED o DISPATCHED. WORK-REMOVE-REFERENCED lista cada una con su remedio; nada se quita en cascada.
  nilo work:plan [--project PATH]
  nilo work:plan:write --plan FILE --session-id ID [--project PATH]
    FILE es un manifiesto work-plan 2.0.0 completo, con initiatives[] y el árbol inline; Nilo escribe initiative.json y deja work-plan.json 3.0.0 con IDs.
    plan_lint trae la revisión del plan de las initiatives escritas, como nilo plan:lint.
  nilo plan:audit --initiative ID --agent-id ID --delegation-id UUID --verdict PASS|FAIL [--finding TEXTO]... [--project PATH]
    El veredicto del auditor del plan (AU1): lo deja el auditor delegado con delegation:add --plan ID --role auditor, y
    cierra su delegación. Una initiative con alguna unit de riesgo high, critical o l5, o con más de
    agent_runtime.plan_audit.min_units units abiertas (8), no lanza las que no empezaron hasta un PASS; un FAIL lleva un
    --finding por hallazgo y next pide al orchestrator corregir el plan y otra auditoría. Una unit de riesgo alto que no
    estaba en lo auditado deja el PASS sin valor.
  nilo plan:lint [--initiative ID] [--project PATH]
    La revisión del plan, sin escribir: por unit de código abierta, acceptance-broad (su aceptación corre desde la
    raíz sin nombrar el paquete de su write-set), acceptance-collision (otra unit no ordenada se juzga con el mismo
    comando), acceptance-template (el mismo comando en más de 3 units) y missing-dependency (lee lo que otra escribe
    sin depender de ella). En riesgo high, critical o l5, broad, collision y missing-dependency bloquean work:add y
    work:update (PLAN-LINT-<SEÑAL>) hasta corregirlas o justificarlas; en low y medium avisan. El lote no lanza a la
    vez dos units con el mismo comando de aceptación: la segunda espera acceptance-overlap.
  nilo work:reconcile [--project PATH] [--apply]
    Diagnostica cola, manifiesto, árboles e índice. Sin --apply no escribe;
    con --apply sólo repara jerarquía recuperable y vuelve a intentar archivo.
  nilo work:verify [--project PATH]
    Verifica igualdad exacta de la representación persistida, y que cada unit y cada árbol sean lo que escribió
    su último comando según el diario (.Nilo/work/journal); lo cambiado por fuera es WORK-STORE-OUT-OF-BAND.
  nilo work:archive [--project PATH]
  nilo work:index:rebuild [--project PATH]
    No regenera el índice mientras el almacén tenga algo cambiado por fuera de sus comandos (WORK-STORE-OUT-OF-BAND).
    Nilo hace la sincronización de plan, propagación, archivo y regeneración de vistas automáticamente al terminar una unit; estos comandos sólo diagnostican o recuperan excepciones.
  nilo work:search --query TEXT [--project PATH]
  nilo claim --id ID --owner OWNER --role ROLE [--ttl SECONDS]
  nilo claim --block INITIATIVE/B-000 --owner OWNER --role auditor [--ttl SECONDS]
    Toma lo que el auditor puede juzgar ya del bloque (lo entregado de riesgo alto): un claim con el mismo claim_id en
    cada unit, o ninguno (BLOCK-CLAIM-REFUSED nombra la unit y el motivo). Quien entregó parte de una no la toma.
  nilo release --id ID --claim-id UUID --owner OWNER
  nilo release --block INITIATIVE/B-000 --claim-id UUID --owner OWNER
    ID es work-item id.
  nilo claims [--project PATH]
  nilo human-gate:add --initiative ID --from FILE --session-id ID [--project PATH]
    Añade preguntas al Human-Gate de la initiative: lo unico que Nilo pregunta al propietario, en lote y
    por adelantado, con la herramienta de opcion multiple. FILE es {"questions":[...]} con, por pregunta,
    header (<=12), question (termina en ?), options [{label, description}] (2-4), recommended,
    multi_select, kind decision|authorization, affects [UNIT] (vacio = toda la initiative) y
    needed_before work|close. Solo la sesion del orchestrator las escribe; quien trabaja una unit escala
    (HUMAN-GATE-SESSION-ONLY nombra su via). Una pregunta pendiente solo retiene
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
  nilo decision:record --id ID --session-id ID --decision TEXT [--project PATH]
    La sesion del orchestrator registra su decision sobre una escalacion (requisito ambiguo, alcance o
    conflicto de arquitectura), un run sin arreglo o una unit BLOCKED. Con ella, code:run:debug:open admite la
    escalacion; en las de contrato, la aplica antes con work:update. Sobre un run FAILED, la que mantiene el
    contrato reabre el ciclo (code:run:start). No se le pregunta al propietario.
  nilo history:record --id ID --role ROLE --outcome OUTCOME --agent-id ID [--run-id ID]
    [--reason TEXT] [--evidence TEXT] [--tokens N] [--cost N]
    Un PASS del auditor sobre una unit kind=code se rechaza sin escribir con
    HISTORY-AUDITOR-PASS-REQUIRES-CODE-RUN: lo da code:block:audit, que ejecuta su aceptacion. Una entrega que
    no exige auditoria, o el PASS del auditor, lleva la unit a DONE.
    Con el run de código de la unit abierto, un resultado que el run contradice se rechaza sin escribir
    con RUN-OWNS-UNIT-TRANSITION: va por code:run:develop, code:block:audit o code:run:debug.
  nilo history --id ID [--project PATH]
  nilo quality:validation:list [--project PATH]
  nilo quality:validation:add --id ID --category CATEGORY --scope SCOPE --command COMMAND --apply
    La auditoria corre una vez por bloque las validaciones de las categorias que pide el riesgo de sus units
    (unit desde low, integration desde high).
  nilo quality:validation:remove --id ID --apply
  nilo failures:list [--all] [--project PATH]
    Los defectos que reprobaron una unit y solo vio un auditor, sin revisar (--all: tambien los revisados).
  nilo failures:check --failures F-…:UNIT,F-…:UNIT --id ID --category CATEGORY --scope SCOPE --command COMMAND
    [--files PATH,PATH] --session-id SESSION
    Prueba la comprobacion contra lo que reprobo (tiene que fallar) y contra lo que se aprobo (tiene que pasar) en
    al menos dos units, y solo entonces la registra; corre en todo bloque que toque su scope.
  nilo failures:dismiss --failures F-…:UNIT,… --reason TEXT --session-id SESSION
    Da por revisados los que no comparten nada que un comando pueda comprobar.
  nilo quality:doctor [--project PATH]
  nilo structure:check [--base REF] [--project PATH]
    Limite de tamano con trinquete, sin modelo: falla (exit 1) si un archivo por encima de quality.structure.max_file_lines
    (400 por defecto) crecio respecto a --base (HEAD por defecto) o nace por encima. Con adoption.enforce_existing_debt
    true, tambien por los que ya estaban por encima. Excluye lo ignorado, los bloqueos de dependencias y
    quality.structure.exclude. Va como validacion lint del proyecto (la propone architecture:propose) y corre sin
    instalacion en el arbol del bloque.
  nilo architecture:show [--app DIR] [--project PATH]
    La arquitectura que eligio el propietario: de cada app (su directorio, la de un manifiesto) y del ecosistema, y
    que apps no tienen contrato. Con --app, el contrato entero de esa app y sus versiones anteriores.
  nilo architecture:propose --session-id ID [--app DIR] [--project PATH]
    Detecta sin modelo como esta organizada hoy cada app sin contrato (por tipo, por funcionalidad, capas, ninguna; las
    carpetas que mezclan de todo y lo que cruza de una funcionalidad o de una app a otra, con ruta:linea) y escribe en
    el Human-Gate del proyecto su pregunta, con la recomendada primero y «Fijar la actual» siempre, y la del
    ecosistema si tiene varias apps. Cada alternativa dice que cambia, la herramienta que la exigira y que queda
    registrado. No retiene nada: sin contrato la app trabaja como hoy. next la propone (architecture_question).
  nilo architecture:propose --change --app DIR --session-id ID [--project PATH]
    La pregunta de cambiar la arquitectura que ya eligio el propietario para una app: alternativas del catalogo y
    «Mantener la elegida». Elegir otra abre con architecture:apply una initiative de migracion propia, el contrato
    anterior queda en su historial y lo nuevo sigue el contrato nuevo desde ya. Nada mas lo cambia: ni
    decision:record, ni work:update, ni una sesion desatendida.
  nilo architecture:apply --session-id ID [--project PATH]
    La sesion convierte en contrato (.Nilo/architecture/) cada respuesta del propietario a una pregunta de
    arquitectura del Human-Gate. Sin respuesta, o en una sesion desatendida, se niega (ARCHITECTURE-OWNER-REQUIRED):
    ningun agente escribe el contrato, y el gate de escritura deniega .Nilo/architecture/.
  nilo tool:gate --host claude|codex [--project PATH]
    Uso interno del PreToolUse de Codex (y de cualquier host): lee la entrada de la herramienta por stdin y decide con una
    sola politica, la de todos los proveedores: las rutas que escribe (Edit, Write, apply_patch) por el gate de reservas
    y el shell por la guarda de Git (identidad y, en el run de un rol, Git que muta). Responde en la forma del host: en
    Codex, solo permissionDecision deny con su motivo; permitir es callar.
  nilo credentials:hook [--project PATH]
    Uso interno del hook PreToolUse de Bash: completa --agent-id, --claim-id y --delegation-id de un comando de
    Nilo desde el claim vivo del agent_id que llama (y el --session-id de los comandos que firma la sesión
    principal). Sólo flags ausentes con valores que son palabras seguras de shell, nunca un comando que no es de
    Nilo; no autoriza: la decisión de permisos sigue siendo del host.
  nilo session:hook [--host claude|codex] [--project PATH]
    Uso interno del hook de SessionStart: abre la sesión del orchestrator con el session_id de la entrada
    (idempotente al reanudar, tras /clear o al compactar) y le dice su --session-id.
  nilo session:purpose work|consult --session-id ID [--stream FRENTE | --initiatives A,B] [--project PATH]
    A qué viene una sesión atendida: work trabaja la cola (con --stream, solo ese frente, y toma sus initiatives
    libres; con --initiatives, solo esas, sin pausar nada para las demás sesiones: next, el Stop y la statusline no
    salen de ellas, y sin ninguna viva la sesión no tiene trabajo autorizado); consult no recibe trabajo, no toma frentes ni reclama units y solo escribe lo que redacta un agente en
    .Nilo/. Una sesion nueva empieza sin proposito y recibe un resumen; las desatendidas son de trabajo.
  nilo session:capability --session-id ID --state reported_available|unavailable [--runtime collaboration|claude-code] [--evidence TEXT] [--project PATH]
    Registra lo que el llamador comprobó sobre la herramienta y las instrucciones vigentes; no es una detección automática del host.
  nilo session:list [--project PATH]
  nilo delegation:add --session-id ID (--id WORK|--block INITIATIVE/B-000|--plan INITIATIVE) --role ROLE --agent-id ID --objective TEXT [--mode background|sequential]
    [--model ID] [--compact-memory]
    Por defecto el launch_prompt lleva sólo las líneas de la memoria que citan su write-set y lo que la memoria sabe
    del encargo, y nombra lo omitido (memory_delivery.omitted), que el rol lee con memory:show. Con
    profile:set --launch-memory full, la vista entera; --compact-memory la deja compacta aunque el perfil diga full.
    Una unit de código delegada a su rol sin ciclo abierto lo abre aquí (code_run): no hace falta code:run:start.
    Exige capacidad declarada para una superficie admitida. Devuelve PREPARED y la llamada completa: no afirma que
    el host ya creó el agente. En Claude Code su arranque se anota solo al lanzarlo; en otro host, o si no consta,
    registra su id con delegation:started. En colaboración Codex se hereda el modelo y --model no aplica. En Claude --model debe coincidir con el perfil. launch_prompt nombra su prompt y brief.
    El perfil sale del perfil del proyecto, el rol y el riesgo mas alto de lo delegado. developer y explorer van a la
    otra CLI si puede ejecutarlos (executor). Con agent_runtime.limits.<proveedor>.subagents (4) subagentes vivos de
    cualquier modelo se rechaza otro (DELEGATION-CAPACITY), y con .heavy (4) pesados vivos, otro pesado (DELEGATION-OPUS-CAP);
    un run de rol pasa por external_runs (2), su pausa y la maquina (DELEGATION-ADMISSION). Desatendido, el lote de next
    no pasa de agent_runtime.limits.unattended_batch (2) units.
  nilo delegation:complete --delegation-id ID --outcome COMPLETED|BLOCKED|FAILED [--evidence TEXT]
    A mano, para una preparación que no se lanzó o un encargo que se abandona. Lo demás se cierra solo: la delegación
    de una unit al llegar a DONE o al terminar su ciclo sin arreglo, la del auditor con su veredicto y la del debugger
    con su diagnóstico.
  nilo delegation:started --delegation-id ID --session-id ID --runtime-agent-id ID [--project PATH]
    Registra el identificador comunicado por el llamador tras recibir la respuesta del host. En Claude Code lo hace el
    hook de Agent (delegation:hook); con el agente anterior ya parado, registra el que lo releva.
  nilo delegation:hook [--project PATH]
    Uso interno del hook PostToolUse de Agent: confirma el arranque de la delegacion cuyo delegation_id lleva el prompt.
  nilo delegation:list [--project PATH]
  nilo external:list [--session-id ID] [--initiative ID] [--project PATH]
    Los agentes de otro proveedor (Claude, Codex, Gemini) por su CLI en esta máquina: si están instalados y su
    versión (se observa, no se supone), sus capacidades, el límite de cada acceso y su pausa (cupo agotado o sesión
    cerrada; una sesión que el propietario ya inició levanta la pausa). Con la sesión, cuál es su propio proveedor;
    con la initiative, si el propietario dio permiso para usar cada uno en ella. Marca INTERRUPTED los runs que
    perdieron a quien los lanzó.
  nilo external:run --session-id ID (--initiative ID|--id UNIT) --provider claude|codex|gemini (--task TEXT|--task-file FILE) [--write] [--timeout-min N] [--background] [--project PATH]
  nilo external:run --session-id ID --resume RUN [--task TEXT|--task-file FILE] [--timeout-min N] [--background] [--project PATH]
    La sesión del orchestrator encarga una tarea concreta a la CLI de otro proveedor (el suyo se delega con
    delegation:add). Exige el permiso del propietario para ese proveedor en esa initiative: la primera vez Nilo
    añade la pregunta al Human-Gate (no retiene units) y falla con EXTERNAL-CONSENT-PENDING hasta que se responda;
    otra initiative lo vuelve a pedir. La tarea va por stdin; sin --write sólo lee, con --write trabaja en el out/
    de su run (.Nilo/runtime/external/RUN). Devuelve su último mensaje y lo producido: llevarlo al proyecto es
    trabajo de una unit. --timeout-min (30 por defecto, hasta 240) lo detiene; sale 1 si no terminó bien.
    --id liga el run a la unit: la initiative sale de ella y, si declara needs_external, la tarea por defecto es su
    purpose y el acceso el de su capacidad. El estado dice por qué terminó: COMPLETED, EMPTY, EXHAUSTED, AUTH,
    UNAVAILABLE, TIMED_OUT, INTERRUPTED o FAILED; un proveedor agotado o sin sesión queda en pausa
    (EXTERNAL-PROVIDER-PAUSED). --resume RUN continúa la sesión del proveedor de un run cortado en el mismo out/.
    Si el sandbox del proveedor no arranca, sólo corre sin él con la autorización del propietario en la initiative.
    El run corre con su propio supervisor, desacoplado de quien lo lanza: si este proceso muere, el run sigue y su
    final queda en el registro. Sin --background espera ese final y devuelve el informe; con --background devuelve
    el run_id al instante y su status_command. No compruebes un run por la tabla de procesos: lee su registro.
  nilo external:status [--run RUN|--id UNIT|--initiative ID] [--wait] [--project PATH]
    En qué está un run externo, leído de su registro: estado, latido, tiempo corrido, límite y lo producido. Con
    --run, el informe de un run terminado (que así queda entregado); con --id o --initiative, el resumen de sus
    runs. --wait espera a un estado final sin ser el run. Un run inexistente da EXTERNAL-RUN-UNKNOWN.
  nilo external:supervise --run RUN [--project PATH]
    Interno: el supervisor que external:run arranca para cada run. Late, corre la CLI con su límite y cierra el run.
  nilo agents:doctor [--project PATH]
    Sesiones y delegaciones persistidas y, por proveedor, qué garantías tienen hook, cuáles no existen y qué
    eventos del host no usa Nilo (contrastados con la versión que nombra). Un hook instalado no prueba que el host
    lo ejecute.
  nilo roles:list [--project PATH]
  nilo roles:doctor [--project PATH]
    Catalogo, prompts, guias y la matriz efectiva del perfil del proyecto por rol y proveedor.
    model_warnings avisa si un subagente corrio con otro modelo que el esperado; next tambien lo muestra.
    model_notices avisa si un modelo del perfil se retira o su gama ya no existe, con el comando que lo arregla.
  nilo profile:show [--project PATH]
    El perfil de modelos del proyecto (economico, equilibrado o maxima-calidad; equilibrado si no eligio) y, por
    proveedor y rol, el modelo y el esfuerzo efectivos y de donde sale cada valor: el perfil, un ajuste del
    propietario o la bajada por riesgo. En Codex la gama se resuelve con el catálogo de su CLI (resolved_from);
    model_notices avisa si se retira, falta o cambió de nombre, y new_families, si hay una nueva. Los subagentes
    de Codex heredan el modelo de la sesion.
  nilo profile:set [--profile economico|equilibrado|maxima-calidad] [--role ROL [--model M] [--effort E] [--executor principal|other|claude|codex] [--clear]] [--provider claude|codex --family GAMA [--model M] [--clear]] [--launch-memory full|compact] [--project PATH]
    Cambia el perfil o el ajuste de un rol (que gana al perfil y sobrevive a un cambio de perfil; --clear lo quita).
    --executor dice quién ejecuta el rol: principal (el subagente de la sesión), other (la CLI que no es la principal)
    o un proveedor (su subagente si es el de la sesión; si no, un run de rol en esa CLI). Sin él: other para developer
    y explorer, principal para el resto. Si ese ejecutor no puede correr, el rol va al subagente con el motivo.
    --family asigna una gama de modelos a otra o a un modelo concreto (--model) si el proveedor le cambió el nombre, o declara una
    nueva; --clear la devuelve a la suya. Un modelo es una gama (opus, sol) o, en Codex, uno concreto (gpt-6.2-sol).
    --launch-memory fija la memoria del encargo de cada rol: compact (por defecto; ver delegation:add) o full (la vista entera).
    Valida contra los modelos y esfuerzos que admite cada proveedor antes de escribir.
    Regenera .Nilo/ROLES.md con el perfil, los ajustes y las bajadas por riesgo, igual que init y upgrade.
  nilo update [--check] [--save] [--apply] [--project PATH]
    Consulta en npm la última versión de nilo-cli (--check, lo que hace sin flags) y, con --apply, la instala en el
    mismo prefijo que este CLI y dice qué proyectos necesitan nilo upgrade (el actual y los del hub). No corre upgrade.
    Desde npx dice npx nilo-cli@latest; en una sesión desatendida --apply se niega: instalar es del propietario.
    --save (lo lanza el hook al abrir sesión) guarda la consulta en NILO_HOME/update.json, como mucho una vez al día,
    y next avisa a la sesión del propietario con update_available si hay una versión nueva.
  nilo upgrade [--project PATH] [--apply]
  nilo upgrade:verify --backup ABSOLUTE
  nilo upgrade:rollback --backup ABSOLUTE [--apply]
  nilo harness:feedback --title TEXT --detail TEXT [--kind bug|regression|proposal|question]
    [--command TEXT] [--output-file PATH] [--unit ID] [--project PATH]
    Compone el informe (secretos redactados, versiones del launcher y del .Nilo, cabecera de contenido no confiable)
    y lo guarda en NILO_HOME/feedback/, fuera del proyecto. El canal remoto está cerrado: envía ese archivo a quien
    te entregó Nilo. No lanza gh ni nada que salga de la máquina.
  nilo harness:feedback:list [--project PATH]
    Los informes guardados en esta máquina. Míralos antes de reportar otro.
  nilo harness:feedback:show --issue N [--project PATH]
  nilo harness:feedback:comment --issue N --body TEXT [--output-file PATH] [--project PATH]
    Ya no hay tracker: dicen que el canal está cerrado y que lo nuevo va en otro informe con nilo harness:feedback.
  nilo filesystem:doctor [--project PATH]
  nilo metrics [--id ID] [--project PATH]
  nilo metrics:flow [--since ISO] [--until ISO] [--initiative ID] [--project PATH]
    Si el trabajo de agentes mejoró, para comparar antes y después: tokens por unit terminada y por subagente, units
    por despertar y despertares EXHAUSTED, % de fallos de aceptación PREEXISTENTE, units registradas con
    acceptance-broad o acceptance-collision y si se corrigieron, turnos del orchestrator por unit terminada, bytes y
    segundos de next por turno, claims vencidos y delegaciones paradas sin entregar. Cada medida dice su fuente; sin
    datos dice «sin medir», nunca cero.
  nilo metrics:subagents [--since ISO] [--role ROLE] [--project PATH]
    Resumen de las metricas de cada subagente (duracion, turnos, herramientas, tokens y contexto pico) por rol de
    Nilo y por tipo, desde el registro de consumo (.Nilo/runtime/metrics/usage.jsonl). Las registra el hook SubagentStop; no limitan nada.
    Un subagente cuenta una vez aunque se detenga y se reanude: gana su ultima parada (stops dice cuantas).
  nilo write:gate --path PATH [--agent-id ID] [--session-id ID] [--project PATH]
    Uso interno del hook PreToolUse de escritura: el veredicto sobre la ruta para el agente del hook. Quien trabaja una
    unit escribe en su reserva y, fuera de toda reserva viva, la extiende; la reserva de otra unit se deniega con su dueno.
  nilo claim:hook [--project PATH]
    Uso interno del hook PostToolUse de Bash: liga a su agent_id el claim que un subagente acaba de tomar con nilo claim.
  nilo metrics:subagent:hook [--project PATH]
    Uso interno de los hooks SubagentStart, SubagentStop y SessionStart: lee su entrada por stdin, mantiene el
    registro de subagentes vivos de la sesion y, al terminar uno, registra sus metricas y suelta los claims ligados a el.
  nilo metrics:session:hook --host claude|codex [--project PATH]
    Uso interno del hook Stop: al terminar cada turno deja en el registro de consumo lo que lleva gastado la sesion
    principal, sacado de lo que entrega su anfitrion. Sin un formato contrastado queda sin medir, con su motivo.
  nilo finding:add --id ID --finding-id ID --classification CLASS --summary TEXT [--causality TEXT] [--path PATH] [--evidence PATH] [--target-id ID]
    Un RELATED-FOLLOW-UP sin --target-id abre un seguimiento del bloque de la unit: next lo da a la sesion, que crea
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
  nilo code:unit:validate --unit PATH [--project PATH]
  nilo external:contract:record --contract PATH [--project PATH]
  nilo external:contract:show --id ID [--project PATH]
  nilo code:run:start --id WORK-ITEM-ID [--max-rounds N] [--project PATH]
    N son los FAIL de auditoria que admite el developer (1 a 3, por defecto 3). Agotados, entra el debugger;
    si tampoco lo resuelve, el run termina FAILED y lo decide la sesion con los hallazgos y el diagnostico.
  nilo code:run:show --id ID [--project PATH]
  nilo guide [TEMA] [--project PATH]
    Imprime el procedimiento de un momento del ciclo (.Nilo/guides/TEMA.md, o la del paquete si falta).
    next lo nombra en guide cuando el estado lo pide. Sin TEMA, lista las guias.
  nilo code:run:brief --id ID [--budget BYTES] [--project PATH]
    Alias de brief --role developer.
  nilo brief --role developer|ui-ux|auditor|debugger --id ID [--budget BYTES] [--project PATH]
    Lo que ese rol necesita ahora de la unit, acotado a BYTES: developer, el prompt de la ronda y los esquemas
    de simbolos de lo que lee; auditor, el candidato, los checks, la aceptacion, las pruebas relacionadas y los
    direct_tests (los declarados, no verificados; el de code:run:try sobre la misma entrega, verificado); debugger, rondas fallidas, clase, hipotesis y rangos de linea; ui-ux, lo
    mismo que el developer. Declara lo omitido y como pedirlo. Solo rutas, simbolos y rangos
    dentro de read/write de la unit; nunca contenido de ficheros. Usa el indice si ya existe (nilo index).
  nilo code:run:try --id ID --agent-id ID --claim-id ID --delegation-id ID [--project PATH]
    Corre acceptance.test_command por el carril de la unit (el host), con el claim del developer y en su ronda
    abierta: exit code, cola de la salida y deriva de dependencias. No registra la ronda: deja la ejecución en ella,
    y si code:run:develop entrega sin cambios desde entonces, entra como direct_test verificado por Nilo.
  nilo code:run:develop --id ID --agent-id ID --claim-id ID --delegation-id ID [--model ID] --response PATH
  nilo code:run:recover --id ID --agent-id ID --claim-id ID --delegation-id ID --reason TEXT
    Ata la ronda DEVELOPING abierta al claim y la delegación vivos de un developer sustituto.
  nilo code:run:escalate --id ID --agent-id ID --claim-id ID --delegation-id ID --reason TEXT [--project PATH]
    El developer escala lo que no puede decidir (requisito ambiguo, alcance, algo del propietario): el run
    termina FAILED con el motivo, se suelta su claim y la sesion del orchestrator decide con motivo
    (decision:record o work:update) o lo pregunta reteniendo solo esta unit. No gasta ronda.
  nilo code:run:debug:open --id ID [--claim-id UUID] [--reason TEXT] [--project PATH]
    El debugger a demanda: lo piden developer, auditor u orchestrator sobre una unit en desarrollo, esperando
    auditoria o escalada, sin gastar ronda. Quien tiene el claim pasa su --claim-id y se suelta al abrir (el
    del bloque entero si es del auditor); fuera de una escalacion, --reason dice por que. La unit queda
    BLOCKED para que el debugger la reclame. Con 2 sesiones gastadas en el run, no abre otra: el run termina
    FAILED y lo decide la sesion.
  nilo code:run:debug --id ID --agent-id ID --claim-id ID --delegation-id ID [--model ID] --diagnosis PATH --outcome DEVELOPING|AUDITING|FAILED [--scope-authorization PATH]
    El debugger no cierra el run y vuelve a quien lo pidio: al developer en su misma ronda (DEVELOPING, si se
    abrio en desarrollo) o a quien juzga el bloque (AUDITING); lo que no tiene arreglo, FAILED, lo decide la sesion. Suelta su claim.
  nilo code:run:log --id ID [--project PATH]
  nilo code:block:checks --block INITIATIVE/B-000 [--claim-id ID] [--out PATH] [--project PATH]
    La plantilla de --check-results del bloque: cada check de cada unit que juzga el auditor, escrito como la
    auditoría lo exige, y cada DIRECT-CANDIDATE abierto que verificar; status y evidencia van vacíos para
    rellenar. --out la escribe en PATH (dentro del proyecto) como la lista que lee code:block:audit.
  nilo code:block:status --run RUN [--wait] [--project PATH]
    El estado del run de una aceptación o auditoría de bloque (RUNNING, COMPLETED con su verdict y result,
    FAILED con su error, INTERRUPTED si su supervisor dejó de latir: su claim se suelta). --wait espera a que
    termine, hasta 9 minutos; si sigue, se vuelve a pedir.
  nilo code:block:supervise --run RUN [--project PATH]
    Uso interno: el supervisor desacoplado de un run de bloque.
  nilo code:block:show --block INITIATIVE/B-000 [--project PATH]
    En qué está cada unit de código sin cerrar del bloque (awaiting, working), las que ya se cerraron (judged), las
    entregas que se pueden juzgar ya y quién las juzga (judgeable: acceptance, auditor), lo que espera cada una
    (waits_for), los runs que juzgan ahora (runs) y si toca juzgar (ready: audit) o diagnosticar la suite que falló
    (ready: debug, con suite_failures).
  nilo code:block:accept --block INITIATIVE/B-000 --session-id ID [--wait] [--project PATH]
    Corre desacoplado (desde 1.3.0): comprueba al momento lo que puede impedirlo, devuelve un run_id y sigue
    aunque el host corte el comando o termine el turno; el veredicto se lee con code:block:status. Con una
    aceptación viva del mismo bloque devuelve ese run (reused); al cerrarse, lanza lo que llegó mientras tanto. --wait espera el veredicto, hasta 9 minutos.
    Lo lanza solo cada entrega (block_run en code:run:develop); este comando es para cuando no arrancó o hay que
    repetirlo.
    La sesión del orchestrator cierra las entregas que no son de riesgo alto (high, critical, l5) y a las que no les
    falta nada, sin esperar a sus hermanas, por el mismo camino que code:block:audit: cada check lo juzga la
    ejecución real de acceptance.test_command, sin auditor. Un FAIL devuelve la unit a su developer con la salida;
    la que pasa se commitea y se cierra. Con la última del bloque corre la comprobación conjunta: la aceptación de
    las ya cerradas y las validaciones del proyecto; con ella en PASS, Nilo despliega. Si lo único entregado es de
    riesgo alto: BLOCK-NEEDS-AUDITOR.
    Una aceptación roja se repite una vez en el candidato y se compara con la base en el árbol aislado:
    CAUSADO reprueba; PREEXISTENTE abre seguimiento sin gastar ronda si nada más falla; INESTABLE deja el
    bloque BLOCKED para estabilizar la prueba o su entorno, con las tres ejecuciones como evidencia.
  nilo code:block:audit --block INITIATIVE/B-000 --agent-id ID --claim-id ID --delegation-id ID [--model ID] [--check-results PATH] [--wait]
    Corre desacoplado como code:block:accept: devuelve un run_id y el claim del bloque es del run hasta que se
    cierra (SubagentStop no lo suelta mientras late). El veredicto se lee con code:block:status.
    El auditor (claim --block y delegation:add --block) juzga las entregas de riesgo alto que tomó, sin esperar a sus
    hermanas; una que depende de otra se juzga con ella o cuando se cierra. --check-results es una lista
    de checks, cada uno con la unit que juzga ({"unit", "check", "status", ...}). Un DIRECT-CANDIDATE abierto de
    una unit se verifica con un check {"unit", "finding", "status", "observed", "evidence"}: sin él, o con FAIL, la
    unit reprueba; con su PASS queda resuelto sobre su commit. Cada unit se juzga con su
    write-set, sus checks y su aceptación, que corre por su carril: el host. Un FAIL
    devuelve al developer sólo la unit culpable; las que dependen de ella esperan en AUDITING sin gastar ronda, y
    las demás se prueban sin ella y se cierran. Nilo hace un commit por unit que pasa con lo
    de su reserva y su objetivo, y la unit queda en DONE. Si un hook de git rechaza el commit de una unit, esa
    vuelve a su developer como un FAIL con la salida del hook y las demás se cierran; sin identidad de git no se
    registra nada (BLOCK-COMMIT-FAILED) y se repite. Con la última entrega corren una vez la aceptación de las ya cerradas y las
    validaciones del proyecto que pide el riesgo (unit; integration desde high). Si fallan, nada se escribe en las units: el bloque queda BLOCKED hasta el diagnostico.
    Una categoria sin validacion registrada no detiene nada: abre un seguimiento del bloque para la sesion.
  nilo code:block:diagnose --block INITIATIVE/B-000 --agent-id ID --claim-id ID --delegation-id ID [--model ID] --diagnosis PATH --culprit UNIT|preexisting
    El debugger de un bloque BLOCKED por la suite (claim --block y delegation:add --block con rol debugger)
    registra su diagnostico (cause, minimal_reproduction, proposed_change) y el culpable: una unit del bloque o
    preexisting si la suite ya fallaba sin el. La siguiente auditoria del bloque lo aplica: el FAIL va al
    culpable; con preexisting, el fallo pasa a seguimiento y el bloque puede pasar.
  nilo code:block:diagnose --block INITIATIVE/B-000 --cite INITIATIVE/B-000 --session-id ID
    La sesion cita el diagnostico preexisting de otro bloque cuyo seguimiento sigue abierto y cubre cada
    validacion que fallo: no lanza otro debugger ni abre otro seguimiento. next lo propone con las dos salidas.
  nilo uninstall --project PATH [--apply]

Salida para agentes:
  Con --compact o NILO_AGENT=1 (lo fijan los hooks de agents:hooks:sync) la salida JSON va en una linea.
  delegation:add, claim y code:run:*
  devuelven solo identificadores, rutas y resultado, mas ref: la ruta del documento completo.
  delegation:add trae launch: herramienta y argumentos para la superficie declarada. --full devuelve la salida completa.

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

/** Una lista separada por comas. */
const listOption = (value) => String(value ?? "").split(",").map((entry) => entry.trim()).filter(Boolean);

/** Flags sin valor: parseArgs las fija a true y checkCliCommand no les busca valor. */
const BOOLEAN_FLAGS = Object.freeze({
  "--dry-run": "dryRun", "--apply": "apply", "--handoff": "handoff", "--core": "core",
  // `--renew-claim` no hace nada desde 8.0.0 (esperar al propietario ya no
  // retiene claims), pero el hook de contexto que instaló 7.x lo pasa en cada
  // turno hasta que `upgrade` lo resincroniza: rechazarlo dejaría al agente sin
  // reanclar justo entonces.
  "--renew-claim": "renewClaim",
  "--help": "help", "-h": "help",
  "--json-errors": "jsonErrors", "--compact": "compact", "--full": "full", "--json": "json", "--no-open": "noOpen", "--stop": "stop", "--foreground": "foreground",
  "--on": "on", "--off": "off", "--remove": "remove", "--write": "write", "--background": "background", "--wait": "wait", "--compact-memory": "compactMemory", "--pin": "pin", "--probe": "probe", "--clear": "clear", "--decline": "decline", "--later": "later", "--authorize": "authorize",
  "--change": "change", "--check": "check", "--save": "save", "--resolved": "resolved", "--discarded": "discarded", "--all": "all",
});

/**
 * Comandos que reciben un argumento sin flag: el tema de la guía. En el resto,
 * un argumento suelto sigue siendo un error.
 */
const POSITIONAL_COMMANDS = new Set(["guide", "memory:search", "note:search", "note:close", "note:reopen", "session:purpose"]);

/** Los argumentos antiguos se conservan para informar de su retirada. */
const MULTI_POSITIONAL_COMMANDS = new Set(["autonomy:on", "autonomy:setup", "memory:show", "note:show"]);

/**
 * Sobre qué proyecto trabaja un comando (P1, 12.2.0): la instalación de Nilo que
 * contiene `--project` (por defecto, el cwd), resuelta aquí una sola vez. Los que
 * instalan o inicializan trabajan en la carpeta pedida, que todavía no es una
 * instalación. Los de `INSTALLATION_OPTIONAL` no tratan del estado del proyecto
 * (ayuda, perfil del usuario, los helpers que llama git, el diagnóstico) y fuera
 * de una instalación reciben la ruta tal cual. El resto, fuera de una, falla sin
 * escribir nada: hasta 12.1.0 dejaba un `.Nilo/runtime/` en la carpeta.
 */
const INSTALLING = new Set(["init", "mount"]);
const INSTALLATION_OPTIONAL = new Set(["help", "guide", "doctor", "owner:show", "owner:set", "git:credential",
  "git:identity:guard", "upgrade:verify", "update", "autonomy:status", "wake:runs", "wake", "wake:probe-beat",
  "hub:init", "hub:join", "hub:sync", "hub:show", "hub:report",
  // Corre como validación en el árbol aislado de un bloque, que no es una instalación (E1, 22.8.0).
  "structure:check"]);
export const PROJECT_RESOLUTION = Object.freeze({ installing: INSTALLING, optional: INSTALLATION_OPTIONAL });

async function commandProject(command, project) {
  const installed = await containingProject(project ?? ".");
  if (installed) return installed;
  if (INSTALLATION_OPTIONAL.has(command)) return project;
  const path = await resolveProject(project ?? ".");
  // La raíz de un ecosistema de antes de 16.0.0 no es una instalación, pero upgrade dice cómo lo será (M1).
  if (command === "upgrade" && await exists(join(path, ECOSYSTEM_LOCATOR))) return path;
  const error = new Error(`NILO-NOT-INSTALLED: ${path} no está en ningún proyecto de Nilo (ni ella ni las carpetas que la contienen, `
    + `tienen .Nilo/config.json); pasa --project con la raíz del proyecto, o instálalo con nilo init --project ${path}`);
  error.code = "NILO-NOT-INSTALLED";
  throw error;
}

/**
 * Lo que cada versión retiró y su sustituto. Un script o un prompt viejo recibe la vía
 * nueva en el error, no un "desconocido" que obligue a adivinar.
 */
const UNIT_LANE = "corren sin propuesta ni aprobación, por el carril de la unit: el host";

const HOST_DEFAULT = "las pruebas corren en el host, sin firma ni aprobación";
const HOST_ONLY = "las pruebas corren en el host desde 13.0.0: no hay runner Docker que configurar, aprovisionar ni diagnosticar";
const CATEGORY_GAP = "una categoría sin validación no se exime: no detiene la unit, y la auditoría del bloque abre un seguimiento para que la sesión la registre con nilo quality:validation:add";
const PROJECT_VALIDATIONS = "las validaciones que el proyecto registró (nilo quality:validation:add) las corre la auditoría del bloque, una vez y según el riesgo de sus units: nilo code:block:audit";
const NATIVE_SKILLS = "las skills son del proveedor (las de Claude Code o Codex, en sus carpetas) y Nilo no las registra, aprueba ni instala";
const NATIVE_MEMORY = "el catálogo de conocimiento era un registro paralelo a la memoria nativa del proveedor y ningún paso del flujo lo leía: "
  + "lo durable del proyecto va en su documentación (.Nilo/docs) y en la memoria del proveedor";
const WORK_UPDATE = "una unit se cambia, campo a campo y con una sola constancia, con nilo work:update --id ID --from FILE --reason TEXT --session-id ID";

const RETIRED_BY_VERSION = Object.freeze({ "8.0.0": {
  "await:owner": "lo que sólo decide el propietario es una pregunta del Human-Gate de la initiative: nilo human-gate:add --initiative ID --from FILE",
  "await:owner:resolve": "la respuesta del propietario se registra con nilo human-gate:answer --initiative ID --answers FILE",
  "--human-gate": "las decisiones del propietario van al Human-Gate de la initiative: nilo human-gate:add --initiative ID --from FILE",
  "quality:runner:repair": HOST_ONLY,
  "owner:key:init": "Nilo ya no usa clave del propietario: ninguna decisión del flujo se firma",
  "owner:sign": HOST_DEFAULT,
  "owner:revoke": "no hay grants del propietario que revocar: las excepciones y atestaciones son registros del auditor",
  "--without-runner": HOST_DEFAULT,
  "owner:waive": CATEGORY_GAP,
  "owner:attest-evidence": "una pérdida ya no se atesta: restaura el fichero con el contenido que se fijó (nilo finding:verify la nombra)",
}, "9.0.0": {
  "execution:plan": `la aceptación (code:run:develop, code:block:audit) y las validaciones del proyecto (code:block:audit) ${UNIT_LANE}`,
  "execution:approve": `no hay aprobaciones de ejecución: la aceptación y las validaciones ${UNIT_LANE}`,
  "execution:rebind": `no hay aprobaciones de ejecución que reatar: la aceptación y las validaciones ${UNIT_LANE}`,
  "execution:run": `la aceptación (code:run:develop, code:block:audit) y las validaciones del proyecto (code:block:audit) ${UNIT_LANE}`,
  "quality:approve": `no hay aprobaciones: ${PROJECT_VALIDATIONS}`,
  "test:postgres:provision": "el servicio de prueba lo levanta la prueba o el proyecto en su propio comando (p. ej. docker compose)",
  "test:postgres:release": "el servicio de prueba lo levanta y lo para la prueba o el proyecto en su propio comando",
  "audit:create": "no hay recibos: el PASS de code:block:audit lleva sus units a DONE; en una unit general, nilo history:record --role auditor --outcome PASS",
  "audit:verify": "no hay recibos que verificar: la trazabilidad es el commit de la unit y el registro de su auditoría (nilo code:run:show --id ID)",
  "close:prepare": "no hay cierre aparte: la unit llega a DONE con el PASS del auditor o con la entrega que no exige auditoría",
  "close": "no hay cierre aparte: la unit llega a DONE con el PASS del auditor o con la entrega que no exige auditoría",
  "candidate:isolate": "sin certificación no hay candidato que aislar para firmarlo: el auditor juzga la entrega en el árbol del proyecto",
  "candidate:list": "sin certificación no hay árboles aislados de candidatos",
  "candidate:release": "sin certificación no hay árboles aislados de candidatos que liberar",
  "quality:waive": CATEGORY_GAP,
  heartbeat: "un claim no se renueva: vive mientras su titular siga vivo en el registro o en un run con latido, incluso pasado el TTL de 4 h; el fin del titular lo suelta, y next avisa del vencido sin titular vivo antes de recuperarlo",
  "code:run:audit": "una unit de código se audita con su bloque: nilo code:block:audit --block INITIATIVE/B-000 --agent-id ID --claim-id UUID --delegation-id UUID --check-results PATH",
  "--block-audit": "cada entrega se juzga al llegar y el bloque junto con la última: no hay nada que declarar al crearlo",
  "code:run:reopen": "no hay rondas que devolver: lo que entrega una unit es lo que cubre su reserva, así que ninguna reprueba por lo que escribe otra",
}, "10.0.0": {
  "work:amend": `${WORK_UPDATE}; FILE trae el contrato nuevo ({"code_unit": ...} o, en kind=general, goal, read_set, write_set, acceptance o tests)`,
  "work:risk": `${WORK_UPDATE}; FILE trae {"risk": "LEVEL"} y la constancia queda en changes[]`,
  "work:profile": `${WORK_UPDATE}; FILE trae {"execution_profile": {"deterministic", "ambiguity", "architecture_dependency", "justification"}}`,
  "work:place": `${WORK_UPDATE}; FILE trae {"placement": {"initiative": "SLUG", "phase": "P-000", "block": "B-000"}}, con la forma de work:add --from`,
  "work:plan:status": "el estado de una unit no lo escribe la planificación: lo mueven su run (nilo code:run:*), sus claims (nilo claim, nilo release) "
    + "y su historia (nilo history:record), y el de una fase, un bloque o una initiative se deriva del de sus units",
}, "11.0.0": {
  "--diff-project": "la auditoría juzga el diff de la instalación, con los repos que hay bajo ella",
}, "12.0.0": {
  "relay:watch": "no queda presencia que vigilar: desde 15.0.0 no hay relevo, y la sesión sigue con la compactación del proveedor",
}, "13.0.0": {
  "quality:plan": `no hay plan de calidad aparte: ${PROJECT_VALIDATIONS}`,
  "quality:run": `no hay ejecución de calidad aparte: ${PROJECT_VALIDATIONS}`,
  ...Object.fromEntries(["connectors:register", "connectors:approve", "connectors:revoke", "connectors:list", "connectors:doctor"]
    .map((command) => [command, "ningún paso del flujo leía el catálogo de conectores: un servicio externo lo usa la prueba o el proyecto con sus propias credenciales"])),
  ...Object.fromEntries(["skills:request", "skills:register", "skills:approve", "skills:install", "skills:list", "skills:doctor"]
    .map((command) => [command, NATIVE_SKILLS])),
  ...Object.fromEntries(["storage:init", "storage:upgrade", "storage:submit", "storage:run", "storage:watch", "storage:list", "storage:inspect",
    "storage:review", "storage:update", "storage:doctor"].map((command) => [command, "la cola de señales no la leía ningún paso del flujo: "
      + "un fallo o un hallazgo de una unit es un finding (nilo finding:add)"])),
  ...Object.fromEntries(["knowledge:import", "knowledge:share", "knowledge:propose", "knowledge:approve", "knowledge:search", "knowledge:survey",
    "knowledge:reconcile", "knowledge:doctor", "knowledge:fact:publish", "knowledge:fact:list", "knowledge:fact:reconcile", "context:build",
    "memory:audit", "memory:purge"].map((command) => [command, NATIVE_MEMORY])),
  isolation: HOST_ONLY, "tools:ensure": HOST_ONLY, "tools:status": HOST_ONLY, "quality:runner:configure": HOST_ONLY,
  "execution:doctor": HOST_ONLY, "--image": HOST_ONLY, "--extra-mount": HOST_ONLY, "--scratch": HOST_ONLY,
  "legacy:migrate": "Nilo sólo gestiona .Nilo/ y nunca tocó un estado anterior: lo de una versión previa de Nilo lo sube nilo upgrade --apply",
  "legacy:migrate:rollback": "Nilo sólo gestiona .Nilo/ y nunca tocó un estado anterior: un upgrade se deshace con nilo upgrade:rollback --backup ABSOLUTE --apply",
  "agents:sync": "CLAUDE.md y AGENTS.md los escribe init y los repone nilo upgrade --apply; el adaptador que escribía agents:sync nombraba roles y comandos retirados",
  "finding:attest-evidence": "una pérdida ya no se atesta: restaura el fichero con el contenido que se fijó; las atestaciones registradas antes se siguen leyendo (nilo finding:verify)",
  "work:migrate": "el almacén de trabajo lo sube nilo upgrade --apply, con su copia y su rollback",
  "history:migrate": "la historia la sube nilo upgrade --apply, con su copia y su rollback",
  "work:placement": "la ubicación de cada unit la dicen nilo work:review y nilo work:show --id ID; una unit sin ubicar se ubica con nilo work:update",
  ...Object.fromEntries(["setup", "setup:plan", "setup:apply"].map((command) => [command,
    "nilo init instala el proyecto y dice lo que falta del entorno (Node, git, GitHub CLI) con cómo tenerlo; Nilo no instala herramientas"])),
  dashboard: "el estado del proyecto se ve en vivo con nilo view",
  "status:consumer": "el estado del proyecto lo dan nilo next y la statusline de Claude Code",
  "usage:import": "lo que gasta cada agente lo mide el registro de consumo (.Nilo/runtime/metrics/usage.jsonl) con lo que informa su proveedor; nilo metrics y metrics:subagents lo leen",
  "usage:report": "lo que gasta cada agente lo mide el registro de consumo (.Nilo/runtime/metrics/usage.jsonl) con lo que informa su proveedor; nilo metrics y metrics:subagents lo leen",
  "logs:discover": "Nilo no adquiere logs: los lee el agente con las herramientas del proyecto, y lo que encuentre de una unit es un finding (nilo finding:add)",
  "logs:request": "Nilo no adquiere logs: los lee el agente con las herramientas del proyecto, y lo que encuentre de una unit es un finding (nilo finding:add)",
  "--skill-decision": `${NATIVE_SKILLS}; nilo delegation:add ya no la pide`,
  "--skill-reason": `${NATIVE_SKILLS}; nilo delegation:add ya no la pide`,
  "--skill-id": `${NATIVE_SKILLS}; nilo delegation:add ya no la pide`,
}, "14.0.0": {
  ...Object.fromEntries(["session:start", "--supports-subagents", "--without-subagents", "--work-item-id"].map((name) => [name,
    "la sesión del orchestrator la abre el hook de SessionStart con su session_id y su proveedor, sin preflight ni HARNESS-READY; nilo session:list las muestra"])),
  "agents:profiles:sync": "los perfiles nativos .claude/agents/nilo-<rol>.md los instalan init y nilo upgrade --apply, y los repone nilo agents:integration --apply",
  ...Object.fromEntries(["security:authorize", "security:verify", "--security-authorization", "--authorized-by", "--environment", "--expires-at", "--target"].map((name) => [name,
    "la prueba activa del agente hack la autoriza el propietario en el Human-Gate de la initiative, sin recibo: su claim (nilo claim --role hack) la exige y, si falta, Nilo añade la pregunta y la unit espera"])),
}, "15.0.0": {
  ...Object.fromEntries(["flash:start", "flash:brief", "flash:deliver", "flash:deploy", "flash:verify", "flash:audit", "flash:commit", "flash:show",
    "flash:list"].map((command) => [command, "hay un solo flujo: un pedido de una unit lo escribe el orchestrator (nilo work:add --from PATH) y va "
      + "al developer y al auditor sin planner, y lo aprobado se despliega después del juez (nilo deploy:config, nilo deploy); los flashes "
      + "que había los archivó nilo upgrade --apply en .Nilo/runtime/legacy-15"])),
  ...Object.fromEntries(["relay:status", "relay:stop", "agents:sessions"].map((command) => [command, "no hay relevo: sin límite de contexto la sesión sigue "
    + "con la compactación del proveedor y next se reinyecta al compactar"])),
  "relay:report": "el parte de ausencia es nilo report",
  "relay:hook": "el hook de autonomía es nilo autonomy:hook; nilo agents:integration --apply reescribe los hooks",
}, "16.0.0": {
  ...Object.fromEntries(["request:send", "request:show", "request:list", "request:accept", "request:reject", "request:complete", "request:cancel",
    "request:wait", "request:verify", "request:hook"].map((command) => [command, "hay una instalación por raíz de trabajo y una unit escribe en "
      + "cualquier repo bajo ella, así que no hay otro servicio al que pedir: lo que se construye en otro repo es una unit de la misma instalación "
      + "(nilo work:add --from PATH); las peticiones que había las listó nilo upgrade --apply para el planner"])),
  ...Object.fromEntries(["knowledge:init", "ecosystem:services", "--ecosystem-id", "--governance-root"].map((name) => [name,
    "hay un solo modo: una instalación por raíz de trabajo (nilo init en esa raíz) cubre los repos que hay bajo ella, y no hay "
      + "localizador de ecosistema ni servicios que listar; un ecosistema de antes lo convierte nilo upgrade --apply en su raíz"])),
}, "17.0.0": {
  ...Object.fromEntries(["index", "find", "outline", "related", "where", "mcp", "--rebuild", "--max-files", "--max-file-bytes", "--limit"].map((name) => [name,
    "el índice del proyecto sólo respondía si el modelo lo llamaba: lo que toda sesión debe saber va en la memoria del proyecto "
      + "(.Nilo/memory, que Nilo entrega al iniciar agentes; nilo memory:add y nilo memory:list), y el código se busca con las "
      + "herramientas del proveedor"])),
}, "18.0.0": {
  ...Object.fromEntries(["project:explore", "docs:ensure", "--docs-profile", "--record"].map((name) => [name,
    "leer manifiestos y sembrar plantillas de documentos afirmaba lo que dicen los ficheros: la exploración prueba lo que corre "
      + "(nilo explore, con sondas de sólo lectura y hallazgos con evidencia) y deja EXPLORACION.md generado de lo probado"])),
}, "20.0.0": {
  ...Object.fromEntries(["claim:planning", "--planning-context"].map((name) => [name,
    "el planner se retiró: planifica la sesión del orchestrator con su --session-id (work:add, work:update, work:remove, "
      + "work:plan:write, human-gate:add), sin claim de contexto ni delegación"])),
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
  const options = { readSet: [], writeSet: [], acceptance: [], tests: [], evidence: [], paths: [], securitySurfaces: [], dependsOn: [], params: [] };
  for (let index = command === "help" ? 0 : 1; index < args.length; index += 1) {
    const arg = args[index];
    if (Object.hasOwn(BOOLEAN_FLAGS, arg)) options[BOOLEAN_FLAGS[arg]] = true;
    else if (arg === "--project") options.project = args[++index];
    else if (arg === "--plan") options.plan = args[++index];
    else if (arg === "--action") options.action = args[++index];
    else if (arg === "--name") options.name = args[++index];
    else if (arg === "--description") options.description = args[++index];
    else if (arg === "--type") options.type = args[++index];
    else if (arg === "--mode") options.mode = args[++index];
    else if (arg === "--provider") options.provider = args[++index];
    else if (arg === "--scm") options.scm = args[++index];
    else if (arg === "--model") options.model = args[++index];
    else if (arg === "--effort") options.effort = args[++index];
    else if (arg === "--profile") options.modelProfile = args[++index];
    else if (arg === "--family") options.family = args[++index];
    else if (arg === "--skill-decision" || arg === "--skill-reason" || arg === "--skill-id") throw retired(arg);
    else if (arg === "--docs-profile" || arg === "--record") throw retired(arg);
    else if (arg === "--ecosystem-id" || arg === "--governance-root") throw retired(arg);
    else if (arg === "--value") options.value = args[++index];
    else if (arg === "--field") options.field = args[++index];
    else if (arg === "--from") options.from = args[++index];
    else if (arg === "--login") options.login = args[++index];
    else if (arg === "--hook") options.hook = args[++index];
    else if (arg === "--repository") options.repository = args[++index];
    else if (arg === "--session-id") options.sessionId = args[++index];
    else if (arg === "--host") options.host = args[++index];
    else if (arg === "--runtime") options.runtime = args[++index];
    else if (arg === "--runtime-agent-id") options.runtimeAgentId = args[++index];
    else if (arg === "--param") options.params.push(args[++index]);
    else if (arg === "--request") options.request = args[++index];
    else if (arg === "--finding") (options.findings ??= []).push(args[++index]);
    else if (arg === "--verdict") options.verdict = args[++index];
    else if (arg === "--delegation-id") options.delegationId = args[++index];
    else if (arg === "--initiative") options.initiativeId = args[++index];
    else if (arg === "--stream") options.stream = args[++index];
    else if (arg === "--stream-title") options.streamTitle = args[++index];
    else if (arg === "--except") options.except = args[++index];
    else if (arg === "--initiative-purpose") options.initiativePurpose = args[++index];
    else if (arg === "--initiative-release") options.initiativeRelease = args[++index];
    else if (arg === "--phase") options.phase = args[++index];
    else if (arg === "--phase-title") options.phaseTitle = args[++index];
    else if (arg === "--phase-kind") options.phaseKind = args[++index];
    else if (arg === "--phase-deliverable") options.phaseDeliverable = args[++index];
    else if (arg === "--phase-exit-criteria") options.phaseExitCriteria = args[++index];
    else if (arg === "--session-goal") options.sessionGoal = args[++index];
    else if (arg === "--block-scope") (options.blockScope ??= []).push(args[++index]);
    else if (arg === "--add") (options.add ??= []).push(args[++index]);
    else if (arg === "--units") options.units = args[++index];
    else if (arg === "--block-audit") throw retired("--block-audit");
    else if (arg === "--session") options.session = args[++index];
    else if (arg === "--session-title") options.sessionTitle = args[++index];
    else if (arg === "--block") options.block = args[++index];
    else if (arg === "--block-title") options.blockTitle = args[++index];
    else if (arg === "--approved-by") options.approvedBy = args[++index];
    else if (arg === "--scope") options.scope = args[++index];
    else if (arg === "--issue") options.issue = args[++index];
    else if (arg === "--body") options.body = args[++index];
    else if (arg === "--state") options.state = args[++index];
    else if (arg === "--write-path") options.writePath = args[++index];
    else if (arg === "--question") options.question = args[++index];
    else if (arg === "--answers") options.answers = args[++index];
    else if (arg === "--choice") options.choice = args[++index];
    else if (arg === "--other") options.other = args[++index];
    else if (arg === "--note") options.note = args[++index];
    else if (arg === "--decision") options.decision = args[++index];
    else if (arg === "--context-tokens") options.contextTokens = Number(args[++index]);
    else if (arg === "--port") options.port = Number(args[++index]);
    else if (arg === "--export") options.export = args[++index];
    else if (arg === "--context-limit") options.contextLimit = Number(args[++index]);
    else if (arg === "--transcript") options.transcriptPath = args[++index];
    else if (arg === "--presence-minutes") options.presenceMinutes = Number(args[++index]);
    else if (arg === "--since") options.since = args[++index];
    else if (arg === "--until") options.until = args[++index];
    else if (arg === "--daily") options.daily = [args[++index], args[++index]];
    else if (arg === "--zone") options.zone = args[++index];
    else if (arg === "--initiatives") options.initiatives = args[++index];
    else if (arg === "--launch-memory") options.launchMemory = args[++index];
    else if (arg === "--executor") options.executor = args[++index];
    else if (arg === "--wake-pid") options.wakePid = args[++index];
    else if (arg === "--after-ms") options.afterMs = args[++index];
    else if (arg === "--query") options.query = args[++index];
    else if (arg === "--url") options.url = args[++index];
    else if (arg === "--max-rounds") options.maxRounds = Number(args[++index]);
    else if (arg === "--response") options.response = args[++index];
    else if (arg === "--check-results") options.checkResults = args[++index];
    else if (arg === "--out") options.out = args[++index];
    else if (arg === "--diagnosis") options.diagnosis = args[++index];
    else if (arg === "--scope-authorization") options.scopeAuthorization = args[++index];
    else if (arg === "--kind") options.kind = args[++index];
    else if (arg === "--topic") options.topic = args[++index];
    else if (arg === "--to") options.to = args[++index];
    else if (arg === "--status") options.status = args[++index];
    else if (arg === "--origin") options.origin = args[++index];
    else if (arg === "--by") options.by = args[++index];
    else if (arg === "--duplicate-of") options.duplicateOf = args[++index];
    else if (arg === "--max") options.max = Number(args[++index]);
    else if (arg === "--deterministic") (options.profile ??= {}).deterministic = args[++index];
    else if (arg === "--ambiguity") (options.profile ??= {}).ambiguity = args[++index];
    else if (arg === "--architecture-dependency") (options.profile ??= {}).architecture_dependency = args[++index];
    else if (arg === "--profile-justification") (options.profile ??= {}).justification = args[++index];
    else if (arg === "--acceptance-isolated") (options.profile ??= {}).acceptance_isolated = args[++index];
    else if (arg === "--independent-of") {
      const value = args[++index] ?? ""; const at = value.indexOf("=");
      ((options.profile ??= {}).independent_of ??= []).push({ unit: at > 0 ? value.slice(0, at) : value, reason: at > 0 ? value.slice(at + 1) : "" });
    }
    else if (arg === "--deliverable") options.deliverable = args[++index];
    else if (arg === "--code-unit") options.codeUnitPath = args[++index];
    else if (arg === "--app") options.app = args[++index];
    else if (arg === "--base") options.base = args[++index];
    else if (arg === "--contract") options.contractPath = args[++index];
    else if (arg === "--title") options.title = args[++index];
    else if (arg === "--id") options.id = args[++index];
    else if (arg === "--memory") options.memory = args[++index];
    else if (arg === "--doc") options.doc = args[++index];
    else if (arg === "--goal") options.goal = args[++index];
    else if (arg === "--assigned-role") options.assignedRole = args[++index];
    else if (arg === "--depends-on") options.dependsOn.push(args[++index]);
    else if (arg === "--category") options.category = args[++index];
    else if (arg === "--task") options.task = args[++index];
    else if (arg === "--task-file") options.taskFile = args[++index];
    else if (arg === "--resume") options.resume = args[++index];
    else if (arg === "--timeout-min") options.timeoutMin = args[++index];
    else if (arg === "--risk") options.risk = args[++index];
    else if (arg === "--read") options.readSet.push(args[++index]);
    else if (arg === "--file") options.writeSet.push(args[++index]);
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
    else if (arg === "--cite") options.cite = args[++index];
    else if (arg === "--agent-id") options.agentId = args[++index];
    else if (arg === "--run-id") options.runId = args[++index];
    else if (arg === "--run") options.run = args[++index];
    else if (arg === "--reason") options.reason = args[++index];
    else if (arg === "--failures") options.failures = args[++index];
    else if (arg === "--files") options.files = args[++index];
    else if (arg === "--evidence") options.evidence.push(args[++index]);
    else if (arg === "--head") options.head = args[++index];
    else if (arg === "--diff-project") throw retired("--diff-project");
    else if (arg === "--backup") options.backup = args[++index];
    else if (arg === "--tokens") options.tokens = Number(args[++index]);
    else if (arg === "--cost") options.cost = Number(args[++index]);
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
    else if (["--security-authorization", "--authorized-by", "--environment", "--expires-at", "--target",
      "--supports-subagents", "--without-subagents", "--work-item-id"].includes(arg)) throw retired(arg);
    else if (arg === "--objective") options.objective = args[++index];
    else if (arg === "--command") options.command = args[++index];
    else if (arg === "--detail") options.detail = args[++index];
    else if (arg === "--output-file") options.outputFile = args[++index];
    else if (arg === "--unit") options.unit = args[++index];
    else if (arg === "--repo") options.repo = args[++index];
    else if (arg === "--image" || arg === "--extra-mount" || arg === "--scratch") throw retired(arg);
    else if (arg === "--rebuild" || arg === "--max-files" || arg === "--max-file-bytes" || arg === "--limit") throw retired(arg);
    else if (arg === "--planning-context") throw retired(arg);
    else if (arg === "--budget") options.budget = Number(args[++index]);
    else if (arg === "--account") options.account = args[++index];
    else if (arg === "--priority") options.priority = args[++index];
    else if (arg === "--token-created") options.tokenCreated = args[++index];
    else if (arg === "--remote") options.remote = args[++index];
    else if (arg === "--project-id") options.projectId = args[++index];
    else if (arg === "--machine") options.machine = args[++index];
    else if (arg === "--part") options.part = args[++index];
    else if (arg === "--share") options.share = args[++index];
    else if (POSITIONAL_COMMANDS.has(command) && !arg.startsWith("--") && options.positional === undefined) options.positional = arg;
    else if (MULTI_POSITIONAL_COMMANDS.has(command) && !arg.startsWith("--")) (options.positionals ??= []).push(arg);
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
/** Los flags que documenta el uso de un comando: los únicos que el hook de credenciales completa. */
export function acceptedFlags(name) {
  return [...new Set(usageEntries().filter((entry) => entry.name === name).flatMap(({ syntax }) => [...syntax.matchAll(/--[a-z0-9-]+/g)].map((match) => match[0])))];
}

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

const USAGE_ERROR = /Argumento desconocido|Comando desconocido|sin valor|requiere --|debe ser texto|debe ser relativa|debe ser una ruta|debe ser una lista|debe ser un objeto|formato inválido|necesita al menos|WORK-ITEM-KIND-REQUIRED/;
const CLAIM_ERROR = /Conflicto con claim activo|CLAIM-CONFLICT|ACTOR-CLAIM-(?:MISMATCH|INACTIVE)|EXECUTION-CLAIM-IDENTITY-MISMATCH|no tiene claim activo|no pertenece al claim activo/;
const INFRASTRUCTURE_ERROR = /git .* fallo|\b(?:ENOENT|EACCES|EPERM|ECONNREFUSED|EADDRINUSE|ENOSPC)\b|INFRASTRUCTURE/;
const GATE_ERROR = /AUTHORITY|GRANT-|APPROVAL|AUTHORIZ|FORBIDDEN|OWNER-|AUDITOR-|AUDIT-NO-CANDIDATE|EXECUTION-CLAIM-|HISTORY-AUDITOR|CONFIGURATION-REQUIRED|RELEASE-|SENSITIVE-|DRIFT|no espera auditoria|Human gate|requiere --apply/;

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

/** Imprime la salida del comando y devuelve el texto impreso (lo que mide `next`). */
function printJson(value) {
  const text = output.agent ? JSON.stringify(projectForAgent(output.command, value)) : JSON.stringify(value, null, 2);
  console.log(text);
  return text;
}

// Los ficheros de entrada son JSON dentro de la instalación, nombrados como en
// cualquier CLI (E1, 20.1.0): `cliInputPath` es el único resolutor. Una ruta
// escrita dentro de otro fichero (`code_unit` de un `--from`) no depende de
// desde dónde se ejecuta: con `fromRoot` se lee relativa a la raíz.
/**
 * Lo escrito por work:add o work:update con lo que la planificación hizo con su
 * `needs_external` (W1, 21.3.0): quién lo cubre y el permiso que Nilo dejó en el
 * Human-Gate. Sin necesidad, lo escrito tal cual.
 */
async function withExternalNeed(options, unit, written) {
  const need = await planExternalNeed({ project: options.project, unit, sessionId: options.sessionId });
  return need ? { ...written, external_need: need } : written;
}

/**
 * Lo planificado con las notas abiertas que tienen que ver con sus units (NT2,
 * 1.4.0): las que citan una ruta de su write_set o hablan de lo mismo, con su
 * razón, para que el planner las enlace en `notes`. Sin ninguna, tal cual.
 */
async function withRelatedNotes(project, items, written) {
  const related = await relatedNotes(project, items.map((item) => ({ id: item.id, goal: item.goal, write_set: item.write_set ?? [], notes: item.notes ?? [] })));
  return related.notes.length ? { ...written, related_notes: related.notes, related_notes_hint: related.hint } : written;
}

async function readProjectJson(project, path, label, { fromRoot = false } = {}) {
  return (await readProjectJsonInput(project, path, label, { fromRoot })).value;
}

// Conserva la ruta relativa a la raíz junto al valor. Sólo los comandos que
// construyen un candidato de código la usan para separar su propio JSON de la
// entrega; los demás consumidores no cambian de contrato.
async function readProjectJsonInput(project, path, label, { fromRoot = false } = {}) {
  const root = await resolveProject(project ?? ".");
  const { absolute, relativePath } = await cliInputPath(root, path, label, fromRoot ? { base: root } : {});
  return { value: await readJson(absolute), relativePath };
}

function printInstall(plan, result, environment) {
  const verb = result.dryRun ? "CREARIA" : "CREADO";
  console.log(`${verb}: ${result.created.length}`);
  for (const path of result.created) console.log(`  + ${path}`);
  console.log(`PRESERVADO: ${result.preserved.length}`);
  for (const path of result.preserved) console.log(`  = ${path}`);
  console.log(`REEMPLAZADO: ${result.replaced?.length ?? 0}`);
  for (const path of result.replaced ?? []) console.log(`  ~ ${path}`);
  console.log(`GITIGNORE ACTUALIZADO: ${result.updated?.length ?? 0}`);
  for (const path of result.updated ?? []) console.log(`  ~ ${path}`);
  console.log(`INSTRUCCIONES PRESERVADAS: ${result.preservedInstructions?.length ?? 0}`);
  for (const entry of result.preservedInstructions ?? []) console.log(`  + ${entry.path}${entry.preserved_at ? ` -> ${entry.preserved_at}` : ""}`);
  console.log(`Proyecto: ${plan.root}`);
  if (plan.scm === "none") {
    console.log(`Control de versiones: ninguno (scm.provider none). Nilo mide y congela con instantáneas propias en .Nilo/scm/`
      + (result.scm ? `; base ${result.scm.head.slice(0, 12)} con ${result.scm.files} ficheros` : "") + ".");
  }
  // La exploración es el primer trabajo de una instalación nueva (F1, 18.0.0).
  if (result.exploration) {
    console.log(`EXPLORACIÓN: ${result.exploration.status}; next sólo ofrece explorar hasta que haya informe (${result.exploration.command}; método: ${result.exploration.guide})`);
  }
  // Lo que falta del entorno lo dice init (R10, 13.0.0).
  if (!environment) return;
  const { missing } = environment;
  console.log(`ENTORNO: ${missing.length ? `falta ${missing.length}` : "completo"}`);
  for (const entry of missing) console.log(`  ! ${entry.tool} (${entry.state === "unsupported" ? "versión no soportada" : "no está"}): ${entry.why}; ${entry.remedy}`);
}

export async function runCli(args) {
  if (args.length === 1 && args[0] === "--version") {
    console.log(`Nilo ${VERSION}`);
    return;
  }

  const { command, options } = parseArgs(args);
  output = { command, agent: agentMode(options) };
  if (options.help || command === "help") {
    console.log(help);
    return;
  }
  // Un comando desconocido o retirado responde por su nombre, no por la carpeta.
  if (command === "git:identity:guard" && options.repository === undefined && options.project !== undefined) options.repository = options.project;
  if (!INSTALLING.has(command) && usageEntries().some((entry) => entry.name === command)) {
    options.project = await commandProject(command, options.project);
    // En el run de un rol (K2, 22.8.0), las credenciales que faltan salen de su entorno, sea cual sea el proveedor.
    if (process.env[EXTERNAL_ENV] && options.project) {
      const accepted = acceptedFlags(command);
      const known = await runCredentials(options.project, { command, id: options.id ?? null, block: options.block ?? null });
      for (const [flag, key] of [["--agent-id", "agentId"], ["--claim-id", "claimId"], ["--delegation-id", "delegationId"]]) {
        if (accepted.includes(flag) && options[key] === undefined && known[key]) options[key] = known[key];
      }
    }
  }

  if (command === "init" || command === "mount") {
    const { root: project, scm } = await resolveInstallTarget(options.project ?? ".", options.scm);
    const plan = await buildInstallPlan({ ...options, project, scm });
    const result = await applyInstallPlan(plan, options);
    printInstall(plan, result, await inspectEnvironment({ scm: plan.scm }));
    return;
  }


  if (command === "doctor") {
    // La detección de las CLIs que pueden ejecutar roles, si caducó (E1, 22.5.0): desde el comando, nunca en un hook.
    const installed = await containingProject(options.project ?? ".").catch(() => null);
    if (installed) await refreshObservations(installed);
    const report = await doctor(options.project, { probe: Boolean(options.probe) });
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
  // La respuesta es la del hook de Claude Code: JSON en una línea, sin el modo agente.
  if (command === "credentials:hook") {
    let raw = "";
    for await (const chunk of process.stdin) raw += chunk;
    process.stdout.write(JSON.stringify(await credentialsHook({ project: options.project, input: JSON.parse(raw || "{}"), accepts: acceptedFlags })));
    return;
  }
  if (command === "session:hook") {
    let raw = "";
    for await (const chunk of process.stdin) raw += chunk;
    process.stdout.write(JSON.stringify(await sessionHook({ project: options.project, host: options.host, input: JSON.parse(raw || "{}") })));
    return;
  }
  if (command === "session:capability") { printJson(await declareSubagentCapability(options)); return; }
  if (command === "session:purpose") {
    printJson(await setSessionPurpose({ project: options.project, sessionId: options.sessionId, purpose: options.positional, stream: options.stream ?? null,
      initiatives: options.initiatives ? String(options.initiatives).split(",").map((id) => id.trim()).filter(Boolean) : null }));
    return;
  }
  if (command === "autonomy:hook") {
    let raw = "";
    for await (const chunk of process.stdin) raw += chunk;
    process.stdout.write(JSON.stringify(await autonomyHook({ project: options.project, input: JSON.parse(raw || "{}") })));
    return;
  }
  if (command === "write:gate") {
    const root = await resolveProject(options.project);
    const path = options.paths.at(-1);
    printJson({ path, ...await writeDecision(root, path, { agentId: options.agentId ?? null, sessionId: options.sessionId ?? null, record: true }) });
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
  if (command === "delegation:hook") {
    let raw = "";
    for await (const chunk of process.stdin) raw += chunk;
    await launchHook({ project: options.project, input: JSON.parse(raw || "{}") });
    // Sólo registra: la respuesta del hook nunca bloquea.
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
  if (command === "metrics:session:hook") {
    let raw = "";
    for await (const chunk of process.stdin) raw += chunk;
    await recordSessionUsage({ project: options.project, host: options.host, input: JSON.parse(raw || "{}") });
    // Sólo mide: la respuesta del hook nunca bloquea.
    process.stdout.write("{}");
    return;
  }
  if (command === "metrics:flow") {
    printJson(await flowMetrics({ project: options.project, since: options.since, until: options.until, initiative: options.initiativeId }));
    return;
  }
  if (command === "metrics:subagents") { printJson(await summarizeSubagentMetrics({ project: options.project, since: options.since, role: options.role })); return; }
  if (command === "scm:use") { printJson(await useScmProvider(options)); return; }
  if (command === "scm:status") { printJson(await scmStatus(options)); return; }
  if (command === "scm:commit") { printJson(await scmCommit(options)); return; }
  if (command === "report") { printJson(await absenceReport({ project: options.project })); return; }
  if (command === "view") {
    if (options.json) { printJson(await projectView(options.project)); return; }
    if (options.export !== undefined) { printJson(await exportView({ project: options.project, out: options.export })); return; }
    // El ciclo de vida de la vista abierta es de #view/launch (L1, 22.2.0): aquí sólo se elige cuál.
    const root = await resolveProject(options.project ?? ".");
    const port = Number.isInteger(options.port) ? options.port : null;
    const open = async (url) => (options.noOpen ? { opened: false, reason: "--no-open" } : openInBrowser(url));
    if (options.stop) { printJson(await stopView(root)); return; }
    if (options.foreground) { await foregroundView(root, { port, open, report: printJson }); return; }
    printJson(await launchView(root, { port, open }));
    return;
  }
  if (command === "autonomy:offer") {
    printJson(await answerAutonomyOffer({ project: options.project, answer: options.decline ? "declined" : options.later ? "later" : null })); return;
  }
  if (command === "autonomy:setup") {
    const result = await setupAutonomy({ project: options.project, initiatives: options.initiatives, daily: options.daily ?? null, positionals: options.positionals ?? [], zone: options.zone, type: options.type, account: options.account });
    printJson(result); return;
  }
  if (command === "autonomy:install") { printJson(await installAutonomy({ project: options.project, type: options.type, account: options.account, tokenCreated: options.tokenCreated })); return; }
  if (command === "autonomy:uninstall") { printJson(await uninstallAutonomy({ project: options.project })); return; }
  if (command === "autonomy:inspect:on" || command === "autonomy:inspect:off") {
    printJson(await setInspection({ project: options.project, enabled: command === "autonomy:inspect:on" })); return;
  }
  if (command === "autonomy:status") { printJson(await autonomyStatus()); return; }
  if (command === "autonomy:on") { printJson(await activateAutonomy({ project: options.project, initiatives: options.initiatives, positionals: options.positionals ?? [], daily: options.daily ?? null, zone: options.zone, dryRun: options.dryRun === true })); return; }
  if (command === "autonomy:takeover") { printJson(await takeoverUnattended({ project: options.project, sessionId: options.sessionId })); return; }
  if (command === "autonomy:off") { printJson(await deactivateAutonomy({ project: options.project })); return; }
  if (command === "initiative:priority") { printJson(await setInitiativePriority({ project: options.project, initiativeId: options.initiativeId, priority: options.priority })); return; }
  if (command === "stream:list") { printJson(await listStreams(options.project)); return; }
  if (command === "stream:assign") { printJson(await assignStream(options)); return; }
  if (command === "stream:pause") {
    printJson(await pauseStreams({ project: options.project, streams: options.stream, all: options.all === true, except: options.except ?? null,
      reason: options.reason ?? null, sessionId: options.sessionId ?? null }));
    return;
  }
  if (command === "stream:resume") { printJson(await resumeStream({ project: options.project, stream: options.stream })); return; }
  if (command === "wake") { printJson(options.probe ? await runWakeProbe() : await runWake({ launch: launchUnattended })); return; }
  if (command === "wake:probe-beat") { await probeBeat({ wakePid: Number(options.wakePid), afterMs: Number(options.afterMs) }); return; }
  if (command === "unattended:supervise") { printJson(await superviseUnattended({ project: options.project, sessionId: options.run })); return; }
  if (command === "hub:init" || command === "hub:join") {
    printJson(await (command === "hub:init" ? initHub : joinHub)({ remote: options.remote, project: options.project ?? null })); return;
  }
  if (command === "hub:sync") { printJson(await publishHub({ project: options.project ?? null })); return; }
  if (command === "hub:contract:publish") {
    printJson(await publishHubContract({ project: options.project, id: options.id, document: await readProjectJson(options.project, options.from, "--from") })); return;
  }
  if (command === "initiative:share") {
    printJson(await shareInitiative({ project: options.project, initiative: options.initiativeId, part: options.part, objective: options.objective,
      contract: options.contractPath ?? null, sessionId: options.sessionId })); return;
  }
  if (command === "hub:part:deliver") {
    printJson(await deliverPart({ project: options.project, share: options.share, contract: options.contractPath ?? null, sessionId: options.sessionId })); return;
  }
  if (command === "hub:report") { printJson(await hubReport()); return; }
  if (command === "hub:show") { printJson(await showHub({ machine: options.machine, projectId: options.projectId, contract: options.contractPath })); return; }
  if (command === "hub:contract:read") { printJson(await readHubContract({ project: options.project, projectId: options.projectId, id: options.id, pin: options.pin === true })); return; }
  if (command === "wake:runs") { printJson(await wakeRuns({ since: options.since, project: options.project })); return; }
  if (command === "agents:autonomy") {
    printJson(await configureAutonomy({ project: options.project, enabled: options.on ? true : options.off ? false : undefined,
      presenceMinutes: options.presenceMinutes }));
    return;
  }
  if (command === "owner:show") { printJson(await showOwnerProfile(options)); return; }
  if (command === "ui:paths") { printJson(await uiPathsCommand(options)); return; }
  if (command === "memory:add") {
    printJson(await writeMemory({ project: options.project, name: options.name, description: options.description,
      type: options.type, body: options.body, paths: options.paths, topic: options.topic ?? null, core: Boolean(options.core) }));
    return;
  }
  if (command === "memory:list") { printJson(await memoryStatus({ project: options.project })); return; }
  if (command === "memory:search") {
    printJson(await searchMemory({ project: options.project, query: options.positional, topic: options.topic ?? null, type: options.type ?? null, max: options.max ?? 10 }));
    return;
  }
  if (command === "memory:show") { printJson(await showMemory({ project: options.project, names: options.positionals ?? [] })); return; }
  if (command === "note:add") {
    printJson(await addNote({ project: options.project, title: options.title, body: options.body, kind: options.kind ?? "idea", topic: options.topic ?? null,
      paths: options.paths, to: options.to ?? null, origin: options.origin ?? "propietario" }));
    return;
  }
  if (command === "note:search") {
    printJson(await searchNotes({ project: options.project, query: options.positional, topic: options.topic ?? null, kind: options.kind ?? null,
      status: options.status ?? "abierta", max: options.max ?? 10 }));
    return;
  }
  if (command === "note:list") { printJson(await listNotes({ project: options.project, topic: options.topic ?? null, status: options.status ?? "abierta" })); return; }
  if (command === "note:show") { printJson(await showNotes({ project: options.project, ids: options.positionals ?? [] })); return; }
  if (command === "note:close") {
    const as = [options.resolved && "resuelta", options.discarded && "descartada", options.duplicateOf && "duplicada"].filter(Boolean);
    if (as.length > 1) throw new Error("NOTE-CLOSE-INVALID: una nota se cierra de una sola forma: --resolved, --discarded o --duplicate-of");
    printJson(await closeNote({ project: options.project, id: options.positional, as: as[0] ?? null, evidence: options.evidence?.join("\n") || null,
      reason: options.reason ?? null, duplicateOf: options.duplicateOf ?? null, paths: options.paths, by: options.by ?? "propietario" }));
    return;
  }
  if (command === "note:import") {
    printJson(await importNote({ project: options.project, memory: options.memory ?? null, doc: options.doc ?? null, title: options.title ?? null,
      kind: options.kind ?? "mejora" }));
    return;
  }
  if (command === "note:import:restore") { printJson(await restoreImport({ project: options.project, id: options.id })); return; }
  if (command === "note:import:list") { printJson(await importReport({ project: options.project })); return; }
  if (command === "note:review") { printJson(await reviewNotes({ project: options.project, ...(options.max !== undefined ? { max: options.max } : {}) })); return; }
  if (command === "note:reopen") { printJson(await reopenNote({ project: options.project, id: options.positional, by: options.by ?? "propietario" })); return; }
  if (command === "memory:sync") { printJson(await syncMemoryIndex({ project: options.project })); return; }
  if (command === "memory:recover") { printJson(await recoverMemory({ project: options.project })); return; }
  if (command === "memory:review") { printJson(memoryReviewBrief(await prepareMemoryReview({ project: options.project }))); return; }
  if (command === "memory:review:check") { printJson(await checkMemorySources({ project: options.project })); return; }
  if (command === "memory:review:finish") {
    const response = await readProjectJsonInput(options.project, options.response, "response");
    printJson(await finishMemoryReview({ project: options.project, response: response.value })); return;
  }
  if (command === "memory:review:restore") { printJson(await restoreMemoryReview({ project: options.project, id: options.id })); return; }
  if (command === "memory:review:cancel") { printJson(await cancelMemoryReview({ project: options.project, id: options.id })); return; }
  if (command === "memory:review:history") { printJson(await memoryReviewHistory({ project: options.project })); return; }
  if (command === "memory:review:show") { printJson(await showMemoryReview({ project: options.project, id: options.id })); return; }
  if (command === "memory:reset-context") { printJson(await resetMemoryContext({ project: options.project, sessionId: options.sessionId })); return; }
  if (command === "memory:remove") { printJson(await removeMemory({ project: options.project, name: options.name })); return; }
  if (command === "explore") { printJson(await startExploration({ project: options.project, sessionId: options.sessionId })); return; }
  if (command === "explore:classify") { printJson(await classifyExploration({ project: options.project, sessionId: options.sessionId })); return; }
  if (command === "explore:report") { printJson(await writeExplorationReport({ project: options.project })); return; }
  if (command === "explore:apply") { printJson(await applyExploration({ project: options.project, sessionId: options.sessionId })); return; }
  if (command === "explore:verify") {
    const verified = await verifyExploration({ project: options.project, findings: options.findings ?? [] });
    printJson(verified);
    if (!verified.ok) process.exitCode = 1;
    return;
  }
  if (command === "explore:finding") {
    if (options.from === undefined) {
      if (options.id === undefined || (options.request === undefined && options.rollback === undefined)) {
        throw new Error("FINDING-INVALID: explore:finding exige --from FILE, o --id H-NNN con --request SLUG o --rollback TEXT");
      }
      const root = await resolveProject(options.project);
      await readExplorationFinding(root, options.id);
      printJson(await annotateExplorationFinding(root, options.id, { ...(options.request !== undefined ? { request: options.request } : {}),
        ...(options.rollback !== undefined ? { rollback: options.rollback } : {}) }));
      return;
    }
    printJson(await recordExplorationFinding({ project: options.project, input: await readProjectJson(options.project, options.from, "--from"),
      id: options.id ?? null, agentId: options.agentId ?? null }));
    return;
  }
  if (command === "inspect") { printJson(await runInspection({ project: options.project })); return; }
  if (command === "inspect:triage") { printJson(await triageInspection({ project: options.project, sessionId: options.sessionId })); return; }
  if (command === "inspect:decide") {
    if ([options.authorize, options.decline, options.later].filter(Boolean).length > 1) throw new Error("INSPECT-DECISION-INVALID: --authorize, --decline o --later, sólo uno");
    if ((options.findings ?? []).length !== 1) throw new Error("INSPECT-DECISION-INVALID: un hallazgo por decisión: --finding H-NNN");
    printJson(await decideInspection({ project: options.project, sessionId: options.sessionId, finding: options.findings[0],
      decision: options.authorize ? "authorize" : options.decline ? "decline" : options.later ? "later" : null, initiative: options.initiativeId })); return;
  }
  if (command === "inspect:explore") { printJson(await startInspectionExplore({ project: options.project, sessionId: options.sessionId })); return; }
  if (command === "explore:findings") { printJson({ findings: await listExplorationFindings(await resolveProject(options.project)) }); return; }
  if (command === "explore:probe") {
    // La vía por ssh se retiró en 22.0.0 (X1): se dice cuál es la nueva, no un «desconocido».
    if (options.host !== undefined) throw new Error(PROBE_HOST_RETIRED);
    const params = parseProbeParams(options.params);
    for (const name of ["query", "url"]) {
      if (options[name] === undefined) continue;
      if (params[name] !== undefined && params[name] !== options[name]) throw new Error(`PROBE-PARAM-INVALID: ${name} repetida con valores distintos`);
      params[name] = options[name];
    }
    printJson(options.type === undefined ? { types: probeCatalog() }
      : await runProbe({ project: options.project, type: options.type, params }));
    return;
  }
  if (command === "deploy:config") { printJson(await configureDeploy({ project: options.project, command: options.command })); return; }
  if (command === "deploy") {
    const result = await runDeploy({ project: options.project });
    printJson(result);
    if (result.status !== "DEPLOYED") process.exitCode = 1;
    return;
  }
  if (command === "git:identity:show") { printJson(await showGitIdentity(options)); return; }
  if (command === "git:identity:apply") { printJson(await applyGitIdentity(options)); return; }
  if (command === "git:hooks:install") { printJson(await installGitHooks(options)); return; }
  if (command === "git:identity:check") { printJson(await checkGitIdentity(options)); return; }
  if (command === "git:identity:guard") {
    let stdin = "";
    if (options.hook === "pre-push") for await (const chunk of process.stdin) stdin += chunk;
    const verdict = await guardGitIdentity({ project: options.project, repository: options.repository ?? null, hook: options.hook, stdin,
      command: options.command ?? "", agentId: options.agentId ?? null, sessionId: options.sessionId ?? null });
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
  if (command === "owner:set") {
    const fields = options.from === undefined ? undefined : await readProjectJson(options.project, options.from, "--from");
    printJson(await setOwnerProfile({ ...options, fields })); return;
  }


  // `nilo next` es quien entrega al orchestrator (también desde el hook de contexto): imprime la decisión y
  // después aplica sus efectos (V1, 22.4.1). Los demás lectores de next sólo deciden.
  if (command === "next") {
    const startedAt = new Date();
    // Lo sin dueño se mide en vivo sólo al pedirlo (RD2, 1.6.0); si no, next enseña la última medida del cierre del turno.
    // La decisión anterior de la sesión si nada de lo que lee cambió (RD3, 1.6.0); si no, una nueva, que se guarda tras aplicar sus efectos.
    const { payload, effects, remember } = await reusableNextDecision({ ...options, liveUnowned: options.detail === "unowned" });
    // La sección entera, también para un agente: es lo que la salida compacta resume (NX1, 1.5.0).
    if (options.detail !== undefined) output.command = "next:detail";
    const text = printJson(options.detail !== undefined ? nextDetail(payload, options.detail) : payload);
    const endedAt = new Date();
    await applyNextEffects(options.project ?? ".", effects, { unattended: Boolean(process.env[UNATTENDED_ENV]) });
    await remember();
    // Lo que cuesta cada turno (ME1, 1.5.0): una sección pedida aparte no es un turno.
    if (options.detail === undefined) await recordNextTurn(options.project ?? ".", { startedAt, endedAt, bytes: Buffer.byteLength(text, "utf8"), sessionId: options.sessionId ?? null });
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

  if (command === "context") {
    console.log(await renderCurrentHandoff(options.project));
    return;
  }

  if (command === "generate") {
    const generated = await generateCurrent(options.project);
    printJson(options.handoff ? { current: generated.current, handoff: (await writeHandoff(options.project)).path } : generated.current);
    return;
  }

  if (command === "work:add" && options.from !== undefined) {
    const spec = await readProjectJson(options.project, options.from, "--from");
    // El code_unit puede venir como ruta a su JSON: se lee con las mismas reglas.
    const codeUnit = typeof spec?.code_unit === "string" ? await readProjectJson(options.project, spec.code_unit, "code_unit", { fromRoot: true }) : undefined;
    const item = await addWorkItemFromSpec({ project: options.project, spec, source: options.from, codeUnit, dryRun: options.dryRun,
      agentId: options.agentId, claimId: options.claimId, delegationId: options.delegationId, sessionId: options.sessionId });
    if (!options.dryRun) await generateCurrent(options.project);
    printJson(options.dryRun ? item : await withRelatedNotes(options.project, [item], await withExternalNeed(options, item.id, item)));
    return;
  }

  if (command === "work:add") {
    if (options.codeUnitPath !== undefined) options.codeUnit = await readProjectJson(options.project, options.codeUnitPath, "--code-unit");
    const item = await addWorkItem({ ...options, executionProfile: options.profile });
    await generateCurrent(options.project);
    printJson(await withRelatedNotes(options.project, [item], await withExternalNeed(options, item.id, item)));
    return;
  }

  if (command === "work:quick") {
    const result = await quickRequest(options);
    if (!options.dryRun) await generateCurrent(options.project);
    printJson(options.dryRun ? result : await withRelatedNotes(options.project, [result.unit], result));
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



  if (command === "work:update") {
    if (options.from === undefined) throw new Error("WORK-UPDATE-INVALID: work:update exige --from FILE con los campos que cambian");
    const spec = await readProjectJson(options.project, options.from, "--from");
    // Como en work:add --from, el code_unit puede venir como ruta a su JSON.
    if (typeof spec?.code_unit === "string") spec.code_unit = await readProjectJson(options.project, spec.code_unit, "code_unit", { fromRoot: true });
    const result = await updateWorkUnit({ project: options.project, id: options.id, spec, reason: options.reason,
      agentId: options.agentId, claimId: options.claimId, delegationId: options.delegationId, sessionId: options.sessionId });
    await generateCurrent(options.project);
    const withNeed = result.change.fields.includes("needs_external") ? await withExternalNeed(options, options.id, result) : result;
    printJson(await withRelatedNotes(options.project, [result.item], withNeed));
    return;
  }

  if (command === "work:block:scope") {
    printJson(await expandBlockScope({ project: options.project, block: options.block, add: options.add, reason: options.reason,
      sessionId: options.sessionId }));
    return;
  }

  if (command === "work:split") {
    const result = await splitInitiative({ project: options.project, initiative: options.initiativeId, units: options.units, title: options.title,
      initiativePurpose: options.initiativePurpose, initiativeRelease: options.initiativeRelease, reason: options.reason, sessionId: options.sessionId });
    await generateCurrent(options.project);
    printJson(result);
    return;
  }

  if (command === "work:remove") {
    const root = await resolveProject(options.project);
    const block = await blockOf(root, options.id).catch(() => null);
    const result = await removeWorkUnit({ project: options.project, id: options.id, reason: options.reason,
      agentId: options.agentId, claimId: options.claimId, delegationId: options.delegationId, sessionId: options.sessionId });
    await generateCurrent(options.project);
    // Era la última abierta de su bloque: las demás se cerraron por separado y nadie las comprobó juntas (VF2, 1.7.0).
    const joint = block && options.sessionId && (await blockAuditState(root, block.ref).catch(() => null))?.ready === "joint"
      ? await launchReadyUnits({ root, block: block.ref, sessionId: options.sessionId }) : null;
    printJson({ ...result, ...(joint ? { block_run: joint } : {}) });
    return;
  }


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
    const written = await writeWorkPlan({ ...options, plan });
    const root = await resolveProject(options.project);
    const ids = written.initiatives.flatMap((initiative) => initiative.phases.flatMap((phase) => phase.blocks.flatMap((block) => block.units.map((unit) => unit.work_item_id))));
    const items = [];
    for (const id of ids) items.push((await getWorkItem(root, id)).item);
    // La revisión del plan de lo que se escribió (PL1, 1.5.0): el árbol no cambia las units, así que avisa.
    const lint = await lintPlan({ project: root, initiatives: written.initiatives.map((initiative) => initiative.id) });
    printJson({ ...await withRelatedNotes(options.project, items, written), plan_lint: lint });
    return;
  }

  if (command === "plan:audit") {
    printJson(await recordPlanAudit({ project: options.project, initiative: options.initiativeId, agentId: options.agentId, delegationId: options.delegationId,
      verdict: options.verdict, findings: options.findings ?? [] }));
    return;
  }
  if (command === "plan:lint") {
    printJson(await lintPlan({ project: options.project, initiatives: options.initiativeId ? [options.initiativeId] : null }));
    return;
  }

  if (command === "work:reconcile") { printJson(await reconcileWorkTree(options)); return; }
  if (command === "work:verify") { printJson(await verifyWorkTree(options)); return; }
  if (command === "work:archive") { if (!options.apply) throw new Error("work:archive requiere --apply"); printJson(await archiveDoneWork(options)); return; }
  if (command === "work:index:rebuild") { if (!options.apply) throw new Error("work:index:rebuild requiere --apply"); printJson(await rebuildWorkIndex(options.project)); return; }

  if (command === "work:search") {
    printJson(await searchWork(options));
    return;
  }

  if (command === "tool:gate") {
    let raw = "";
    for await (const chunk of process.stdin) raw += chunk;
    const verdict = await toolDecision(await resolveProject(options.project), JSON.parse(raw || "{}"));
    process.stdout.write(JSON.stringify(hostOutput(options.host ?? "claude", verdict) ?? {}));
    return;
  }

  if (command === "claim") {
    // Una consulta no reclama units (SES1, 1.4.0): la sesión llega en el entorno de su Bash, también a sus subagentes.
    if (process.env[SESSION_ENV]) await assertWorkSession(await resolveProject(options.project), process.env[SESSION_ENV]);
    const claim = options.block ? await claimBlock(options) : await claimWorkItem(options);
    // En el run de un rol (K2, 22.8.0) el claim se liga a su agente desde el entorno, sin depender del hook del proveedor.
    if (process.env[EXTERNAL_ENV] && process.env[ROLE_AGENT_ENV] && claim?.claim_id) {
      await bindClaim({ project: options.project, claimId: claim.claim_id, agentId: process.env[ROLE_AGENT_ENV] });
    }
    await generateCurrent(options.project);
    printJson(claim);
    return;
  }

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
      questions: Array.isArray(input) ? input : input?.questions, sessionId: options.sessionId, agentId: options.agentId, claimId: options.claimId,
      delegationId: options.delegationId, owner: options.owner }));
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
    printJson(await recordDecision({ project: options.project, id: options.id, sessionId: options.sessionId, role: options.role,
      agentId: options.agentId, claimId: options.claimId, delegationId: options.delegationId, decision: options.decision }));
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



  if (command === "quality:validation:list") { printJson(await listQualityValidations(options.project)); return; }
  if (command === "structure:check") {
    // Sin exigir instalación: en el árbol aislado de un bloque no hay .Nilo/ (E1, 22.8.0).
    const report = await structureCheck(resolve(options.project ?? "."), { base: options.base ?? "HEAD" });
    printJson(report);
    if (!report.ok) process.exitCode = 1;
    return;
  }
  if (command === "architecture:show") { printJson(await showArchitecture({ project: options.project, app: options.app ?? null, change: Boolean(options.change) })); return; }
  if (command === "architecture:propose") { printJson(await proposeArchitecture({ project: options.project, sessionId: options.sessionId, app: options.app ?? null, change: Boolean(options.change) })); return; }
  if (command === "architecture:apply") { printJson(await applyArchitecture({ project: options.project, sessionId: options.sessionId })); return; }

  if (command === "quality:validation:add") {
    printJson(await addQualityValidation({ project: options.project, id: options.id, category: options.category, scope: options.scope,
      command: options.command, apply: options.apply }));
    return;
  }

  if (command === "failures:list") { printJson(await listFailures({ project: options.project, all: Boolean(options.all) })); return; }
  if (command === "failures:dismiss") {
    printJson(await dismissFailures({ project: options.project, sessionId: options.sessionId, failures: listOption(options.failures), reason: options.reason }));
    return;
  }
  if (command === "failures:check") {
    printJson(await checkFailures({ project: options.project, sessionId: options.sessionId, id: options.id, category: options.category, scope: options.scope,
      command: options.command, failures: listOption(options.failures), files: listOption(options.files) }));
    return;
  }

  if (command === "quality:validation:remove") { printJson(await removeQualityValidation(options)); return; }

  if (command === "quality:doctor") {
    const report = await qualityDoctor(options.project);
    printJson(report);
    if (!report.ok) process.exitCode = 1;
    return;
  }

  if (command === "session:list") { printJson(await listAgentSessions(options.project)); return; }
  if (command === "delegation:add") {
    // Desde un comando, nunca desde un hook (E1, 22.5.0): las CLIs que el rol puede usar (EJ1) se vuelven a observar si caducó su observación.
    if (options.role && options.sessionId) {
      const root = await resolveProject(options.project);
      const session = await readAgentSession(root, options.sessionId);
      const providers = session ? await roleExecutorProviders(root, { role: options.role, principal: session.provider }) : [];
      if (providers.length) await refreshObservations(root, { principal: session.provider, providers });
    }
    printJson(await createDelegation(options)); return;
  }
  if (command === "delegation:complete") { printJson(await completeDelegation(options)); return; }
  if (command === "delegation:started") { printJson(await confirmDelegationLaunch(options)); return; }
  if (command === "delegation:list") { printJson(await listDelegations(options.project)); return; }
  if (command === "external:list") {
    printJson(await listExternalAgents({ project: options.project, sessionId: options.sessionId, initiative: options.initiativeId }));
    return;
  }
  if (command === "external:run") {
    const result = await runExternalAgent({ project: options.project, sessionId: options.sessionId, initiative: options.initiativeId, id: options.id,
      provider: options.provider, resume: options.resume, task: options.task, taskFile: options.taskFile, write: options.write === true, timeoutMin: options.timeoutMin,
      background: options.background === true });
    printJson(result);
    if (result.status !== "COMPLETED" && result.status !== "RUNNING") process.exitCode = 1;
    return;
  }
  if (command === "external:status") {
    const result = await externalRunStatus({ project: options.project, run: options.run, id: options.id, initiative: options.initiativeId, wait: options.wait === true });
    printJson(result);
    if (options.run !== undefined && result.status !== "COMPLETED" && result.status !== "RUNNING") process.exitCode = 1;
    return;
  }
  if (command === "external:supervise") {
    const run = await superviseExternalRun({ project: options.project, runId: options.run });
    // Lo que entregó un rol en la otra CLI se juzga desde aquí, fuera de su aislamiento (VF1, 1.6.1).
    if (run.role_run && run.work_item_id) await launchDeliveredBlock({ project: options.project, unit: run.work_item_id, delegationId: run.role_run.delegation_id });
    if (run.status !== "COMPLETED") process.exitCode = 1;
    return;
  }
  if (command === "agents:doctor") { const report = await agentRuntimeDoctor(options.project); printJson(report); if (!report.ok) process.exitCode = 1; return; }
  if (command === "roles:list") { printJson(await listRoles(options.project)); return; }
  if (command === "profile:show") { printJson(await showModelProfile({ project: options.project })); return; }
  if (command === "profile:set") {
    const configured = await setModelProfile({ project: options.project, profile: options.modelProfile, role: options.role, model: options.model, effort: options.effort, clear: Boolean(options.clear),
      executor: options.executor, launchMemory: options.launchMemory, provider: options.provider, family: options.family });
    // Cambiar el perfil regenera lo que lo aplica (P2, 22.5.0): los perfiles nativos generados y la sesión, si la integración está.
    const root = await resolveProject(options.project);
    const installed = (await agentIntegrationStatus(root)).status !== "missing";
    const integration = installed ? await syncAgentIntegration({ project: root, apply: true }) : null;
    printJson({ ...configured, integration: integration ? { native_profiles: integration.native_profiles, session: integration.session }
      : "la integración de agente no está instalada: el perfil se aplicará cuando la instales (nilo agents:integration --apply)" }); return;
  }
  if (command === "roles:doctor") { const report = await roleMatrixDoctor(options.project); printJson(report); if (!report.ok) process.exitCode = 1; return; }
  if (command === "upgrade") { printJson(await applyUpgrade(options)); return; }
  if (command === "upgrade:verify") { printJson(await verifyBackup(options.backup)); return; }
  if (command === "upgrade:rollback") { printJson(await rollbackUpgrade(options)); return; }
  if (command === "update") { printJson(await runUpdate({ apply: options.apply, save: options.save, project: options.project })); return; }
  if (command === "harness:feedback") { printJson(await sendFeedback(options)); return; }
  if (command === "harness:feedback:publish") removedPublish();
  if (command === "harness:feedback:list") { printJson(await listFeedback()); return; }
  if (command === "harness:feedback:show") { printJson(await showFeedback()); return; }
  if (command === "harness:feedback:comment") { printJson(await commentFeedback()); return; }
  if (command === "filesystem:doctor") { const report = await filesystemDoctor(options.project); printJson(report); if (!report.ok) process.exitCode = 1; return; }

  if (command === "metrics") {
    printJson(await collectMetrics(options.project, { id: options.id }));
    return;
  }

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

  if (command === "code:unit:validate") {
    const review = reviewCodeUnit(await readProjectJson(options.project, options.unit, "unit"));
    if (!review.ok) throw new Error(`CODE-UNIT-INVALID: ${review.errors.join("; ")}`);
    await validateExternalContractsForUnit({ project: options.project, unit: review.unit });
    // La advertencia se imprime con la unit, no en vez de ella: una unit que
    // nadie puede satisfacer se ve antes de delegarla, no al chocar el
    // implementador con su propio alcance.
    printJson({ ...review.unit, warnings: review.warnings, scope_notes: review.scope_notes });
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
    const delivered = await recordDeveloperRound({ project: options.project, id: options.id, agentId: options.agentId,
      claimId: options.claimId, delegationId: options.delegationId,
      model: options.model, response: response.value, cliInputPaths: [response.relativePath] });
    printJson({ ...delivered, block_run: await launchDeliveredBlock({ project: options.project, unit: delivered.unit_id, delegationId: options.delegationId }) });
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
    const debugged = await recordDebuggerRound({ project: options.project, id: options.id, agentId: options.agentId,
      claimId: options.claimId, delegationId: options.delegationId,
      model: options.model, diagnosis: diagnosis.value, cliInputPaths: [diagnosis.relativePath],
      scopeAuthorization: options.scopeAuthorization
        ? await readProjectJson(options.project, options.scopeAuthorization, "scope-authorization")
        : null,
      outcome: options.outcome });
    printJson(debugged.state !== "AUDITING" ? debugged
      : { ...debugged, block_run: await launchDeliveredBlock({ project: options.project, unit: debugged.unit_id, delegationId: options.delegationId }) });
    return;
  }

  if (command === "code:block:show") {
    printJson(await blockAuditState(await resolveProject(options.project), options.block));
    return;
  }

  if (command === "code:block:audit" || command === "code:block:accept") {
    // Desacoplados (BL2, 1.3.0): el veredicto lo deja el run; --wait lo espera aquí.
    const launched = command === "code:block:accept"
      ? await launchBlockRun({ project: options.project, kind: "accept", block: options.block, sessionId: options.sessionId })
      : await launchBlockRun({ project: options.project, kind: "audit", block: options.block, agentId: options.agentId, claimId: options.claimId,
        delegationId: options.delegationId, model: options.model,
        checkResults: options.checkResults ? await readProjectJson(options.project, options.checkResults, "check-results") : undefined });
    const result = options.wait === true && launched.status === "RUNNING"
      ? await blockRunStatus({ project: options.project, runId: launched.run_id, wait: true }) : launched;
    printJson(result);
    if (result.status === "FAILED" || result.status === "INTERRUPTED") process.exitCode = 1;
    return;
  }

  if (command === "code:block:checks") {
    const template = await blockCheckTemplate({ project: options.project, block: options.block, claimId: options.claimId });
    if (options.out !== undefined) {
      const root = await resolveProject(options.project);
      const target = resolve(root, String(options.out));
      const inside = relative(root, target);
      if (!inside || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) throw new Error(`--out está fuera del proyecto (${root}): ${options.out}`);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, `${JSON.stringify(template.check_results, null, 2)}
`, "utf8");
      printJson({ ...template, check_results: undefined, written: inside.split(sep).join("/"), checks: template.check_results.length });
      return;
    }
    printJson(template);
    return;
  }

  if (command === "code:block:status") {
    const result = await blockRunStatus({ project: options.project, runId: options.run, wait: options.wait === true });
    printJson(result);
    if (result.status === "FAILED" || result.status === "INTERRUPTED") process.exitCode = 1;
    return;
  }

  if (command === "code:block:supervise") {
    const result = await superviseBlockRun({ project: options.project, runId: options.run });
    if (result.status !== "COMPLETED") process.exitCode = 1;
    return;
  }

  if (command === "code:block:diagnose") {
    // Con --cite, la sesión cita un diagnóstico preexisting abierto de otro bloque (S2, 20.1.0): no hay fichero de diagnóstico.
    const diagnosis = options.cite === undefined ? (await readProjectJsonInput(options.project, options.diagnosis, "diagnosis")).value : undefined;
    printJson(await diagnoseBlock({ project: options.project, block: options.block, agentId: options.agentId, claimId: options.claimId,
      delegationId: options.delegationId, model: options.model, diagnosis, culprit: options.culprit, cite: options.cite, sessionId: options.sessionId }));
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
