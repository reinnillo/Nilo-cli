import { contractGaps, usageContracts } from "#cli/usage";
import { unknownArgument, unknownCommand } from "#cli/help";
import { t } from "#core/texts";

/**
 * Los argumentos de la CLI (TR1, 1.7.3): qué acepta, qué retiró cada versión y
 * si un comando está bien escrito, sin ejecutar ni cargar nada de lo que hace.
 */

/** Flags sin valor: parseArgs las fija a true y checkCliCommand no les busca valor. */
export const BOOLEAN_FLAGS = Object.freeze({
  "--dry-run": "dryRun", "--apply": "apply", "--yes": "yes", "--handoff": "handoff", "--core": "core",
  // `--renew-claim` no hace nada desde 8.0.0 (esperar al propietario ya no
  // retiene claims), pero el hook de contexto que instaló 7.x lo pasa en cada
  // turno hasta que `upgrade` lo resincroniza: rechazarlo dejaría al agente sin
  // reanclar justo entonces.
  "--renew-claim": "renewClaim",
  "--help": "help", "-h": "help",
  "--json-errors": "jsonErrors", "--compact": "compact", "--full": "full", "--json": "json", "--no-open": "noOpen", "--stop": "stop", "--foreground": "foreground",
  "--on": "on", "--off": "off", "--remove": "remove", "--write": "write", "--background": "background", "--wait": "wait", "--compact-memory": "compactMemory", "--pin": "pin", "--probe": "probe", "--clear": "clear", "--local": "local", "--decline": "decline", "--already": "already", "--later": "later", "--send": "send", "--authorize": "authorize",
  "--stdin": "stdin", "--change": "change", "--check": "check", "--checks": "checks", "--save": "save", "--resolved": "resolved", "--discarded": "discarded", "--all": "all", "--folder": "folder", "--allow": "allow", "--secrets": "secrets", "--no-secrets": "noSecrets", "--deny": "deny", "--brief": "brief", "--terminals": "terminals", "--retry": "retry", "--scheduled": "scheduled",
});

/**
 * Comandos que reciben un argumento sin flag: el tema de la guía. En el resto,
 * un argumento suelto sigue siendo un error.
 */
const POSITIONAL_COMMANDS = new Set(["help", "language", "guide", "work:interface", "memory:search", "memory:page", "note:search", "note:close", "note:reopen", "session:purpose", "account:connect", "account:offer", "account:use", "account:remove", "chat:connect", "chat:disconnect", "chat:open", "view:revoke", "completion"]);

/** Los argumentos antiguos se conservan para informar de su retirada. */
const MULTI_POSITIONAL_COMMANDS = new Set(["autonomy:on", "autonomy:setup", "memory:show", "note:show", "account:share"]);

/**
 * Lo que se retiró, por la versión que lo hizo, y su sustituto. Un script o un prompt viejo recibe la vía
 * nueva en el error, no un "desconocido" que obligue a adivinar.
 */
const UNIT_LANE = t("corren sin propuesta ni aprobación, por el carril de la unit: el host");

const HOST_DEFAULT = t("las pruebas corren en el host, sin firma ni aprobación");
const HOST_ONLY = t("las pruebas corren en el host: no hay runner Docker que configurar, aprovisionar ni diagnosticar");
const CATEGORY_GAP = t("una categoría sin validación no se exime: no detiene la unit, y la auditoría del bloque abre un seguimiento para que la sesión la registre con nilo quality:validation:add");
const PROJECT_VALIDATIONS = t("las validaciones que el proyecto registró (nilo quality:validation:add) las corre la auditoría del bloque, una vez y según el riesgo de sus units: nilo code:block:audit");
const NATIVE_SKILLS = t("las skills son del proveedor (las de Claude Code o Codex, en sus carpetas) y Nilo no las registra, aprueba ni instala");
const NATIVE_MEMORY = t("el catálogo de conocimiento era un registro paralelo a la memoria nativa del proveedor y ningún paso del flujo lo leía: ",
  "lo durable del proyecto va en su documentación (.Nilo/docs) y en la memoria del proveedor");
const WORK_UPDATE = t("una unit se cambia, campo a campo y con una sola constancia, con nilo work:update --id ID --from FILE --reason TEXT --session-id ID");

