import { join } from "node:path";
import { UNIT_REF, assertString, readJson, sha256 } from "#core/json";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { requirePlanningAuthority } from "#work/planning-authority";
import { amendedWorkItem, contractChanges, getWorkItem, unitContract, updateWorkItem } from "#work/work-items";
import { unitFile } from "#work/unit-ref";
import { endRunForAmendment, readCodeRun } from "#execution/code-run";
import { isCompleted } from "#work/unit-states";

/**
 * `work:amend` (#70): el planner cambia el contrato de una unit que ya existe.
 *
 * El contrato sólo se fijaba en `work:add`. Una decisión que cambia lo que la
 * unit entrega (sacar una salida del alcance, elegir una lectura de un requisito
 * ambiguo, ampliar el write-set) no tenía dónde aplicarse: la política de
 * recuperación la manda al planner, pero el ciclo sólo seguía por el debugger,
 * que reaudita el mismo contrato, y terminaba en FAILED.
 *
 * La enmienda no borra el pasado. Como `risk_corrections`, `contract_amendments`
 * conserva el contrato anterior, qué cambió, quién y por qué, y el run al que
 * afectó: el registro sigue diciendo contra qué se auditó cada ronda. El planner
 * enmienda sin aprobación del propietario (decisión suya); el control es esa
 * constancia y la auditoría independiente del ciclo nuevo.
 */

/** Tras el PASS del run el contrato vigente ya está aprobado: cambiarlo no lo desaprueba. */
const approved = (status) => isCompleted(status) || status === "AWAITING_SECURITY_RETEST";
const TERMINAL_RUN_STATES = new Set(["COMPLETED", "FAILED"]);
/** Quienes pueden tener la unit mientras se enmienda: ninguna ronda suya se audita contra el contrato. */
const MAY_HOLD_CLAIM = new Set(["orchestrator", "planner"]);

async function runOf(root, id) {
  try { return await readCodeRun(root, id); }
  catch (error) { if (String(error.message).startsWith("CODE-RUN-NOT-FOUND")) return null; throw error; }
}

async function liveClaimOf(root, id) {
  const path = unitFile(harnessPaths(root).claims, id);
  if (!(await exists(path))) return null;
  const claim = await readJson(path);
  return Date.parse(claim.expires_at) > Date.now() ? claim : null;
}

export async function amendWorkContract({ project = ".", id, contract, reason, agentId, claimId, delegationId, planningContext } = {}) {
  const root = await resolveProject(project);
  // La autoridad va primero, como en work:add: quien no puede planificar no sondea el estado de la unit.
  const authority = { agentId, claimId, delegationId, planningContext };
  await requirePlanningAuthority(root, { ...authority, unitId: id });
  assertString(id, "id", { pattern: UNIT_REF });
  assertString(reason, "reason", { min: 12 });
  const { item } = await getWorkItem(root, id);
  const run = item.kind === "code" ? await runOf(root, id) : null;
  if (approved(item.status) || run?.state === "COMPLETED") {
    throw new Error(`CONTRACT-AMEND-CERTIFIED: ${id} está en ${item.status}${run ? ` con el run en ${run.state}` : ""}; `
      + "el contrato vigente ya pasó su auditoría y enmendarlo no cambia lo que se aprobó. Lo que falte va en otra unit");
  }
  const claim = await liveClaimOf(root, id);
  if (claim && !MAY_HOLD_CLAIM.has(claim.role)) {
    throw new Error(`CONTRACT-AMEND-CLAIM-LIVE: ${claim.owner} tiene el claim vivo de ${claim.role} sobre ${id}; su trabajo se `
      + `juzgaría contra otro contrato. Que lo suelte antes: nilo release --id ${id} --claim-id UUID --owner ${claim.owner}`);
  }
  const { patch, next } = await amendedWorkItem(root, item, contract);
  const previous = unitContract(item);
  const amended = unitContract(next);
  const changed = contractChanges(previous, amended);
  if (!changed.length) throw new Error(`CONTRACT-AMEND-UNCHANGED: el contrato propuesto es el vigente de ${id}; no se escribió nada`);
  const amendment = {
    from_sha256: sha256(previous), to_sha256: sha256(amended), changed, previous, reason: reason.trim(),
    amended_by: agentId, delegation_id: delegationId, amended_at: new Date().toISOString(), status_when_amended: item.status,
    run: run ? { run_id: run.run_id, state: run.state, round: run.round } : null,
  };
  // El run abierto se cierra antes de escribir el contrato: si otro lo cambió entretanto, no se enmienda nada.
  if (run && !TERMINAL_RUN_STATES.has(run.state)) {
    await endRunForAmendment({ project: root, id, runId: run.run_id, actor: agentId, reason: `contrato enmendado: ${amendment.reason}`,
      contractSha256: amendment.to_sha256 });
  }
  const written = await updateWorkItem(root, id, { ...patch, contract_amendments: [...(item.contract_amendments ?? []), amendment] }, authority);
  return { status: "amended", work_item_id: id, amendment, item: written,
    next: run ? `nilo code:run:start --id ${id}` : null };
}
