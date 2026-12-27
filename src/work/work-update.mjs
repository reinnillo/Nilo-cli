import { usageError } from "#core/error-class";
import { p, t } from "#core/texts";
import { interfaceHolds } from "#work/interfaces";
import { isClaimLive } from "#work/claim-liveness";
import { UNIT_REF, assertString, canonicalJson, readJson, sha256 } from "#core/json";
import { withLock } from "#core/lock";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { planningActor, requirePlanningAuthority } from "#work/planning-authority";
import { join } from "node:path";
import { assertTreeAdmits, getWorkItem, normalizePaths, placementOptions, placementWhere, reviewDefinition, reviewPlacementNodes, specErrors,
  validatePathScope, validateWorkItem, withDerivedProfile, withObservedWeight, workAddSpecError, assertArchitectureAdmits, assertHotspotsAddressed, normalizeStructureDecision } from "#work/work-items";
import { plannedWeight } from "#quality/structure";
import { riskBelowScope } from "#work/unit-definition";
import { DERIVED_IN_CODE, TREE_FIELDS, UNIT_FIELDS, admitsField, fieldClass, writableContract } from "#work/unit-fields";
import { unitFile } from "#work/unit-ref";
import { endRunByPlanning, readCodeRun, widenRunContract, withRunLock } from "#execution/code-run";
import { CONTRACT_AMEND_EVENT } from "#execution/run-events";
import { reviewCodeUnit, scopeWidens } from "#execution/code-unit";
import { deriveExecutionProfile } from "#work/execution-profile";
import { assertPlanSignals, signalAdvisories, unitPlanSignals } from "#work/plan-lint";
import { DELIVERED_STATUSES, isClosed, isCompleted } from "#work/unit-states";
import { assertInitiativeAvailable, ensureInitiative, previewInitiativeUnit, registerInitiativeUnit, removeUnitFile, unitFileName, unitLocations, writeTree,
  writeUnit } from "#work/unit-storage";
import { assertStoreIntegrity } from "#work/store-journal";
import { assertInitiativeTree, locateUnitInTree, normalizePlacement, readArchivedTree, readInitiativeTree, removeUnitFromTree, reviewUnitPlacement } from "#work/unit-placement";
import { prepareStream, saveStreams } from "#work/stream-registry";
import { archivedStatuses, nodeNumber } from "#work/work-plan";
import { dependencyResolver, detectCycles } from "#work/dependency-graph";
import { dependencyRefs, withDependencies } from "#work/dependency-refs";
import { isPartRef } from "#hub/part-state";
import { assertNotesLinkable } from "#knowledge/notes";
import { assertNoCrossInitiativeWait } from "#work/initiative-dependencies";

/**
 * `work:update` (10.0.0): la U del CRUD de units. El planner con autoridad
 * sobre la initiative cambia cualquier campo suyo de una unit que ya existe.
 *
 * Hasta 10.0.0 cada campo ganaba un comando cuando un issue lo pedía
 * (`work:amend` el contrato, #70; `work:risk` el riesgo; `work:profile` el
 * perfil), cada uno con su propia constancia, y los demás (`depends_on`, #85)
 * se cambiaban a mano. Aquí el fichero trae sólo lo que cambia; la clase de
 * cada campo (`unit-fields`) dice si el planner lo cambia y con qué regla, y
 * todo cambio deja la misma constancia en `changes[]`: qué campos, sus valores
 * anteriores, por qué, quién y el run al que afectó. Lo que no se admite se
 * rechaza sin tocar la unit, el run ni su log.
 */

/** Tras el PASS del run el contrato vigente ya está aprobado: cambiarlo no lo desaprueba. */
const approved = (status) => isCompleted(status) || status === "AWAITING_SECURITY_RETEST";
const TERMINAL_RUN_STATES = new Set(["COMPLETED", "FAILED"]);
/** Quienes pueden tener la unit mientras se cambia: ninguna ronda suya se juzga contra la unit. */
const MAY_HOLD_CLAIM = new Set(["orchestrator"]);

