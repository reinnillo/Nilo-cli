import { resolveProject } from "#core/paths";
import { UNATTENDED_ENV } from "#autonomy/machine";
import { PROJECT_GATE, addQuestions, readHumanGate } from "#work/human-gate";
import { ORCHESTRATOR_ACTOR, requirePlanningAuthority } from "#work/planning-authority";
import { architectureAlternatives, baselineSummary, detectAppArchitecture, ecosystemCrossings, toolFor } from "#quality/architecture-detection";
import { ARCHITECTURES, ECOSYSTEM_CONTRACT, appKey, composeContract, composeEcosystemContract, contractHistory, contractProblems, ecosystemApps,
  listArchitectureContracts, readArchitectureContract, writeArchitectureContract } from "#quality/architecture";

/**
 * Del Human-Gate al contrato de arquitectura (A1, 22.8.0). La pregunta la
 * compone `architecture:propose` (A2); la respuesta es del propietario; el
 * contrato lo escribe `architecture:apply`, que corre la sesión con esa
 * respuesta. No hay otra vía: ningún comando deja escribir el contrato a un
 * agente, `decision:record` y `work:update` no lo tocan, y el write gate deniega
 * `.Nilo/architecture/`.
 */

/** La clave de la pregunta de arquitectura de una app o del ecosistema; `change` es la de cambiarla (A6). */
export const architectureQuestionKey = (directory, { change = false } = {}) => `${change ? "architecture-change" : "architecture"}:${directory === ECOSYSTEM_CONTRACT ? ECOSYSTEM_CONTRACT : appKey(directory)}`;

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

/** La arquitectura del catálogo que nombra la opción elegida, por su título. */
const architectureOfChoice = (choice) => Object.entries(ARCHITECTURES).find(([, entry]) => entry.title === choice)?.[0] ?? null;

function ownerRequired(detail) {
  return new Error(`ARCHITECTURE-OWNER-REQUIRED: ${detail}. Sólo el propietario elige o cambia la arquitectura: nilo architecture:propose `
    + "compone su pregunta en el Human-Gate, él la responde y la sesión aplica su respuesta con nilo architecture:apply");
}

/**
 * `nilo architecture:apply --session-id ID`: cada respuesta del propietario a una
 * pregunta de arquitectura que aún no es contrato pasa a serlo. Sin ninguna, se
 * niega (`ARCHITECTURE-OWNER-REQUIRED`); en una sesión desatendida, también: el
 * propietario no está para responder. `adopt(contract)` abre su unit de
 * adopción o migración (A3, A6) y devuelve `{ initiative, unit, kind }`.
 */
export async function applyArchitecture({ project = ".", sessionId, env = process.env, adopt = null, crossings = async (root) => ecosystemCrossings(root) } = {}) {
  const root = await resolveProject(project);
  if (env?.[UNATTENDED_ENV]) throw ownerRequired("una sesión desatendida no cambia la arquitectura");
  await requirePlanningAuthority(root, { sessionId });
  const gate = await readHumanGate(root, PROJECT_GATE);
  const answered = gate.questions.filter((question) => /^architecture(?:-change)?:/.test(question.key ?? "") && question.answer);
  const applied = [];
  const skipped = [];
  for (const question of answered) {
    const target = targetOf(root, question.key);
    const current = target?.scope === "ecosystem" ? await readArchitectureContract(root, ECOSYSTEM_CONTRACT)
      : target?.app ? await readArchitectureContract(root, target.app.directory) : null;
    if (current?.decided_by?.question_id === question.id) continue;
    // Una respuesta anterior a la vigente ya no manda: la aplicada después la sustituyó.
    if (current && Date.parse(current.decided_by.answered_at) >= Date.parse(question.answer.answered_at)) continue;
    const choice = question.answer.choice;
    if (typeof choice !== "string") {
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
      const architecture = architectureOfChoice(choice);
      if (!architecture) { skipped.push({ question: question.id, why: `${choice} no es una arquitectura del catálogo` }); continue; }
      contract = { ...composeContract(root, { directory: target.app.directory, ecosystem: target.app.ecosystem, architecture }), adoption: null, decided_by: decided };
    }
    const problems = contractProblems(root, contract);
    if (problems.length) throw new Error(`ARCHITECTURE-CONTRACT-INVALID: el contrato de ${contract.app ?? "el ecosistema"} no se sostiene contra el árbol: ${problems.join("; ")}`);
    if (adopt && contract.scope === "app") contract.adoption = await adopt(contract, { change: target.change, previous: current, sessionId });
    const { contract: written, previous } = await writeArchitectureContract(root, contract);
    applied.push({ question: question.id, scope: written.scope, app: written.app, architecture: written.architecture, version: written.version,
      ...(previous ? { replaced: { architecture: previous.architecture, version: previous.version } } : {}),
      ...(written.adoption ? { adoption: written.adoption } : {}) });
  }
  if (!applied.length && !skipped.length) throw ownerRequired("no hay ninguna respuesta del propietario a una pregunta de arquitectura sin aplicar");
  return { applied, skipped };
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
  return `La app «${appName(detection.app)}» ${SHAPES[detection.shape](detection)}${issues.length ? `, y tiene ${issues.join(" y ")}` : ""}`;
}

