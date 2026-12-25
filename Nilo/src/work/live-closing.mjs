import { readJson, sha256 } from "#core/json";
import { harnessPaths, resolveProject } from "#core/paths";
import { sameText, stored, t } from "#core/texts";
import { readDeployState } from "#execution/deploy";
import { parseBlockRef } from "#work/blocks";
import { readBlockRecord, recordedBlocks } from "#work/block-record";
import { addQuestions, answerQuestions, readHumanGate } from "#work/human-gate";
import { getWorkItem } from "#work/work-items";
import { locateUnitInTree, readInitiativeTree } from "#work/unit-placement";
import { unitLocation, unitLocations } from "#work/unit-storage";

/**
 * Una entrega no se cierra sin haber probado lo publicado (CT3, 1.8.0). En un proyecto
 * que publica, la unit de una fase `entrega` llega a DONE con un `verify:live` en PASS
 * posterior a la última publicación de su initiative, o con el sí del propietario a
 * cerrarla sin él, que queda en su historial. Lo que cuenta es el resultado de algo que
 * se ejecutó, nunca lo que diga la evidencia. Una initiative que no publicó nada no
 * tiene sistema real que probar.
 */

export const CLOSE_ANYWAY = stored("Cerrar sin probarlo");
const TEST_FIRST = stored("Probarlo antes");
const WITHDRAWN = "nilo";
const keyPrefix = (id) => `live-exception:${sha256(id).slice(0, 12)}:`;

/** Lo publicado y lo probado de una initiative, por los registros de sus bloques. */
async function initiativeRecord(root, initiative, state) {
  const seen = { deployed: 0, walked: null };
  for (const ref of await recordedBlocks(root)) {
    if (parseBlockRef(ref).initiative_id !== initiative) continue;
    for (const entry of (await readBlockRecord(root, ref)).entries) {
      const at = Date.parse(entry.at);
      if (entry.kind === "deploy" && entry.passed) seen.deployed = Math.max(seen.deployed, at);
      if (entry.kind === "live" && at > (seen.walked?.at ?? 0)) seen.walked = { at, passed: entry.passed };
    }
  }
  return { ...seen, pending: state.pending.some((entry) => parseBlockRef(entry.block).initiative_id === initiative) };
}

/**
 * Qué falta para cerrar `item`: null si la regla no le toca; `{ verified_at }` o
 * `{ exception }` si se cumple; `{ missing, command }` si no, con lo que hay que correr.
 */
export async function liveClosing(root, item) {
  if (item.kind !== "general") return null;
  const config = await readJson(harnessPaths(root).config).catch(() => null);
  if (!config?.deploy?.command) return null;
  const location = await unitLocation(root, item.id);
  const tree = location && (await readInitiativeTree(root, location.initiative_id))?.tree;
  if (!tree || locateUnitInTree(tree, item.id)?.phase.kind !== "entrega") return null;
  const state = await readDeployState(root);
  const { deployed, walked, pending } = await initiativeRecord(root, location.initiative_id, state);
  if (!deployed && !pending) return null;
  const last = [walked, state.live && { at: Date.parse(state.live.at), passed: state.live.passed }].filter((entry) => entry && entry.at > deployed);
  const passed = last.find((entry) => entry.passed);
  if (!pending && passed) return { verified_at: new Date(passed.at).toISOString() };
  const key = `${keyPrefix(item.id)}${deployed}`;
  const asked = (await readHumanGate(root, location.initiative_id)).questions.filter((entry) => entry.key === key && entry.answer?.via !== WITHDRAWN).at(-1);
  if (asked && sameText(asked.answer?.choice, CLOSE_ANYWAY)) return { exception: { question_id: asked.id, answered_at: asked.answer.answered_at, note: asked.answer.note ?? null } };
  const [missing, command] = pending ? [t("su última versión aprobada está sin publicar"), "nilo deploy"]
    : !config.live_verification ? [t("el proyecto no dice cómo se prueba lo publicado"), "nilo verify:config --command TEXT --url URL"]
      : last.length ? [t("la prueba de lo publicado falló"), "nilo verify:live"] : [t("nadie ha probado lo publicado"), "nilo verify:live"];
  return { missing, command, key, initiative: location.initiative_id, question: asked ?? null };
}

/** Lo que dice quien va a cerrarla: qué falta y las dos salidas. */
export const closingHelp = (id, { missing, command, question }) => ({ why: t`${id} es una entrega y ${missing}${question?.answer ? t`; el propietario pidió probarlo antes (${question.id})` : question ? t`; el propietario tiene la pregunta de cerrarla así (${question.id})` : ""}`,
  command, ...(question ? {} : { alternatives: [`nilo verify:skip --id ${id}`] }) });

/** `nilo verify:skip --id UNIT`: pregunta al propietario si esta entrega se cierra sin probar lo publicado. */
export async function askToSkip({ project = ".", id } = {}) {
  const root = await resolveProject(project);
  const { item } = await getWorkItem(root, id);
  const closing = await liveClosing(root, item);
  if (!closing?.missing) return { status: "NOT_NEEDED", id, ...(closing ?? {}) };
  if (closing.question) return { status: closing.question.answer ? "DENIED" : "PENDING", id, question: closing.question.id };
  const gate = await addQuestions(root, closing.initiative, () => [{ kind: "decision", header: t("Sin probar"), key: closing.key, affects: [id], needed_before: "close", recommended: t(TEST_FIRST),
    question: t("Nadie ha comprobado que lo publicado funcione de verdad como lo usaría una persona. ¿Damos esta entrega por terminada así?"),
    options: [{ label: t(TEST_FIRST), description: t("La entrega espera a que se pruebe tu sistema real") }, { label: t(CLOSE_ANYWAY), description: t("Queda terminada, y anotado que no se probó") }] }],
  { source: "nilo", openedBy: { role: "nilo", agent_id: "nilo" } });
  return { status: "PENDING", id, question: gate.questions.at(-1).id, human_gate: `nilo human-gate:list --initiative ${closing.initiative}` };
}

/** Probado lo publicado, sobra preguntar si se cierra sin probarlo: se retira y la entrega deja de esperar. */
export async function withdrawSkips(root) {
  for (const initiative of new Set([...(await unitLocations(root)).values()].map((entry) => entry.initiative_id))) {
    const open = (await readHumanGate(root, initiative)).questions.filter((entry) => !entry.answer && entry.key?.startsWith("live-exception:"));
    if (open.length) await answerQuestions(root, initiative, open.map(({ id }) => ({ question_id: id, choice: TEST_FIRST, note: t("Ya se probó: pregunta retirada.") })), { via: WITHDRAWN });
  }
}
