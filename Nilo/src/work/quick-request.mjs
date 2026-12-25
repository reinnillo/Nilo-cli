import { resolveProject } from "#core/paths";
import { assertString } from "#core/json";
import { createDelegation } from "#agents/agents";
import { DEFAULT_CODE_ROLE, UI_ROLE } from "#agents/roles";
import { either, t } from "#core/texts";
import { listArchitectureContracts, protectedHits } from "#quality/architecture";
import { auditedByAgent } from "#work/unit-states";
import { ROUTINE_LIMITS } from "#work/execution-profile";
import { readArchivedTree, readInitiativeTree } from "#work/unit-placement";
import { uiPathsProblem } from "#work/ui-paths";
import { deriveRiskFromScope, undeclaredRisk } from "#work/unit-definition";
import { addWorkItemFromSpec } from "#work/work-items";
import { initiativeSlug } from "#work/work-split";

/**
 * El pedido pequeño (VF4, 1.7.0): `nilo work:quick` crea la unit y la lanza.
 *
 * El árbol sólo conocía una forma de entrar: escribir el fichero de la unit con
 * su initiative, su fase, su bloque y su `code_unit`, registrarla, abrir su ciclo
 * y delegarla. Un cambio de un fichero lo pagaba entero. No es otro flujo: la
 * unit nace con `work:add --from` y se lanza con `delegation:add`, con las mismas
 * validaciones, la misma aceptación y el mismo juicio; aquí sólo se deriva lo que
 * el pedido no necesita decir. Lo que no es pequeño se rechaza antes de escribir
 * nada, con la orden que sí le corresponde.
 */

/** El frente de los pedidos pequeños: uno para todos, que uno por pedido llenaría la vista. */
export const QUICK_STREAM = Object.freeze({ id: "pedidos-pequenos", title: t("Pedidos pequeños") });

const FULL_PATH = t("planifícalo con nilo work:add --from UNIT.json (nilo guide planning)");

function notSmall(why) {
  return Object.assign(new Error(t`QUICK-NOT-SMALL: ${why}; ${FULL_PATH}. No se escribió nada`), { code: "QUICK-NOT-SMALL" });
}

/** Por qué el pedido no es pequeño, comprobado antes de escribir nada. */
async function assertSmall(root, writes, declared) {
  const open = writes.filter((path) => /[*?{}]/.test(path) || path.endsWith("/"));
  if (open.length) throw notSmall(t`${open.join(", ")} no dice cuántos ficheros cambia: un pedido pequeño nombra cada uno`);
  if (writes.length > ROUTINE_LIMITS.max_files_changed) {
    throw notSmall(t`escribe ${writes.length} ficheros y un pedido pequeño cambia como mucho ${ROUTINE_LIMITS.max_files_changed}`);
  }
  // El riesgo que declara quien pide sólo puede subirlo: por debajo de lo que exige el alcance lo rechaza la definición de la unit.
  const least = undeclaredRisk(writes);
  if (auditedByAgent({ risk: least })) throw notSmall(t`es de riesgo ${least}, que juzga un auditor: ${deriveRiskFromScope(writes).reason}`);
  const risk = declared ?? least;
  if (auditedByAgent({ risk })) throw notSmall(t`lo declaras de riesgo ${risk}, que juzga un auditor`);
  const contracts = await listArchitectureContracts(root);
  const guarded = writes.filter((path) => protectedHits(contracts, path).length);
  if (guarded.length) throw notSmall(t`${guarded.join(", ")} lo protege el contrato de arquitectura (nilo guide architecture)`);
  return risk;
}

/** Un id libre para la initiative del pedido: sus primeras palabras y, si ya hay otra, un número. */
async function freeInitiative(root, goal) {
  const words = initiativeSlug(goal).split("-");
  let base = words[0];
  for (const word of words.slice(1)) {
    if (`${base}-${word}`.length > 48) break;
    base = `${base}-${word}`;
  }
  for (let turn = 1; ; turn += 1) {
    const id = turn === 1 ? base : `${base}-${turn}`;
    if (!await readInitiativeTree(root, id) && !await readArchivedTree(root, id)) return id;
  }
}

