import { architectureQuestionKey, ecosystemApps, listArchitectureContracts } from "#quality/architecture";
import { PROJECT_GATE, readHumanGate } from "#work/human-gate";

/**
 * ¿Respondió el propietario con texto propio, sin elegir una opción? `apply` no
 * puede convertirlo en contrato, así que esa pregunta no cuenta como hecha y la
 * app vuelve a necesitar la suya (AQ1, 1.4.1): antes, su clave bastaba para que
 * `next` no la pidiera nunca más.
 */
export const answeredInOwnWords = (question) => Boolean(question.answer) && typeof question.answer.choice !== "string";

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