/** Por qué la planificación no cambia un campo que no es suyo, con la vía que sí lo cambia. */
const NOT_PLANNED_FIELDS = Object.freeze({
  kind: t("cambiar el kind cambia el contrato entero y la fase que admite la unit: crea la unit con el kind nuevo (nilo work:add --from FILE)"),
  status: t("lo mueven el run, los claims y la historia de la unit, no la planificación; para retirarla: nilo work:remove --id ID --reason TEXT"),
  removal: t("lo escribe nilo work:remove al retirar la unit"),
  relations: t("las escriben los hallazgos (nilo finding:*)"),
  decisions: t("las registra la sesión que decide (nilo decision:record)"),
});
const CLASS_REASON = Object.freeze({
  identity: t("es identidad de la unit: se fija al crearla y nadie la cambia"),
  runtime: t("lo escribe Nilo con sus comandos, no la planificación"),
  legacy: t("es heredado y de sólo lectura"),
});

const invalid = (detail) => usageError(`WORK-UPDATE-INVALID: ${detail}`);
const differs = (left, right) => sha256(left ?? null) !== sha256(right ?? null);

async function runOf(root, id) {
  try { return await readCodeRun(root, id); }
  catch (error) { if (String(error.message).startsWith("CODE-RUN-NOT-FOUND")) return null; throw error; }
}

async function liveClaimOf(root, id) {
  const path = unitFile(harnessPaths(root).claims, id);
  if (!(await exists(path))) return null;
  const claim = await readJson(path);
  return await isClaimLive(root, claim) ? claim : null;
}

/** Los campos del fichero que el planner no cambia en esta unit, cada uno con su motivo y su vía. */
function fieldErrors(item, spec) {
  const kind = item.kind ?? "general";
  const errors = [];
  for (const name of Object.keys(spec)) {
    const fieldClassName = name === PLACEMENT ? "placement" : fieldClass(name);
    if (!fieldClassName) errors.push(t`${name}: no es un campo de la unit`);
    else if (CLASS_REASON[fieldClassName]) errors.push(`${name}: ${NOT_PLANNED_FIELDS[name] ?? CLASS_REASON[fieldClassName]}`);
    else if (!admitsField(name, kind)) errors.push(t`${name}: sólo se admite con kind=${UNIT_FIELDS[name].kinds.join("|")}`);
    else if (fieldClassName === "contract" && !writableContract(kind).includes(name)) {
      errors.push(t`${name}: en kind=code se deriva del code_unit; cámbialo en el code_unit`);
    // Qué rol admite una unit de código lo dice `validateWorkItem` (`CODE_ROLES`), igual que en work:add (U1, 21.2.1).
    } else if (fieldClassName !== "placement" && !RULES[name]) errors.push(t`${name}: todavía no tiene regla de cambio`);
  }
  return errors;
}

/**
 * La regla de cada campo del planner: lo que el fichero declara pasa a ser el
 * parche. La validación de la unit entera viene después, con todos juntos.
 */
const RULES = Object.freeze({
  goal: (value) => ({ goal: value }),
  visual: (value) => ({ visual: value }),
  code_unit: (value) => {
    const review = reviewCodeUnit(value);
    if (!review.ok) throw invalid(`code_unit: ${review.errors.join("; ")}`);
    // Como en work:add, el alcance, la aceptación y los tests salen del code_unit.
    return { code_unit: value, read_set: review.unit.scope.read_paths, write_set: review.unit.scope.write_paths,
      acceptance: review.unit.acceptance.checks, tests: [review.unit.acceptance.test_command] };
  },
  ...Object.fromEntries(DERIVED_IN_CODE.map((name) => [name, (value) => ({ [name]: value })])),
  risk: (value) => ({ risk: value }),
  // El planner declara lo semántico; lo observable se deriva del code_unit que quede.
  execution_profile: (value, item, patch) => ({ execution_profile: deriveExecutionProfile(patch.code_unit ?? item.code_unit, value) }),
  assigned_role: (value) => ({ assigned_role: value }),
  deliverable: (value) => ({ deliverable: value }),
  // La lista nueva sustituye a la vigente; su juicio sobre el grafo es `assertDependencies`.
  depends_on: (value) => {
    if (!Array.isArray(value)) throw invalid(t("depends_on debe ser la lista completa de referencias de las que depende la unit"));
    return { depends_on: [...new Set(value)].sort() };
  },
  // Lo que la unit necesita de otro proveedor (W1, 21.3.0); null lo quita. Su forma la valida la unit entera.
  needs_external: (value) => ({ needs_external: value }),
  // Las notas que la unit resuelve (NT2, 1.4.0): la lista nueva sustituye a la vigente; null o [] las quita.
  notes: (value) => {
    if (value !== null && !Array.isArray(value)) throw invalid(t("notes debe ser la lista completa de las notas que la unit resuelve (N-NNN)"));
    const notes = [...new Set(value ?? [])].sort();
    return { notes: notes.length ? notes : undefined };
  },
  // Por qué no se reorganiza ahora el punto caliente (F2, 22.8.0); null lo quita.
  structure_decision: (value, item) => ({ structure_decision: normalizeStructureDecision(value, item.kind) }),
  // La forma de work:add --from; null lo quita (un riesgo que deja de ser l5).
  security: (value) => ({ security: value === null ? null : { level: "L5", mode: value?.mode, phase: value?.phase,
    surfaces: [...new Set(value?.surfaces ?? [])].sort(), rollback: value?.rollback ?? null, safe_test: value?.safe_test ?? null,
    grants_automatic_permission: false } }),
});

