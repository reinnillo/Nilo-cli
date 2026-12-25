import { architectureQuestionKey, ecosystemApps, listArchitectureContracts } from "#quality/architecture";
import { PROJECT_GATE, readHumanGate } from "#work/human-gate";
import { askedKeys } from "#work/project-questions";

/**
 * Las apps a las que todavía no se les ha preguntado su arquitectura (A2): sin
 * contrato y sin pregunta pendiente. Lo lee `next` para proponerlo a la sesión
 * del propietario; mientras tanto la app trabaja como hoy.
 */
export async function architectureQuestionDue(root, tree) {
  const apps = ecosystemApps(root, tree);
  if (!apps.length) return null;
  const contracts = await listArchitectureContracts(root);
  const keys = askedKeys(await readHumanGate(root, PROJECT_GATE));
  const due = apps.filter((app) => !contracts.some((contract) => contract.app === app.directory) && !keys.has(architectureQuestionKey(app.directory)));
  return due.length ? { apps: due.map((app) => app.directory) } : null;
}
