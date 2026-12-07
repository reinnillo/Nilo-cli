import { harnessPaths, resolveProject } from "#core/paths";
import { readJson } from "#core/json";
import { readStructureSettings } from "#quality/structure";
import { addQualityValidation } from "#quality/quality-validations";
import { UNATTENDED_ENV } from "#autonomy/machine";
import { PROJECT_GATE, addQuestions, readHumanGate } from "#work/human-gate";
import { ORCHESTRATOR_ACTOR, creatorOf, planningActor, requirePlanningAuthority } from "#work/planning-authority";
import { createComposedUnit, listWorkItems } from "#work/work-items";
import { isClosed } from "#work/unit-states";
import { architectureAlternatives, baselineSummary, declaredBy, detectAppArchitecture, ecosystemCrossings } from "#quality/architecture-detection";
import { ARCHITECTURES, ECOSYSTEM_CONTRACT, appKey, architectureOfChoice, architectureQuestionKey, composeContract, resolveContractTool, composeEcosystemContract, contractHistory, contractProblems, ecosystemApps, recordAdoptionUnit, revertArchitectureContract,
  listArchitectureContracts, readArchitectureContract, writeArchitectureContract } from "#quality/architecture";

/**
 * Del Human-Gate al contrato de arquitectura (A1, 22.8.0). La pregunta la
 * compone `architecture:propose` (A2); la respuesta es del propietario; el
 * contrato lo escribe `architecture:apply`, que corre la sesión con esa
 * respuesta. No hay otra vía: ningún comando deja escribir el contrato a un
 * agente, `decision:record` y `work:update` no lo tocan, y el write gate deniega
 * `.Nilo/architecture/`.
 */

export { architectureQuestionKey };

/** El límite de tamaño con trinquete como validación del proyecto (E1, 22.8.0): su pregunta, su respuesta y la validación. */
export const STRUCTURE_QUESTION_KEY = "structure:check";
export const STRUCTURE_YES = "Que no crezcan";
export const STRUCTURE_VALIDATION = Object.freeze({ id: "structure", category: "lint", scope: ".", command: "nilo structure:check" });

/** La validación de tamaño, si el proyecto ya la tiene (por su comando: el id lo pudo elegir otro). */
async function structureValidation(root) {
  const config = await readJson(harnessPaths(root).config).catch(() => null);
  return (config?.quality?.validations ?? []).find((entry) => entry.command === STRUCTURE_VALIDATION.command) ?? null;
}

/** La pregunta del límite de tamaño, en palabras del propietario. */
export function structureQuestion(maxLines) {
  return { key: STRUCTURE_QUESTION_KEY, kind: "decision", header: "Tamaño", retains: false, needed_before: "work",
    question: `¿Quieres que Nilo impida que los archivos de más de ${maxLines} líneas sigan creciendo, en todas las apps?`,
    options: [
      { label: STRUCTURE_YES, description: `Una tarea que hace crecer un archivo de más de ${maxLines} líneas, o crea uno así, no se acepta. Lo que ya es grande queda como está y sólo puede bajar.` },
      { label: "No por ahora", description: "Nilo sigue midiendo el tamaño y avisando de lo que crece, sin rechazar ninguna tarea por eso." },
    ], recommended: STRUCTURE_YES };
}

/** La opción de una pregunta de cambio (A6) que conserva la arquitectura elegida. */
export const KEEP_CURRENT = "Mantener la elegida";

/** Las etiquetas de la pregunta del ecosistema: lo que el propietario elige entre apps. */
export const ECOSYSTEM_CHOICES = Object.freeze({ "Apps independientes": "independent-apps", "Fijar la actual": "current" });

/** El objetivo de una clave de pregunta: la app (su directorio) o el ecosistema, y si es un cambio. */
function targetOf(root, key) {
  const match = /^(architecture|architecture-change):(.+)$/.exec(key ?? "");
  if (!match) return null;
  const change = match[1] === "architecture-change";
  if (match[2] === ECOSYSTEM_CONTRACT) return { scope: "ecosystem", change };
  const app = ecosystemApps(root).find((entry) => appKey(entry.directory) === match[2]);
  return app ? { scope: "app", app, change } : { scope: "app", app: null, key: match[2], change };
}