/** La unit con el fichero aplicado, validada como la valida work:add. No escribe. */
async function updatedUnit(root, item, spec) {
  let patch = {};
  // En el orden del catálogo: el perfil se deriva del code_unit que trae el mismo fichero.
  for (const name of Object.keys(UNIT_FIELDS).filter((field) => Object.hasOwn(spec, field))) Object.assign(patch, RULES[name](spec[name], item, patch));
  patch = await withObservedWeight(root, item, withDerivedProfile(item, patch));
  let next;
  try {
    for (const field of ["read_set", "write_set"]) if (patch[field] !== undefined) patch[field] = normalizePaths(patch[field], field);
    next = await validatePathScope(root, validateWorkItem({ ...item, ...patch }), { writing: true });
  } catch (error) {
    if (String(error.message).startsWith("WORK-UPDATE-")) throw error;
    throw invalid(error.message);
  }
  // Una nota que la unit empieza a citar existe y sigue abierta; las que ya citaba se quedan aunque se cerraran.
  if (patch.notes) await assertNotesLinkable(root, patch.notes.filter((note) => !(item.notes ?? []).includes(note)));
  const fields = Object.keys(patch).filter((name) => differs(item[name], next[name])).sort();
  return { patch, next, fields };
}

/**
 * El juicio de cada clase sobre la unit cambiada. El contrato aprobado no se
 * desaprueba y el cambiado tiene que pasar la definición de work:add; el riesgo
 * no baja de lo que el alcance exige, porque bajarse el riesgo es como se
 * esquiva al auditor; y el árbol tiene que admitir lo que comprueba.
 */