const RETIRED_USES = Object.freeze({
  // 8.0.0
  "await:owner": t("lo que sólo decide el propietario es una pregunta del Human-Gate de la initiative: nilo human-gate:add --initiative ID --from FILE"),
  "await:owner:resolve": t("la respuesta del propietario se registra con nilo human-gate:answer --initiative ID --answers FILE"),
  "--human-gate": t("las decisiones del propietario van al Human-Gate de la initiative: nilo human-gate:add --initiative ID --from FILE"),
  "quality:runner:repair": HOST_ONLY,
  "owner:key:init": t("Nilo ya no usa clave del propietario: ninguna decisión del flujo se firma"),
  "owner:sign": HOST_DEFAULT,
  "owner:revoke": t("no hay grants del propietario que revocar: las excepciones y atestaciones son registros del auditor"),
  "--without-runner": HOST_DEFAULT,
  "owner:waive": CATEGORY_GAP,
  "owner:attest-evidence": t("una pérdida ya no se atesta: restaura el fichero con el contenido que se fijó (nilo finding:verify la nombra)"),
  // 9.0.0
  "execution:plan": t`la aceptación (code:run:develop, code:block:audit) y las validaciones del proyecto (code:block:audit) ${UNIT_LANE}`,
  "execution:approve": t`no hay aprobaciones de ejecución: la aceptación y las validaciones ${UNIT_LANE}`,
  "execution:rebind": t`no hay aprobaciones de ejecución que reatar: la aceptación y las validaciones ${UNIT_LANE}`,
  "execution:run": t`la aceptación (code:run:develop, code:block:audit) y las validaciones del proyecto (code:block:audit) ${UNIT_LANE}`,
  "quality:approve": t`no hay aprobaciones: ${PROJECT_VALIDATIONS}`,
  "test:postgres:provision": t("el servicio de prueba lo levanta la prueba o el proyecto en su propio comando (p. ej. docker compose)"),
  "test:postgres:release": t("el servicio de prueba lo levanta y lo para la prueba o el proyecto en su propio comando"),
  "audit:create": t("no hay recibos: el PASS de code:block:audit lleva sus units a DONE; en una unit general, nilo history:record --role auditor --outcome PASS"),
  "audit:verify": t("no hay recibos que verificar: la trazabilidad es el commit de la unit y el registro de su auditoría (nilo code:run:show --id ID)"),
  "close:prepare": t("no hay cierre aparte: la unit llega a DONE con el PASS del auditor o con la entrega que no exige auditoría"),
  "close": t("no hay cierre aparte: la unit llega a DONE con el PASS del auditor o con la entrega que no exige auditoría"),
  "candidate:isolate": t("sin certificación no hay candidato que aislar para firmarlo: el auditor juzga la entrega en el árbol del proyecto"),
  "candidate:list": t("sin certificación no hay árboles aislados de candidatos"),
  "candidate:release": t("sin certificación no hay árboles aislados de candidatos que liberar"),
  "quality:waive": CATEGORY_GAP,
  heartbeat: t("un claim no se renueva: vive mientras su titular siga vivo en el registro o en un run con latido, incluso pasado el TTL de 4 h; el fin del titular lo suelta, y next avisa del vencido sin titular vivo antes de recuperarlo"),
  "code:run:audit": t("una unit de código se audita con su bloque: nilo code:block:audit --block INITIATIVE/B-000 --agent-id ID --claim-id UUID --delegation-id UUID --check-results PATH"),
  "--block-audit": t("cada entrega se juzga al llegar y el bloque junto con la última: no hay nada que declarar al crearlo"),
  "code:run:reopen": t("no hay rondas que devolver: lo que entrega una unit es lo que cubre su reserva, así que ninguna reprueba por lo que escribe otra"),
  // 10.0.0
  "work:amend": t`${WORK_UPDATE}; FILE trae el contrato nuevo ({"code_unit": ...} o, en kind=general, goal, read_set, write_set, acceptance o tests)`,
  "work:risk": t`${WORK_UPDATE}; FILE trae {"risk": "LEVEL"} y la constancia queda en changes[]`,
  "work:profile": t`${WORK_UPDATE}; FILE trae {"execution_profile": {"deterministic", "ambiguity", "architecture_dependency", "justification"}}`,
  "work:place": t`${WORK_UPDATE}; FILE trae {"placement": {"initiative": "SLUG", "phase": "P-000", "block": "B-000"}}, con la forma de work:add --from`,
  "work:plan:status": t("el estado de una unit no lo escribe la planificación: lo mueven su run (nilo code:run:*), sus claims (nilo claim, nilo release) ",
    "y su historia (nilo history:record), y el de una fase, un bloque o una initiative se deriva del de sus units"),
  // 11.0.0
  "--diff-project": t("la auditoría juzga el diff de la instalación, con los repos que hay bajo ella"),
  // 12.0.0
  "relay:watch": t("no queda presencia que vigilar: no hay relevo, y la sesión sigue con la compactación del proveedor"),
  // 13.0.0
  "quality:plan": t`no hay plan de calidad aparte: ${PROJECT_VALIDATIONS}`,
  "quality:run": t`no hay ejecución de calidad aparte: ${PROJECT_VALIDATIONS}`,
  ...Object.fromEntries(["connectors:register", "connectors:approve", "connectors:revoke", "connectors:list", "connectors:doctor"]
    .map((command) => [command, t("ningún paso del flujo leía el catálogo de conectores: un servicio externo lo usa la prueba o el proyecto con sus propias credenciales")])),
  ...Object.fromEntries(["skills:request", "skills:register", "skills:approve", "skills:install", "skills:list", "skills:doctor"]
    .map((command) => [command, NATIVE_SKILLS])),
  ...Object.fromEntries(["storage:init", "storage:upgrade", "storage:submit", "storage:run", "storage:watch", "storage:list", "storage:inspect",
    "storage:review", "storage:update", "storage:doctor"].map((command) => [command, t("la cola de señales no la leía ningún paso del flujo: ",
      "un fallo o un hallazgo de una unit es un finding (nilo finding:add)")])),
  ...Object.fromEntries(["knowledge:import", "knowledge:share", "knowledge:propose", "knowledge:approve", "knowledge:search", "knowledge:survey",
    "knowledge:reconcile", "knowledge:doctor", "knowledge:fact:publish", "knowledge:fact:list", "knowledge:fact:reconcile", "context:build",
    "memory:audit", "memory:purge"].map((command) => [command, NATIVE_MEMORY])),
  isolation: HOST_ONLY, "tools:ensure": HOST_ONLY, "tools:status": HOST_ONLY, "quality:runner:configure": HOST_ONLY,
  "execution:doctor": HOST_ONLY, "--image": HOST_ONLY, "--extra-mount": HOST_ONLY, "--scratch": HOST_ONLY,
  "legacy:migrate": t("Nilo sólo gestiona .Nilo/ y nunca tocó un estado anterior: lo de una versión previa de Nilo lo sube nilo upgrade --apply"),
  "legacy:migrate:rollback": t("Nilo sólo gestiona .Nilo/ y nunca tocó un estado anterior: un upgrade se deshace con nilo upgrade:rollback --backup ABSOLUTE --apply"),
  "agents:sync": t("CLAUDE.md y AGENTS.md los escribe init y los repone nilo upgrade --apply; el adaptador que escribía agents:sync nombraba roles y comandos retirados"),
  "finding:attest-evidence": t("una pérdida ya no se atesta: restaura el fichero con el contenido que se fijó; las atestaciones registradas antes se siguen leyendo (nilo finding:verify)"),
  "work:migrate": t("el almacén de trabajo lo sube nilo upgrade --apply, con su copia y su rollback"),
  "history:migrate": t("la historia la sube nilo upgrade --apply, con su copia y su rollback"),
  "work:placement": t("la ubicación de cada unit la dicen nilo work:review y nilo work:show --id ID; una unit sin ubicar se ubica con nilo work:update"),
  ...Object.fromEntries(["setup:plan", "setup:apply"].map((command) => [command,
    t("nilo init instala el proyecto y dice lo que falta del entorno (Node, git, GitHub CLI) con cómo tenerlo; Nilo no instala herramientas")])),
  dashboard: t("el estado del proyecto se ve en vivo con nilo view"),
  "status:consumer": t("el estado del proyecto lo dan nilo next y la statusline de Claude Code"),
  "usage:import": t("lo que gasta cada agente lo mide el registro de consumo (.Nilo/runtime/metrics/usage.jsonl) con lo que informa su proveedor; nilo metrics y metrics:subagents lo leen"),
  "usage:report": t("lo que gasta cada agente lo mide el registro de consumo (.Nilo/runtime/metrics/usage.jsonl) con lo que informa su proveedor; nilo metrics y metrics:subagents lo leen"),
  "logs:discover": t("Nilo no adquiere logs: los lee el agente con las herramientas del proyecto, y lo que encuentre de una unit es un finding (nilo finding:add)"),
  "logs:request": t("Nilo no adquiere logs: los lee el agente con las herramientas del proyecto, y lo que encuentre de una unit es un finding (nilo finding:add)"),
  "--skill-decision": t`${NATIVE_SKILLS}; nilo delegation:add ya no la pide`,
  "--skill-reason": t`${NATIVE_SKILLS}; nilo delegation:add ya no la pide`,
  "--skill-id": t`${NATIVE_SKILLS}; nilo delegation:add ya no la pide`,
  // 14.0.0
  ...Object.fromEntries(["session:start", "--supports-subagents", "--without-subagents", "--work-item-id"].map((name) => [name,
    t("la sesión del orchestrator la abre el hook de SessionStart con su session_id y su proveedor, sin preflight ni HARNESS-READY; nilo session:list las muestra")])),
  "agents:profiles:sync": t("los perfiles nativos .claude/agents/nilo-<rol>.md los instalan init y nilo upgrade --apply, y los repone nilo agents:integration --apply"),
  ...Object.fromEntries(["security:authorize", "security:verify", "--security-authorization", "--authorized-by", "--environment", "--expires-at", "--target"].map((name) => [name,
    t("la prueba activa del agente hack la autoriza el propietario en el Human-Gate de la initiative, sin recibo: su claim (nilo claim --role hack) la exige y, si falta, Nilo añade la pregunta y la unit espera")])),
  // 15.0.0
  ...Object.fromEntries(["flash:start", "flash:brief", "flash:deliver", "flash:deploy", "flash:verify", "flash:audit", "flash:commit", "flash:show",
    "flash:list"].map((command) => [command, t("hay un solo flujo: un pedido de una unit lo escribe el orchestrator (nilo work:add --from PATH) y va ",
      "al developer y al auditor sin planner, y lo aprobado se despliega después del juez (nilo deploy:config, nilo deploy); los flashes ",
      "que había los archivó nilo upgrade --apply en .Nilo/runtime/legacy-15")])),
  ...Object.fromEntries(["relay:status", "relay:stop", "agents:sessions"].map((command) => [command, t("no hay relevo: sin límite de contexto la sesión sigue ",
    "con la compactación del proveedor y next se reinyecta al compactar")])),
  "relay:report": t("el parte de ausencia es nilo report"),
  "relay:hook": t("el hook de autonomía es nilo autonomy:hook; nilo agents:integration --apply reescribe los hooks"),
  // 16.0.0
  ...Object.fromEntries(["request:send", "request:show", "request:list", "request:accept", "request:reject", "request:complete", "request:cancel",
    "request:wait", "request:verify", "request:hook"].map((command) => [command, t("hay una instalación por raíz de trabajo y una unit escribe en ",
      "cualquier repo bajo ella, así que no hay otro servicio al que pedir: lo que se construye en otro repo es una unit de la misma instalación ",
      "(nilo work:add --from PATH); las peticiones que había las listó nilo upgrade --apply para el planner")])),
  ...Object.fromEntries(["knowledge:init", "ecosystem:services", "--ecosystem-id", "--governance-root"].map((name) => [name,
    t("hay un solo modo: una instalación por raíz de trabajo (nilo init en esa raíz) cubre los repos que hay bajo ella, y no hay ",
      "localizador de ecosistema ni servicios que listar; un ecosistema de antes lo convierte nilo upgrade --apply en su raíz")])),
  // 17.0.0
  ...Object.fromEntries(["index", "find", "outline", "related", "where", "mcp", "--rebuild", "--max-files", "--max-file-bytes", "--limit"].map((name) => [name,
    t("el índice del proyecto sólo respondía si el modelo lo llamaba: lo que toda sesión debe saber va en la memoria del proyecto ",
      "(.Nilo/memory, que Nilo entrega al iniciar agentes; nilo memory:add y nilo memory:list), y el código se busca con las ",
      "herramientas del proveedor")])),
  // 18.0.0
  ...Object.fromEntries(["project:explore", "docs:ensure", "--docs-profile", "--record"].map((name) => [name,
    t("leer manifiestos y sembrar plantillas de documentos afirmaba lo que dicen los ficheros: la exploración prueba lo que corre ",
      "(nilo explore, con sondas de sólo lectura y hallazgos con evidencia) y deja EXPLORACION.md generado de lo probado")])),
  // 20.0.0
  ...Object.fromEntries(["claim:planning", "--planning-context"].map((name) => [name,
    t("el planner se retiró: planifica la sesión del orchestrator con su --session-id (work:add, work:update, work:remove, ",
      "work:plan:write, human-gate:add), sin claim de contexto ni delegación")])),
});