/**
 * ¿Respondió el propietario con texto propio, sin elegir una opción? `apply` no
 * puede convertirlo en contrato, así que esa pregunta no cuenta como hecha y la
 * app vuelve a necesitar la suya (AQ1, 1.4.1): antes, su clave bastaba para que
 * `next` no la pidiera nunca más.
 */
const answeredInOwnWords = (question) => Boolean(question.answer) && typeof question.answer.choice !== "string";

/**
 * Lo planificado de cada app (AQ1, 1.4.1): las rutas que escriben las units sin
 * cerrar, en la app más honda que las contiene. Lo que no cae en ninguna app no
 * dice dónde estará su raíz: va aparte, sin inventar una app.
 */
async function plannedByApp(root, apps) {
  const paths = [...new Set((await listWorkItems(root)).filter((item) => !isClosed(item.status))
    .flatMap((item) => [...(item.write_set ?? []), ...(item.code_unit?.scope?.write_paths ?? [])])
    .filter((path) => !path.startsWith(".Nilo/")))].sort();
  const byApp = new Map();
  const without = [];
  for (const path of paths) {
    const app = apps.filter((entry) => entry.directory === "." || path === entry.directory || path.startsWith(`${entry.directory}/`))
      .sort((left, right) => right.directory.length - left.directory.length)[0];
    if (app) byApp.set(app.directory, [...(byApp.get(app.directory) ?? []), path]);
    else without.push(path);
  }
  return { byApp, without };
}

function ownerRequired(detail) {
  return new Error(`ARCHITECTURE-OWNER-REQUIRED: ${detail}. Sólo el propietario elige o cambia la arquitectura: nilo architecture:propose `
    + "compone su pregunta en el Human-Gate, él la responde y la sesión aplica su respuesta con nilo architecture:apply");
}

/**
 * `nilo architecture:apply --session-id ID`: cada respuesta del propietario a una
 * pregunta de arquitectura que aún no es contrato pasa a serlo. Sin ninguna, se
 * niega (`ARCHITECTURE-OWNER-REQUIRED`); en una sesión desatendida, también: el
 * propietario no está para responder. El contrato de una app con herramienta
 * abre su unit de adopción (A3) y queda ligado a ella: su comprobación rige
 * desde que esa unit llega a DONE.
 */