async function assertClassRules(root, { item, next, fields, run, initiativeId, placed, destination = initiativeId }) {
  const contract = fields.filter((name) => fieldClass(name) === "contract");
  if (contract.length && (approved(item.status) || run?.state === "COMPLETED")) {
    throw new Error(t(p`WORK-UPDATE-CERTIFIED: ${item.id} está en ${item.status}${run ? t` con el run en ${run.state}` : ""}; `,
      "el contrato vigente ya pasó su auditoría y cambiarlo no cambia lo que se aprobó. Lo que falte va en otra unit"));
  }
  const { blocking } = reviewDefinition(next, { created: (await plannedWeight(root, next.write_set ?? [])).created });
  const below = fields.includes("risk") ? riskBelowScope(next) : null;
  if (below) throw new Error(`WORK-UPDATE-RISK-BELOW-SCOPE: ${below}`);
  if (contract.length && blocking.length) throw invalid(blocking.join("; "));
  // Con `placement`, el árbol de destino ya se validó con la unit cambiada dentro (`movedUnit`).
  if (!placed && fields.some((name) => TREE_FIELDS.includes(name))) await assertTreeAdmits(root, initiativeId, next);
  if (fields.includes("depends_on")) await assertDependencies(root, { item, next, initiativeId });
  // Lo que la unit escribe, de quién depende o su decisión cambian: el punto caliente sigue atendido (F2, 22.8.0).
  if (["code_unit", "write_set", "depends_on", "structure_decision"].some((name) => fields.includes(name))) await assertHotspotsAddressed(root, next, destination);
  // Lo que escribe sigue fuera de lo que protege la arquitectura elegida (A4, 22.8.0).
  // Mientras la app espera su pregunta de arquitectura, lo que cae fuera de la propuesta se avisa (AQ2, 1.4.1).
  const advisory = ["code_unit", "write_set"].some((name) => fields.includes(name)) || fields.includes(PLACEMENT) ? await assertArchitectureAdmits(root, next, destination) : [];
  // Lo que la unit necesita y lo que necesitan de ella, en la initiative donde queda (N2, 19.0.0).
  if (fields.includes("depends_on") || fields.includes(PLACEMENT)) await assertNoCrossInitiativeWait(root, [{ id: next.id, initiative: destination, item: next }]);
  // Lo que cruza la unit con el resto de su plan, como en work:add (PL1, 1.5.0): sólo si cambia algo que lo decide.
  if (PLAN_FIELDS.some((name) => fields.includes(name))) {
    const signals = await unitPlanSignals(root, next, destination);
    assertPlanSignals(signals);
    advisory.push(...signalAdvisories(signals));
  }
  return advisory;
}

/** Una unit en curso o entregada ya pasó el control de dependencias al reclamarla. */
const PAST_THE_CLAIM = new Set(["IN_PROGRESS", ...DELIVERED_STATUSES]);

/**
 * El juicio de un `depends_on` nuevo (A2, 10.0.0; #85). Quitar dependencias
 * siempre se admite en una unit abierta; cada una que se añade tiene que
 * existir y no ser la propia unit, satisfacerse alguna vez (una unit cerrada
 * sin terminar no lo hace), no vivir en una fase posterior de la misma
 * initiative —`next` no abre una fase hasta cerrar la anterior, así que la unit
 * no se lanzaría nunca— y no retener una unit que ya pasó el control de
 * dependencias de su claim. Con la lista nueva, el grafo no tiene ciclos: el
 * mismo `detectCycles` que el índice, corrido antes de escribir.
 */
async function assertDependencies(root, { item, next, initiativeId }) {
  const added = next.depends_on.filter((id) => !(item.depends_on ?? []).includes(id));
  if (!added.length) return;
  const problems = [];
  const tree = (await readInitiativeTree(root, initiativeId))?.tree ?? null;
  const phaseOf = (id) => (tree ? locateUnitInTree(tree, id)?.phase ?? null : null);
  const own = phaseOf(item.id);
  const dependency = dependencyResolver(root);
  for (const id of added) {
    if (id === item.id) { problems.push(t`${id}: una unit no puede depender de sí misma`); continue; }
    const { status, satisfied, never } = await dependency(id, next);
    if (status === null) { problems.push(t`${id}: no existe la unit`); continue; }
    if (never) {
      problems.push(t`${id}: está ${status} y no se va a terminar; una dependencia suya no se satisface nunca`);
      continue;
    }
    // Una parte de otra máquina (S3, 22.0.0) no vive en ninguna fase de aquí: sólo cuenta el claim ya pasado.
    if (isPartRef(id)) {
      if (PAST_THE_CLAIM.has(item.status) && !satisfied) problems.push(t`${id}: la parte está ${status} y ${item.id} está ${item.status}; su claim ya pasó el control de dependencias`);
      continue;
    }
    const found = await getWorkItem(root, id);
    const theirs = found.initiative_id === initiativeId && !found.archived ? phaseOf(id) : null;
    if (own && theirs && nodeNumber(theirs) > nodeNumber(own)) {
      problems.push(t(p`${id}: vive en la fase ${theirs.id} y ${item.id} en la ${own.id}, anterior; next no abre ${theirs.id} hasta cerrar ${own.id}, `,
        "así que la unit no se lanzaría nunca. Mueve una de las dos de fase o deja la dependencia fuera"));
      continue;
    }
    if (PAST_THE_CLAIM.has(item.status) && !satisfied) {
      problems.push(t(p`${id}: está ${status} y ${item.id} está ${item.status}; su claim ya pasó el control de dependencias, `,
        "así que la dependencia no la retendría. Espera a que termine o deja la dependencia fuera"));
    }
  }
  if (!problems.length) {
    const entries = [...(await unitLocations(root)).values()].map((entry) => ({ id: entry.item.id, item: entry.item.id === next.id ? next : entry.item }));
    try { detectCycles(withDependencies(entries, await dependencyRefs(root)), await archivedStatuses(harnessPaths(root))); }
    catch (error) {
      if (!error.cycle) throw error;
      problems.push(t`${added.join(", ")}: cierra un ${error.message}`);
    }
  }
  if (problems.length) {
    const error = new Error(t`WORK-UPDATE-DEPENDENCY: ${problems.length} dependencia(s) que ${item.id} no admite; no se escribió nada:\n`
      + problems.map((entry) => `  - ${entry}`).join("\n"));
    error.errors = problems;
    throw error;
  }
}

