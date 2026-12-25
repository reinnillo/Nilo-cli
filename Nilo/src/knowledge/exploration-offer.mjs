import { join } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { withLock } from "#core/lock";
import { harnessPaths, resolveProject } from "#core/paths";
import { assertAttended } from "#autonomy/machine";
import { t } from "#core/texts";

/**
 * La exploración se propone, no se impone (EI1, 1.8.0). Hasta 1.7.5 una
 * instalación nueva no ofrecía otra cosa hasta tener informe, y el fin de turno
 * empujaba a hacerla: quien pedía crear un fichero se encontraba al agente
 * repasando el proyecto entero.
 *
 * El trabajo pedido sale siempre primero. Al terminarlo, `next` la propone una
 * vez; antes de lanzar un plan grande la recuerda, una vez por plan; y la
 * respuesta del propietario queda en `.Nilo/exploration/offer.json`: «no» no se
 * vuelve a preguntar.
 */

/** Por qué se propone ahora: terminó un trabajo, o va a lanzarse el plan grande de esta initiative. */
const AFTER_WORK = "work";
const planReason = (initiative) => `plan:${initiative}`;

const offerPath = (root) => join(harnessPaths(root).exploration, "offer.json");

/** Lo que se le ha propuesto al propietario y lo que contestó: `{ offered, answer }`. */
export async function readExplorationOffer(root) {
  try {
    const { offered = [], answer = null } = await readJson(offerPath(root));
    return { offered, answer };
  } catch (error) {
    if (error.code === "ENOENT") return { offered: [], answer: null };
    throw error;
  }
}

const writeOffer = (root, change) => withLock(harnessPaths(root).locks, "exploration", async () => {
  const next = { ...await readExplorationOffer(root), ...change(await readExplorationOffer(root)) };
  await writeJsonAtomic(offerPath(root), { schema_version: "1.0.0", ...next });
  return next;
});

/** La razón para proponerla ahora, o null: explorado, explorándose, con un «no» o ya propuesta por esto mismo. */
export function explorationOfferReason({ open, report, offer }, { finished, largePlans }) {
  if (open || report.exists || offer.answer?.choice === "declined") return null;
  const plan = largePlans.find((initiative) => !offer.offered.includes(planReason(initiative)));
  if (plan) return planReason(plan);
  return finished && !offer.offered.length && !offer.answer ? AFTER_WORK : null;
}

/** La propuesta que `next` lleva junto al paso, sin sustituirlo. */
export function explorationOfferPayload(reason, sessionId) {
  const plan = reason !== AFTER_WORK;
  return {
    question: t("¿Quieres que antes de seguir conozca bien tu proyecto? Miro qué hay, qué corre y qué conviene arreglar, sin cambiar nada, y te dejo un informe. Tarda y gasta cupo."),
    without: t("Sin ella trabajo igual, sabiendo menos: puedo no ver algo que ya existe o que ya está roto."),
    commands: { now: `nilo explore --session-id ${sessionId}`, later: "nilo explore:offer --later", no: "nilo explore:offer --decline" },
    guide: "explore",
    why: (plan ? t("vas a lanzar un plan grande en un proyecto sin explorar: recuérdaselo antes, y si no contesta, sigue con el plan. ")
      : t("el proyecto no se ha explorado: proponlo una vez, en una frase, al terminar lo que te haya pedido. "))
      + t("No la empieces sin su sí, y corre tú el comando de su respuesta"),
  };
}

/** Queda propuesta por esa razón: se aplica al entregar el `next` que la llevaba. */
export async function recordExplorationOffered(root, reason) {
  await writeOffer(root, ({ offered }) => ({ offered: [...new Set([...offered, reason])] }));
}

/**
 * `nilo explore:offer --decline|--later [--project PATH]`: la respuesta del
 * propietario. «No» no se vuelve a proponer; «más adelante», sólo ante un plan
 * grande. Para hacerla basta `nilo explore`, también después de un «no».
 */
export async function answerExplorationOffer({ project = ".", answer, env = process.env, now = new Date() } = {}) {
  assertAttended(env, t("responder a la propuesta de explorar"));
  if (!["declined", "later"].includes(answer)) throw new Error(t("EXPLORE-OFFER-ANSWER: --decline (no la quiere) o --later (más adelante); si la quiere ahora, nilo explore"));
  const root = await resolveProject(project);
  await writeOffer(root, () => ({ answer: { choice: answer, at: now.toISOString() } }));
  return { status: answer, project: root, why: answer === "declined" ? t("No se vuelve a proponer; si un día la quiere, nilo explore.") : t("Se le recuerda sólo antes de un plan grande.") };
}