export async function applyArchitecture({ project = ".", sessionId, env = process.env, crossings = async (root) => ecosystemCrossings(root) } = {}) {
  const root = await resolveProject(project);
  if (env?.[UNATTENDED_ENV]) throw ownerRequired("una sesión desatendida no cambia la arquitectura");
  await requirePlanningAuthority(root, { sessionId });
  const gate = await readHumanGate(root, PROJECT_GATE);
  const answered = gate.questions.filter((question) => /^architecture(?:-change)?:/.test(question.key ?? "") && question.answer);
  const applied = [];
  const skipped = [];
  // El límite de tamaño que aceptó el propietario (E1): una validación lint del proyecto, una vez.
  const structure = gate.questions.find((question) => question.key === STRUCTURE_QUESTION_KEY && question.answer?.choice === STRUCTURE_YES);
  if (structure && !(await structureValidation(root))) {
    await addQualityValidation({ project: root, ...STRUCTURE_VALIDATION, apply: true });
    applied.push({ question: structure.id, scope: "structure", validation: STRUCTURE_VALIDATION.id });
  }
  for (const question of answered) {
    const target = targetOf(root, question.key);
    const current = target?.scope === "ecosystem" ? await readArchitectureContract(root, ECOSYSTEM_CONTRACT)
      : target?.app ? await readArchitectureContract(root, target.app.directory) : null;
    if (current?.decided_by?.question_id === question.id) continue;
    // Una respuesta anterior a la vigente ya no manda: la aplicada después la sustituyó.
    if (current && Date.parse(current.decided_by.answered_at) >= Date.parse(question.answer.answered_at)) continue;
    const choice = question.answer.choice;
    if (answeredInOwnWords(question)) {
      skipped.push({ question: question.id, why: "el propietario respondió con texto propio: conviértelo en una pregunta nueva con sus opciones" });
      continue;
    }
    if (!target || (target.scope === "app" && !target.app)) {
      skipped.push({ question: question.id, why: `la app de la pregunta (${target?.key ?? question.key}) ya no está en el proyecto` });
      continue;
    }
    const decided = { gate: PROJECT_GATE, question_id: question.id, choice, answered_at: question.answer.answered_at };
    let contract;
    if (target.scope === "ecosystem") {
      if (!ECOSYSTEM_CHOICES[choice]) { skipped.push({ question: question.id, why: `${choice} no es una opción del ecosistema` }); continue; }
      contract = { ...composeEcosystemContract(root, { choice: ECOSYSTEM_CHOICES[choice], crossings: await crossings(root) }), decided_by: decided };
    } else {
      // Cambiar la arquitectura (A6) es otra respuesta suya sobre una que ya eligió; conservarla no cambia nada.
      if (target.change && !current) { skipped.push({ question: question.id, why: `${target.app.directory} no tiene contrato que cambiar: su pregunta es la de elegir` }); continue; }
      if (target.change && choice === KEEP_CURRENT) { skipped.push({ question: question.id, why: `el propietario conserva ${current.architecture} en ${target.app.directory}` }); continue; }
      const architecture = architectureOfChoice(choice);
      if (!architecture) { skipped.push({ question: question.id, why: `${choice} no es una arquitectura del catálogo` }); continue; }
      contract = { ...composeContract(root, { directory: target.app.directory, ecosystem: target.app.ecosystem, architecture }), adoption: null, decided_by: decided };
    }
    const problems = contractProblems(root, contract);
    if (problems.length) throw new Error(`ARCHITECTURE-CONTRACT-INVALID: el contrato de ${contract.app ?? "el ecosistema"} no se sostiene contra el árbol: ${problems.join("; ")}`);
    // Con herramienta, su unit de adopción; un cambio abre una initiative de migración propia, separada de las
    // funcionalidades y de la adopción anterior. El contrato se escribe antes que la unit: la rige desde que nace.
    if (contract.scope === "app" && contract.check) {
      const version = (current?.version ?? 0) + 1;
      contract.adoption = { initiative: target.change ? `${adoptionInitiative(contract.app)}-v${version}` : adoptionInitiative(contract.app),
        unit: null, kind: target.change ? "migracion" : "adopcion" };
    }
    let { contract: written, previous } = await writeArchitectureContract(root, contract);
    if (written.adoption) {
      try {
        written = await recordAdoptionUnit(root, written, (await openAdoption(root, written, { sessionId })).unit);
      } catch (error) {
        // Sin su unit, el contrato instalaría una comprobación que nadie instala: vuelve el anterior.
        await revertArchitectureContract(root, { contract: written, previous });
        throw error;
      }
    }
    applied.push({ question: question.id, scope: written.scope, app: written.app, architecture: written.architecture, version: written.version,
      ...(previous ? { replaced: { architecture: previous.architecture, version: previous.version } } : {}),
      ...(written.adoption ? { adoption: written.adoption } : {}) });
  }
  if (!applied.length && !skipped.length) throw ownerRequired("no hay ninguna respuesta del propietario a una pregunta de arquitectura sin aplicar");
  return { applied, skipped };
}

/** La initiative de adopción o de migración de una app: un slug por app. */
export const adoptionInitiative = (directory) => `arquitectura-${directory === "." ? "raiz" : directory.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")}`;

/** La comprobación de que la herramienta quedó instalada en la app: corre desde la raíz, sin shell, en el árbol del bloque. */
const installedCommand = (directory, packages) => `npm ${directory === "." ? "" : `--prefix ${directory} `}ls ${packages.join(" ")}`;

/**
 * La unit de adopción (A3) o de migración (A6) de un contrato: una reorganización
 * (`intent: refactor`, F1) que instala la herramienta de la arquitectura elegida,
 * escribe su configuración con las reglas del contrato y registra lo existente con
 * el mecanismo de la propia herramienta, en modo que sólo encoge. La dependencia
 * ya la autorizó la respuesta del propietario: elegir la arquitectura es elegir
 * su herramienta. Su aceptación prueba que la herramienta está; la comprobación
 * del contrato la corre Nilo en su bloque (A4). Sin herramienta (fijar la actual,
 * o un ecosistema sin ella) no hay nada que adoptar: rige sólo la colocación.
 */