/** Cada alternativa en palabras del propietario: qué cambia, qué la exigirá y qué entra al registro de lo existente. */
function alternativeOption(detection, architecture) {
  const entry = ARCHITECTURES[architecture];
  const tool = toolFor(architecture, detection.ecosystem);
  const enforced = architecture === "current" ? "Nilo comprueba dónde va cada archivo nuevo."
    : tool ? `Lo comprobará ${tool.name.split(" (")[0]}${entry.tool === "steiger" ? " (en beta)" : ""}, que hay que instalar.`
      : "Su lenguaje no tiene herramienta para esto: sólo se comprueba dónde va cada archivo nuevo.";
  return { label: entry.title, description: `${entry.change} ${enforced} Lo existente: ${baselineSummary(detection, architecture)}.` };
}

/** La pregunta de arquitectura de una app (A2): la recomendada primero y «fijar la actual» siempre. */
export function appArchitectureQuestion(detection) {
  const options = architectureAlternatives(detection).slice(0, 4).map((architecture) => alternativeOption(detection, architecture));
  return { key: architectureQuestionKey(detection.app), kind: "decision", header: "Arquitectura", retains: false, needed_before: "work",
    question: `${describeDetection(detection)}. ¿Qué organización quieres que Nilo haga cumplir desde ahora?`, options, recommended: options[0].label };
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
 * contrato la app trabaja como hoy.
 */
export async function proposeArchitecture({ project = ".", sessionId, app = null } = {}) {
  const root = await resolveProject(project);
  const { session } = await requirePlanningAuthority(root, { sessionId });
  const apps = ecosystemApps(root);
  if (app !== null && !apps.some((entry) => entry.directory === app)) {
    throw new Error(`ARCHITECTURE-APP-UNKNOWN: ${app} no es una app del proyecto (${apps.map((entry) => entry.directory).join(", ") || "no hay ninguna con manifiesto"})`);
  }
  const gate = await readHumanGate(root, PROJECT_GATE);
  const pending = new Set(gate.questions.filter((question) => !question.answer).map((question) => question.key));
  const contracts = await listArchitectureContracts(root);
  const questions = [];
  const detections = [];
  for (const entry of apps.filter((candidate) => (app === null ? !contracts.some((contract) => contract.app === candidate.directory) : candidate.directory === app))) {
    if (contracts.some((contract) => contract.app === entry.directory)) {
      throw new Error(`ARCHITECTURE-ALREADY-CHOSEN: ${entry.directory} ya tiene contrato (${contracts.find((contract) => contract.app === entry.directory).architecture}); `
        + `cambiarlo es otra decisión del propietario: nilo architecture:propose --change --app ${entry.directory}`);
    }
    const detection = detectAppArchitecture(root, entry, apps);
    detections.push(detection);
    if (!pending.has(architectureQuestionKey(entry.directory))) questions.push(appArchitectureQuestion(detection));
  }
  const crossings = apps.length > 1 ? ecosystemCrossings(root) : [];
  if (app === null && apps.length > 1 && !(await readArchitectureContract(root, ECOSYSTEM_CONTRACT)) && !pending.has(architectureQuestionKey(ECOSYSTEM_CONTRACT))) {
    questions.push(ecosystemQuestion(apps, crossings));
  }
  const written = questions.length ? await addQuestions(root, PROJECT_GATE, questions,
    { source: "nilo", openedBy: { role: "orchestrator", agent_id: ORCHESTRATOR_ACTOR, session_id: session.session_id } }) : null;
  return { asked: written ? written.questions.slice(-questions.length).map((question) => ({ question: question.id, key: question.key, header: question.header })) : [],
    detections, crossings,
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
  const keys = new Set((await readHumanGate(root, PROJECT_GATE)).questions.map((question) => question.key));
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