const RETIRED = new Map(Object.entries(RETIRED_USES));

export const isRetired = (name) => RETIRED.has(name);

export function retired(name) {
  return new Error(t`${name} ya no existe: ${RETIRED.get(name)}`);
}

export function parseArgs(args) {
  const command = args[0] && !args[0].startsWith("--") ? args[0] : "help";
  if (RETIRED.has(command)) throw retired(command);
  const options = { readSet: [], writeSet: [], acceptance: [], tests: [], evidence: [], paths: [], securitySurfaces: [], dependsOn: [], params: [] };
  for (let index = args[0] === command ? 1 : 0; index < args.length; index += 1) {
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
    else if (arg === "--initiative-signals") options.initiativeSignals = String(args[++index] ?? "").split(",").map((signal) => signal.trim()).filter(Boolean);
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
    else if (arg === "--cleanup") options.cleanup = args[++index];
    else if (arg === "--label") options.label = args[++index];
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
    else if (arg === "--package") options.package = args[++index];
    else if (arg === "--key") options.key = args[++index];
    else if (arg === "--leave") options.leave = [...(options.leave ?? []), args[++index]];
    else if (arg === "--context") options.context = args[++index];
    else if (arg === "--env-file") options.envFile = args[++index];
    else if (arg === "--build-only") options.buildOnly = true;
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
    else if (arg === "--on-exhausted") options.onExhausted = args[++index];
    else if (arg === "--save-at") options.saveAt = args[++index];
    else if (arg === "--launch-memory") options.launchMemory = args[++index];
    else if (arg === "--executor") options.executor = args[++index];
    else if (arg === "--show") options.show = args[++index];
    else if (arg === "--hide") options.hide = args[++index];
    else if (arg === "--only") options.only = args[++index];
    else if (arg === "--conversation") options.conversation = args[++index];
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
    else if (arg === "--cpus") options.cpus = args[++index];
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
    else if (arg === "--pid") options.pid = args[++index];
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
    else if (arg === "--applies-to") options.appliesTo = [...(options.appliesTo ?? []), args[++index]];
    else if (arg === "--card") options.card = args[++index];
    else if (arg === "--signal") options.signals = [...(options.signals ?? []), args[++index]];
    else if (arg === "--class") options.class = args[++index];
    else if (arg === "--work") options.work = args[++index];
    else if (arg === "--target-id") options.targetId = args[++index];
    else if (arg === "--security-mode") options.securityMode = args[++index];
    else if (arg === "--security-phase") options.securityPhase = args[++index];
    else if (arg === "--surface") options.securitySurfaces.push(args[++index]);
    else if (arg === "--verify") options.verify = args[++index];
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
    // `nilo COMANDO help` pregunta lo mismo que `--help` (TR2, 1.7.3).
    else if (arg === "help") options.help = true;
    else throw unknownArgument(command, arg);
  }
  return { command, options };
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
  if (nilo !== "nilo") errors.push(t`no empieza por nilo: ${command}`);
  const contracts = usageContracts().get(args[0]);
  if (!contracts) errors.push(unknownCommand(args[0]).message);
  try { parseArgs(args); } catch (error) { errors.push(error.message); }
  for (let index = 1; index < args.length; index += 1) {
    if (!args[index].startsWith("--") || Object.hasOwn(BOOLEAN_FLAGS, args[index])) continue;
    if (args[index + 1] === undefined || args[index + 1].startsWith("--")) errors.push(t`${args[index]} sin valor`);
    else index += 1;
  }
  if (contracts) {
    const present = new Set(args.filter((arg) => arg.startsWith("--")).map((arg) => arg.slice(2)));
    for (const gap of contractGaps(contracts, present)) {
      errors.push(gap.includes("|") ? t`falta una de ${gap.split("|").join(" | ")}` : t`falta ${gap}`);
    }
  }
  return { ok: errors.length === 0, errors };
}

/** ¿Es la salida para un agente (X3, 5.13.0)? `--full` lo anula. */
export function agentMode(options = {}, env = process.env) {
  if (options.full) return false;
  return Boolean(options.compact) || env.NILO_AGENT === "1";
}