export async function openAdoption(root, contract, { sessionId } = {}) {
  const { app, check, adoption: { initiative, kind } } = contract;
  const title = ARCHITECTURES[contract.architecture].title;
  const createdBy = creatorOf(planningActor(await requirePlanningAuthority(root, { sessionId, adds: initiative })));
  // Con la configuración que el proyecto ya tenía (P2, 1.0.23), la unit escribe ésa y su registro, no otra al lado.
  const config = check.config ? [check.config, ...(contract.baseline ? [contract.baseline] : [])] : contract.protected_paths.filter((path) => !path.startsWith(".Nilo/"));
  const writes = [...new Set([...config, ...(app === "." ? ["package.json", "package-lock.json"] : [`${app}/package.json`, `${app}/package-lock.json`])])].sort();
  const reads = [...new Set([app === "." ? "**" : `${app}/**`, ...(check.config && app !== "." && !check.config.startsWith(`${app}/`) ? [check.config] : [])])];
  const configure = check.config
    ? `La configuración de ${check.tool} ya existe en ${check.config}: extiéndela en su sitio con las reglas del contrato (${contract.rules.join("; ")}); no escribas otra configuración ni instales otra herramienta`
    : `Configúrala con las reglas del contrato: ${contract.rules.join("; ")}`;
  const change = kind === "migracion";
  const verb = change ? "Migrar" : "Adoptar";
  const unit = await createComposedUnit(root, {
    initiativeId: initiative,
    initiativePurpose: `${verb} en la app ${app} la arquitectura que eligió el propietario (${title}) sin cambiar lo que hace`,
    initiativeRelease: `La app ${app} con su comprobación de ${title} en verde y lo existente registrado como deuda que sólo baja`,
    phaseTitle: change ? "Migración de la arquitectura" : "Adopción de la arquitectura", phaseKind: "desarrollo",
    phaseDeliverable: `La comprobación de ${title} instalada y en verde`, phaseExitCriteria: "La unit de la herramienta termina en DONE",
    blockTitle: `Herramienta de ${title}`, blockScope: writes,
    goal: `${verb} ${title} en la app ${app}: instalar su comprobación y registrar lo existente`,
    // Sin riesgo declarado: el que exige su alcance (una configuración o un registro de la herramienta puede ser contrato).
    kind: "code", assignedRole: "developer",
    readSet: reads, writeSet: writes,
    acceptance: [`${check.tool} está instalado en la app ${app}`],
    tests: [installedCommand(app, check.packages)],
    codeUnit: {
      title: `${verb} ${title} en ${app}`,
      intent: "refactor",
      objective: { outcome: `La comprobación de ${title} corre en verde sobre la app ${app}, con lo existente registrado en su herramienta`,
        non_goals: ["Cambiar el comportamiento de la app", "Limpiar lo existente de golpe: queda registrado y se reduce en otras units de refactor"] },
      scope: { read_paths: reads, write_paths: writes, forbidden_paths: [], max_files_changed: Math.min(writes.length, 6) },
      contract: { inputs: [`El contrato de arquitectura de ${app} en .Nilo/architecture (reglas, partes y colocación)`],
        outputs: [`La configuración de ${check.tool} con las reglas del contrato`, ...(contract.baseline ? [`El registro de lo existente en ${contract.baseline}`] : [])],
        invariants: ["Lo que la app hace no cambia", `${check.command} termina en verde en ${app}`], edge_cases: ["Lo existente que ya rompe las reglas"] },
      implementation_guidance: {
        required: [`Instala la herramienta en ${app}: ${check.install}`, configure,
          check.adopt ? `Registra lo existente con ${check.adopt} (en ${app}); el registro sólo puede encoger` : `Lo existente: ${check.note}`],
        forbidden: ["Mover o reescribir código de la app para que pase: lo existente se registra, no se limpia aquí"],
        references: [`.Nilo/architecture/app-${appKey(app)}.json`],
      },
      acceptance: { checks: [`${check.tool} está instalado en la app ${app}`], test_command: installedCommand(app, check.packages) },
    },
    executionProfile: { deterministic: true, ambiguity: "low", architecture_dependency: true,
      justification: `${verb} la arquitectura que eligió el propietario: la herramienta se instala y su comprobación la corre Nilo en el bloque` },
  }, { createdBy });
  return { initiative, unit: unit.id, kind };
}