/** La unit del pedido, con la forma de `work:add --from`. */
function quickSpec({ initiative, goal, writes, reads, checks, command, risk, visual, stream }) {
  const title = goal.length > 80 ? `${goal.slice(0, 79).trimEnd()}…` : goal;
  return {
    goal, kind: "code", risk, visual, deliverable: "code", assigned_role: visual ? UI_ROLE : DEFAULT_CODE_ROLE,
    placement: { initiative, initiative_purpose: goal, initiative_release: t("El cambio pedido, commiteado con su aceptación en verde"), stream,
      phase: { title: t("El cambio pedido"), kind: "desarrollo", deliverable: t("El cambio, con su prueba"), exit_criteria: t`${command} termina en verde` },
      block: { title, scope: writes } },
    code_unit: { title, objective: { outcome: goal, non_goals: [t("Cambiar algo que el pedido no nombra")] },
      scope: { read_paths: [...new Set([...writes, ...reads])], write_paths: writes, forbidden_paths: [], max_files_changed: writes.length },
      contract: { inputs: [], outputs: checks, invariants: [t("Lo que el pedido no nombra se comporta igual")], edge_cases: [] },
      implementation_guidance: { required: [], forbidden: [], references: [] },
      acceptance: { checks, test_command: command } },
    execution_profile: { deterministic: true, ambiguity: "low", architecture_dependency: false,
      justification: t`Pedido pequeño: ${writes.length} fichero${either(writes.length === 1, "", "s")} con nombre y una aceptación que se ejecuta` },
  };
}

/**
 * Crea la unit del pedido y la lanza. Si no se puede lanzar ahora (la capacidad
 * de la sesión, un tope lleno), la unit queda registrada y `not_launched` dice
 * por qué: `next` la propone cuando se pueda, como a cualquier otra.
 */
export async function quickRequest({ project = ".", sessionId, goal, writeSet = [], readSet = [], acceptance = [], tests = [], risk: declaredRisk, role, stream,
  model, dryRun = false, launch = createDelegation } = {}) {
  assertString(sessionId, "session-id");
  assertString(goal, "goal", { min: 12 });
  const root = await resolveProject(project);
  const writes = [...new Set(writeSet.map((path) => String(path).trim().replaceAll("\\", "/").replace(/^\.\//, "")))].filter(Boolean);
  if (!writes.length) throw new Error(t("QUICK-FILE-REQUIRED: di qué ficheros cambia con --file FILE (uno por fichero)"));
  if (tests.length !== 1) throw new Error(t("QUICK-TEST-REQUIRED: di con qué se comprueba con un --test COMMAND: su aceptación es lo que cierra el pedido"));
  if (role !== undefined && role !== DEFAULT_CODE_ROLE && role !== UI_ROLE) throw new Error(t`QUICK-ROLE-INVALID: un pedido pequeño lo trabaja ${DEFAULT_CODE_ROLE} o ${UI_ROLE}, no ${role}`);
  const risk = await assertSmall(root, writes, declaredRisk);
  // Lo que ve el usuario es del agente UI/UX: lo dicen las rutas de interfaz y las señales visuales del proyecto, no quien pide.
  const visual = role ? role === UI_ROLE
    : Boolean(await uiPathsProblem(root, { visual: false }, writes) ?? await uiPathsProblem(root, { assigned_role: DEFAULT_CODE_ROLE }, writes));
  const command = tests[0].trim();
  const spec = quickSpec({ initiative: await freeInitiative(root, goal), goal: goal.trim(), writes, reads: readSet, command, risk, visual,
    checks: acceptance.length ? acceptance : [goal.trim()], stream: stream ?? QUICK_STREAM });
  const unit = await addWorkItemFromSpec({ project: root, spec, source: "work:quick", dryRun, sessionId });
  if (dryRun) return { unit, delegation: null };
  try {
    return { unit, delegation: await launch({ project: root, sessionId, id: unit.id, role: unit.assigned_role, objective: goal.trim(), model,
      agentId: `${unit.assigned_role}-${spec.placement.initiative}` }) };
  } catch (error) {
    return { unit, delegation: null, not_launched: { why: error.message, next: `nilo next --session-id ${sessionId}` } };
  }
}
