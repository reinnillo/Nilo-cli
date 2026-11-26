import { resolveProject } from "#core/paths";
import { UNATTENDED_ENV } from "#autonomy/machine";
import { PROJECT_GATE, readHumanGate } from "#work/human-gate";
import { requirePlanningAuthority } from "#work/planning-authority";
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
export async function applyArchitecture({ project = ".", sessionId, env = process.env, adopt = null, crossings = async () => [] } = {}) {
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