/** Cómo se nombra una app al propietario: su directorio, o sus dos últimos tramos si es más hondo (una ruta larga es jerga). */
const appName = (directory) => (directory === "." ? "principal" : directory.split("/").slice(-2).join("/"));

const SHAPES = Object.freeze({
  fsd: (detection) => `ya sigue ${detection.partial ? "en parte " : ""}las capas de Feature-Sliced Design`,
  hexagonal: () => "ya separa las reglas del negocio de lo de fuera",
  capas: () => "ya está ordenada en capas alrededor del negocio",
  "por-funcionalidad": () => "ya tiene una carpeta por funcionalidad",
  "por-tipo": () => "hoy está ordenada por tipo de archivo (componentes, utilidades, servicios), no por funcionalidad",
  ninguna: () => "no sigue una organización reconocible",
});

/** Lo que tiene hoy la app, en una frase del propietario: su forma y lo que ya la rompe. */
function describeDetection(detection) {
  const issues = [];
  if (detection.catch_all.length) issues.push(`${detection.catch_all.length} carpeta${detection.catch_all.length === 1 ? "" : "s"} que mezcla${detection.catch_all.length === 1 ? "" : "n"} de todo`);
  if (detection.cross_feature.length) issues.push(`${detection.cross_feature.length} sitio${detection.cross_feature.length === 1 ? "" : "s"} donde una funcionalidad usa el código de otra`);
  // Lo planificado y aún sin escribir (AQ1, 1.4.1): una app sin código se describe por lo que va a tener.
  const planned = detection.folders.filter((folder) => folder.planned && !folder.files).map((folder) => folder.name);
  if (planned.length && !detection.folders.some((folder) => folder.files)) {
    return `La app «${appName(detection.app)}» aún no tiene código; lo planificado crea ${planned.join(", ")}`;
  }
  return `La app «${appName(detection.app)}» ${SHAPES[detection.shape](detection)}${issues.length ? `, y tiene ${issues.join(" y ")}` : ""}`
    + (planned.length ? `; lo planificado le añade ${planned.join(", ")}` : "");
}

/** Cada clase de documento declarado, en palabras del propietario. */
const DOCUMENT_NAMES = Object.freeze({ arquitectura: "el documento de arquitectura del proyecto", adr: "una decisión que el equipo dejó escrita",
  readme: "la presentación del proyecto", contribucion: "la guía para colaborar en el proyecto" });

/** Lo que dice de una alternativa la documentación del proyecto (P2, 1.0.23): qué documento la describe y en qué línea. */
function declaredSentence(detection, architecture) {
  const source = declaredBy(detection, architecture);
  if (!source) return "";
  const line = source.evidence.slice(source.evidence.lastIndexOf(":") + 1);
  return ` Es ${architecture === "current" ? "la organización" : "la"} que describe ${DOCUMENT_NAMES[source.kind]}, en su línea ${line}.`;
}

/** Cada alternativa en palabras del propietario: qué cambia, qué la exigirá y qué entra al registro de lo existente. */
function alternativeOption(detection, architecture) {
  const entry = ARCHITECTURES[architecture];
  const resolved = resolveContractTool(architecture, detection.ecosystem, detection.configs);
  const enforced = architecture === "current" ? "Nilo comprueba dónde va cada archivo nuevo."
    : !resolved ? "Su lenguaje no tiene herramienta para esto: sólo se comprueba dónde va cada archivo nuevo."
      : resolved.config ? `Lo comprobará ${resolved.tool.name.split(" (")[0]}, que el proyecto ya tiene configurado.`
        : `Lo comprobará ${resolved.tool.name.split(" (")[0]}${resolved.id === "steiger" ? " (en beta)" : ""}, que hay que instalar.`;
  return { label: entry.title, description: `${entry.change}${declaredSentence(detection, architecture)} ${enforced} Lo existente: ${baselineSummary(detection, architecture)}.` };
}

/** La pregunta de arquitectura de una app (A2): la recomendada primero y «fijar la actual» siempre. */
export function appArchitectureQuestion(detection) {
  const options = architectureAlternatives(detection).slice(0, 4).map((architecture) => alternativeOption(detection, architecture));
  return { key: architectureQuestionKey(detection.app), kind: "decision", header: "Arquitectura", retains: false, needed_before: "work",
    question: `${describeDetection(detection)}. ¿Qué organización quieres que Nilo haga cumplir desde ahora?`, options, recommended: options[0].label };
}