/** La clave de `work:update` que cambia la ubicación: vive en el árbol, no en la unit. */
const PLACEMENT = "placement";
/** Lo que decide las señales de la revisión del plan. */
const PLAN_FIELDS = Object.freeze(["code_unit", "read_set", "write_set", "depends_on", "risk", "execution_profile", PLACEMENT]);

/** Dónde está la unit en un árbol, o null. */
const positionIn = (initiativeId, tree, id) => {
  const found = tree ? locateUnitInTree(tree, id) : null;
  return found ? { initiative: initiativeId, phase: found.phase.id, block: found.block.id } : null;
};

/**
 * La ubicación nueva (A3, 10.0.0), con la forma de `work:add --from`: por nivel,
 * el número de un nodo que existe o uno nuevo con lo que declara. Antes de
 * escribir nada se valida el árbol de destino con la unit cambiada dentro y, si
 * cambia de initiative, el de origen sin ella: hasta 10.0.0 `work:place`
 * escribía el de origen sin validarlo. Una referencia `<initiative>/U-000`
 * lleva su initiative dentro y no se mueve a otra (UNIT-PLACE-CROSS-INITIATIVE).
 */
async function movedUnit(root, { item, next, initiativeId, value, sessionId }) {
  const { errors, fail } = specErrors();
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(PLACEMENT, t("debe ser un objeto con initiative, phase y block"), null);
  const where = placementWhere(value, fail);
  reviewPlacementNodes(where, fail);
  if (errors.length) throw workAddSpecError(errors, PLACEMENT, "WORK-UPDATE-INVALID");
  const { initiativeId: destination, ...levels } = placementOptions(where);
  if (destination !== initiativeId && item.id.startsWith(`${initiativeId}/`)) {
    throw new Error(t(p`UNIT-PLACE-CROSS-INITIATIVE: ${item.id} pertenece a ${initiativeId} por su referencia y no se mueve a ${destination}; `,
      p`crea la unit en ${destination} con work:add`));
  }
  const placement = normalizePlacement(levels);
  const origin = await readInitiativeTree(root, initiativeId);
  const destinationTree = (await readInitiativeTree(root, destination))?.tree ?? await readArchivedTree(root, destination);
  let prepared = null;
  if (!destinationTree) {
    if (where.stream === undefined) throw new Error(t("STREAM-REQUIRED: una initiative nueva necesita placement.stream con id y título"));
    prepared = await prepareStream(root, where.stream, { sessionId });
    placement.stream = prepared.stream.id;
  } else if (where.stream !== undefined) {
    const id = typeof where.stream === "string" ? where.stream : where.stream?.id;
    if (id !== destinationTree.stream) throw new Error(t("STREAM-ASSIGN-REQUIRED: la initiative conserva su frente; usa nilo stream:assign"));
  }
  const before = positionIn(initiativeId, origin?.tree, item.id);
  if (destination !== initiativeId) {
    await assertInitiativeAvailable(root, destination);
    if (origin) {
      const [hold] = interfaceHolds(origin.tree, item.id);
      if (hold) throw new Error(t`UNIT-PLACE-INTERFACE: ${hold.detail} de la interfaz ${hold.id}, que vive en ${initiativeId}; ${hold.remedy}`);
      const left = structuredClone(origin.tree);
      removeUnitFromTree(left, item.id);
      const items = new Map([...(await unitLocations(root)).values()].filter((entry) => entry.initiative_id === initiativeId && entry.item.id !== item.id)
        .map((entry) => [entry.item.id, entry.item]));
      assertInitiativeTree(left, items);
    }
  }
  const preview = await previewInitiativeUnit(root, destination, next, placement);
  const after = positionIn(destination, preview.tree, item.id);
  return { destination, placement, origin, before, after, moved: differs(before, after), tree: preview.tree, prepared };
}

