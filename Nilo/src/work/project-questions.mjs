import { ORCHESTRATOR_ACTOR } from "#work/planning-authority";
import { PROJECT_GATE, addQuestions, readHumanGate } from "#work/human-gate";

/**
 * Lo que Nilo le pregunta al propietario sobre el proyecto entero (SG1, 1.8.0):
 * cada pregunta con su clave, sin repetir la que espera respuesta. Lo usan la
 * arquitectura (A2, 22.8.0) y las sugerencias; qué se pregunta, cuándo y qué se
 * hace con la respuesta es de cada una.
 */

/**
 * ¿Respondió el propietario con texto propio, sin elegir una opción? Nadie puede
 * aplicarlo sin leerlo, así que esa pregunta no cuenta como hecha (AQ1, 1.4.1):
 * antes, su clave bastaba para que `next` no la pidiera nunca más.
 */
export const answeredInOwnWords = (question) => Boolean(question.answer) && typeof question.answer.choice !== "string";

/** Las claves que no hay que volver a preguntar: las que esperan y las respondidas con una opción. */
export const askedKeys = (gate) => new Set(gate.questions.filter((question) => !answeredInOwnWords(question)).map((question) => question.key));

/** Escribe en el Human-Gate del proyecto las que aún no esperan respuesta. Devuelve sólo las nuevas. */
export async function askProjectOwner(root, questions, { sessionId }) {
  const pending = new Set((await readHumanGate(root, PROJECT_GATE)).questions.filter((question) => !question.answer).map((question) => question.key));
  const fresh = questions.filter((question) => !pending.has(question.key));
  if (!fresh.length) return [];
  const written = await addQuestions(root, PROJECT_GATE, fresh, { source: "nilo", openedBy: { role: "orchestrator", agent_id: ORCHESTRATOR_ACTOR, session_id: sessionId } });
  return written.questions.slice(-fresh.length).map((question) => ({ question: question.id, key: question.key, header: question.header }));
}