/**
 * La pregunta de cambiar la arquitectura de una app (A6): las alternativas del
 * catálogo sin la vigente, y conservarla. Elegir otra abre una initiative de
 * migración propia; mientras dura, lo nuevo ya sigue el contrato nuevo.
 */
export function changeArchitectureQuestion(detection, current) {
  const alternatives = architectureAlternatives(detection).filter((architecture) => architecture !== current.architecture).slice(0, 3);
  const options = [...alternatives.map((architecture) => alternativeOption(detection, architecture)),
    { label: KEEP_CURRENT, description: `Se conserva ${ARCHITECTURES[current.architecture].title}; no cambia nada.` }];
  return { key: architectureQuestionKey(detection.app, { change: true }), kind: "decision", header: "Cambiar arq.", retains: false, needed_before: "work",
    question: `La app «${appName(detection.app)}» sigue hoy ${ARCHITECTURES[current.architecture].title}. Si la cambias, Nilo la migra aparte de las funcionalidades y lo nuevo sigue la nueva desde el primer día. ¿La cambias por otra organización?`,
    options, recommended: KEEP_CURRENT };
}

/** La pregunta del ecosistema: cómo se relacionan sus apps. */
export function ecosystemQuestion(apps, crossings) {
  const using = new Set(crossings.map((entry) => entry.from)).size;
  return { key: architectureQuestionKey(ECOSYSTEM_CONTRACT), kind: "decision", header: "Ecosistema", retains: false, needed_before: "work",
    question: `El proyecto tiene ${apps.length} apps (${apps.map((app) => appName(app.directory)).join(", ")}) y ${using} de ellas usa${using === 1 ? "" : "n"} el código de otra directamente. ¿Cómo quieres que se relacionen?`,
    options: [
      { label: "Apps independientes", description: "Ninguna app usa el código de otra directamente; lo que comparten va en un paquete común. Lo que hoy lo incumple queda como deuda que sólo baja." },
      { label: "Fijar la actual", description: "Se registra cómo se relacionan hoy y no se permite ninguna relación nueva entre apps." },
    ], recommended: "Apps independientes" };
}

/**
 * `nilo architecture:propose --session-id ID [--app DIR]` (A2): la pregunta de
 * arquitectura de cada app sin contrato (o la de `--app`), y la del ecosistema si
 * tiene varias apps y no lo tiene, al Human-Gate del proyecto. Lo que ya está
 * preguntado y sin responder no se repite. La pregunta no retiene nada: sin
 * contrato la app trabaja como hoy. Con `change` (A6), la de cambiar la de una
 * app que ya tiene contrato: la pide el propietario, o la propone la sesión
 * cuando las colocaciones rechazadas (A5) muestran que el contrato no le sirve.
 */