export async function updateWorkUnit({ project = ".", id, spec, reason, agentId, claimId, delegationId, planningContext, sessionId } = {}) {
  const root = await resolveProject(project);
  // La autoridad va primero, como en work:add: quien no puede planificar no sondea el estado de la unit.
  // Reubicar toca el árbol de destino; el de origen sólo pierde la unit, como en work:add.
  const destination = spec?.[PLACEMENT]?.initiative;
  const identity = { agentId, claimId, delegationId, planningContext, sessionId };
  const authority = await requirePlanningAuthority(root, { ...identity, unitId: id, touches: typeof destination === "string" ? [destination] : null });
  assertString(id, "id", { pattern: UNIT_REF });
  assertString(reason, "reason", { min: 12 });
  if (!spec || typeof spec !== "object" || Array.isArray(spec) || !Object.keys(spec).length) {
    throw invalid(t("--from debe ser un objeto JSON con los campos que cambian, p. ej. {\"risk\":\"high\"}"));
  }
  const paths = harnessPaths(root);
  // El turno del run va antes que `control` (TU1, 1.8.2).
  return withRunLock(root, id, () => withLock(paths.locks, "control", async () => {
    const { item, path, initiative_id: initiativeId } = await getWorkItem(root, id);
    // Lo que se cambia se juzga sobre lo que escribieron los comandos, no sobre una edición a mano.
    await assertStoreIntegrity(root, { initiatives: [initiativeId] });
    if (isClosed(item.status)) {
      throw new Error(t`WORK-UPDATE-CLOSED: ${id} está en ${item.status}; una unit cerrada no cambia. Lo que falte va en otra unit (nilo work:add --from FILE)`);
    }
    const claim = await liveClaimOf(root, id);
    if (claim && !MAY_HOLD_CLAIM.has(claim.role)) {
      throw new Error(t(p`WORK-UPDATE-CLAIM-LIVE: ${claim.owner} tiene el claim vivo de ${claim.role} sobre ${id}; su trabajo se `,
        p`juzgaría contra otra unit. Que lo suelte antes: nilo release --id ${id} --claim-id UUID --owner ${claim.owner}`));
    }
    const errors = fieldErrors(item, spec);
    if (errors.length) {
      const error = usageError(t`WORK-UPDATE-FIELD: ${errors.length} campo(s) que work:update no cambia en ${id}; no se escribió nada:\n`
        + errors.map((entry) => `  - ${entry}`).join("\n"));
      error.errors = errors;
      throw error;
    }
    const { patch, next, fields } = await updatedUnit(root, item, spec);
    const placed = Object.hasOwn(spec, PLACEMENT);
    const move = placed ? await movedUnit(root, { item, next, initiativeId, value: spec[PLACEMENT], sessionId }) : null;
    if (move?.moved) fields.push(PLACEMENT);
    if (move && move.destination !== initiativeId) await assertStoreIntegrity(root, { initiatives: [move.destination] });
    if (!fields.length) throw new Error(t`WORK-UPDATE-UNCHANGED: lo que trae el fichero es lo vigente de ${id}; no se escribió nada`);
    fields.sort();
    const run = item.kind === "code" ? await runOf(root, id) : null;
    const advisory = await assertClassRules(root, { item, next, fields, run, initiativeId, placed, destination: move?.destination ?? initiativeId });
    const valuesOf = (unit, position) => Object.fromEntries(fields.map((name) => [name, name === PLACEMENT ? position : unit[name] ?? null]));
    const previous = valuesOf(item, move?.before ?? null);
    const actor = planningActor(authority);
    const change = {
      fields, previous, from_sha256: sha256(previous), to_sha256: sha256(valuesOf(next, move?.after ?? null)),
      reason: reason.trim(), agent_id: actor.agent_id, delegation_id: actor.delegation_id, ...(actor.session_id ? { session_id: actor.session_id } : {}),
      changed_at: new Date().toISOString(),
      status_when_changed: item.status, run: run ? { run_id: run.run_id, state: run.state, round: run.round } : null,
    };
    // El run abierto audita el contrato con que se abrió: se cierra antes de escribir el nuevo, salvo
    // que sólo se amplíe el alcance, que no puede invalidar lo entregado (C1, 20.1.0).
    const contract = fields.some((name) => fieldClass(name) === "contract");
    const open = contract && run && !TERMINAL_RUN_STATES.has(run.state);
    const widened = open && scopeOnlyWidens(item, next, fields);
    if (widened) {
      const amended = await widenRunContract({ project: root, id, runId: run.run_id, actor: actor.agent_id,
        reason: t`alcance ampliado: ${change.reason}`, unit: next.code_unit, contractSha256: change.to_sha256 });
      change.run = { ...change.run, widened: true, state_after: amended.state };
    } else if (open) {
      await endRunByPlanning({ project: root, id, runId: run.run_id, actor: actor.agent_id, reason: t`contrato cambiado: ${change.reason}`,
        event: CONTRACT_AMEND_EVENT, contractSha256: change.to_sha256 });
    }
    // Se relee: cerrar el run mueve el estado de la unit.
    const current = (await getWorkItem(root, id)).item;
    const written = validateWorkItem({ ...current, ...patch, id, changes: [...(item.changes ?? []), change], updated_at: change.changed_at });
    const record = { event: "work-update", actor: actor.agent_id };
    if (move && move.destination !== initiativeId) {
      // Cambiar de initiative mueve el fichero: dos directorios con la misma unit no dirían dónde vive.
      const directory = await ensureInitiative(root, move.destination);
      const taken = new Set([...(await unitLocations(root)).values()].filter((entry) => entry.item.id !== id).map((entry) => entry.file.replace(/\.json$/, "")));
      await writeUnit(root, join(directory, unitFileName(id, taken)), written, record);
      await removeUnitFile(root, path, record);
      if (move.origin) {
        removeUnitFromTree(move.origin.tree, id);
        await writeTree(root, move.origin.path, move.origin.tree, record);
      }
    } else await writeUnit(root, path, written, record);
    if (move?.moved) {
      await registerInitiativeUnit(root, move.destination, written, move.placement, record);
      if (move.prepared?.created) await saveStreams(root, move.prepared.registry);
      const review = await reviewUnitPlacement(root, move.destination, id);
      if (!review.ok) throw new Error(`UNIT-PLACEMENT-FAILED: ${review.reason}`);
    }
    // Lo que un forbidden recorta del write se dice al cambiarlo, como en work:add (R2, 20.1.0).
    return { status: "updated", work_item_id: id, change, item: written, scope_notes: reviewDefinition(written).scope_notes,
      ...(advisory.length ? { advisory } : {}),
      ...(move?.moved ? { placement: move.after } : {}),
      next: contract && run && !widened ? `nilo next --session-id ${sessionId}` : null };
  }));
}

/**
 * ¿El cambio sólo amplía el alcance de una unit de código (C1, 20.1.0)? El
 * code_unit es idéntico salvo `scope`, que se amplía (`scopeWidens`), y los
 * demás campos del contrato que cambian son los que se derivan de él.
 */
function scopeOnlyWidens(item, next, fields) {
  if (item.kind !== "code" || !fields.includes("code_unit")) return false;
  const allowed = new Set(["code_unit", ...DERIVED_IN_CODE]);
  if (fields.some((name) => fieldClass(name) === "contract" && !allowed.has(name))) return false;
  const { scope: before, ...restBefore } = item.code_unit;
  const { scope: after, ...restAfter } = next.code_unit;
  return canonicalJson(restBefore) === canonicalJson(restAfter) && scopeWidens(before, after);
}
