// Una unit que `role` puede reclamar ahora: delegar lo que no se podría tomar se rechaza (EN3, 1.8.4).
import { getWorkItem, updateWorkItem } from "#work/work-items";
import { DISCOVERY_L5 } from "./code-cycle.mjs";
import { addAuthorizedWorkItem } from "./planning.mjs";

export async function claimableUnit(root, role, id, { risk = "medium", ...extra } = {}) {
  const common = { project: root, id, goal: `Trabajo que puede tomar el rol ${role}`, readSet: ["docs/**"], acceptance: ["ok"], tests: ["node --version"] };
  if (role === "hack") await addAuthorizedWorkItem({ ...common, risk: DISCOVERY_L5.risk, kind: DISCOVERY_L5.kind, writeSet: [], assignedRole: "hack", ...DISCOVERY_L5.security, ...extra });
  else await addAuthorizedWorkItem({ ...common, risk, writeSet: [`docs/${id.toLowerCase()}/**`], assignedRole: role === "debugger" ? "developer" : role, ...extra });
  // El debugger entra en lo que se paró.
  if (role === "debugger") await updateWorkItem(root, id, { status: "BLOCKED" });
  return (await getWorkItem(root, id)).item;
}