export async function proposeArchitecture({ project = ".", sessionId, app = null, change = false } = {}) {
  const root = await resolveProject(project);
  const { session } = await requirePlanningAuthority(root, { sessionId });
  const apps = ecosystemApps(root);
  if (change && app === null) throw new Error("ARCHITECTURE-CHANGE-APP-REQUIRED: architecture:propose --change pregunta por una app: --app DIR");
  if (app !== null && !apps.some((entry) => entry.directory === app)) {
    throw new Error(`ARCHITECTURE-APP-UNKNOWN: ${app} no es una app del proyecto (${apps.map((entry) => entry.directory).join(", ") || "no hay ninguna con manifiesto"})`);
  }
  const gate = await readHumanGate(root, PROJECT_GATE);
  const pending = new Set(gate.questions.filter((question) => !question.answer).map((question) => question.key));
  const contracts = await listArchitectureContracts(root);
  const planned = await plannedByApp(root, apps);
  const detect = (entry) => detectAppArchitecture(root, entry, apps, { planned: planned.byApp.get(entry.directory) ?? [] });
  const questions = [];
  const detections = [];
  if (change) {
    const current = contracts.find((contract) => contract.app === app);
    if (!current) throw new Error(`ARCHITECTURE-NOT-CHOSEN: ${app} no tiene arquitectura elegida que cambiar; su pregunta es la de elegir: nilo architecture:propose --app ${app}`);
    const detection = detect(apps.find((entry) => entry.directory === app));
    detections.push(detection);
    if (!pending.has(architectureQuestionKey(app, { change: true }))) questions.push(changeArchitectureQuestion(detection, current));
  }
  for (const entry of change ? [] : apps.filter((candidate) => (app === null ? !contracts.some((contract) => contract.app === candidate.directory) : candidate.directory === app))) {
    if (contracts.some((contract) => contract.app === entry.directory)) {
      throw new Error(`ARCHITECTURE-ALREADY-CHOSEN: ${entry.directory} ya tiene contrato (${contracts.find((contract) => contract.app === entry.directory).architecture}); `
        + `cambiarlo es otra decisión del propietario: nilo architecture:propose --change --app ${entry.directory}`);
    }
    const detection = detect(entry);
    detections.push(detection);
    if (!pending.has(architectureQuestionKey(entry.directory))) questions.push(appArchitectureQuestion(detection));
  }
  const crossings = apps.length > 1 && !change ? ecosystemCrossings(root) : [];
  if (app === null && apps.length > 1 && !(await readArchitectureContract(root, ECOSYSTEM_CONTRACT)) && !pending.has(architectureQuestionKey(ECOSYSTEM_CONTRACT))) {
    questions.push(ecosystemQuestion(apps, crossings));
  }
  // El límite de tamaño, en el mismo lote (E1): vale para toda app, con o sin contrato. Se pregunta una vez.
  if (!change && app === null && apps.length && !(await structureValidation(root)) && !gate.questions.some((question) => question.key === STRUCTURE_QUESTION_KEY)) {
    questions.push(structureQuestion((await readStructureSettings(root)).max_file_lines));
  }
  const written = questions.length ? await addQuestions(root, PROJECT_GATE, questions,
    { source: "nilo", openedBy: { role: "orchestrator", agent_id: ORCHESTRATOR_ACTOR, session_id: session.session_id } }) : null;
  return { asked: written ? written.questions.slice(-questions.length).map((question) => ({ question: question.id, key: question.key, header: question.header })) : [],
    detections, crossings, ...(planned.without.length ? { planned_without_app: planned.without } : {}),
    then: questions.length ? "pregúntalo al propietario en el lote del Human-Gate (nilo human-gate:list); con sus respuestas, nilo architecture:apply" : "no hay nada nuevo que preguntar" };
}

/**
 * Las apps a las que todavía no se les ha preguntado su arquitectura (A2): sin
 * contrato y sin pregunta pendiente. Lo lee `next` para proponerlo a la sesión
 * del propietario; mientras tanto la app trabaja como hoy.
 */
export async function architectureQuestionDue(root) {
  const apps = ecosystemApps(root);
  if (!apps.length) return null;
  const contracts = await listArchitectureContracts(root);
  const keys = new Set((await readHumanGate(root, PROJECT_GATE)).questions.filter((question) => !answeredInOwnWords(question)).map((question) => question.key));
  const due = apps.filter((app) => !contracts.some((contract) => contract.app === app.directory) && !keys.has(architectureQuestionKey(app.directory)));
  return due.length ? { apps: due.map((app) => app.directory) } : null;
}

/** `nilo architecture:show [--app DIR]`: el contrato de una app, o de cada app y del ecosistema, y qué apps no lo tienen. */
export async function showArchitecture({ project = ".", app = null } = {}) {
  const root = await resolveProject(project);
  if (app !== null && app !== undefined) {
    const contract = await readArchitectureContract(root, app);
    return { app, contract, history: (await contractHistory(root, app)).map((entry) => ({ version: entry.version, architecture: entry.architecture,
      decided_by: entry.decided_by })) };
  }
  const contracts = await listArchitectureContracts(root);
  const apps = ecosystemApps(root).map(({ directory, ecosystem }) => {
    const contract = contracts.find((entry) => entry.app === directory);
    return { app: directory, ecosystem, architecture: contract?.architecture ?? null, version: contract?.version ?? null };
  });
  return { apps, ecosystem: await readArchitectureContract(root, ECOSYSTEM_CONTRACT), without_contract: apps.filter((entry) => !entry.architecture).map((entry) => entry.app) };
}
