import { harnessPaths, resolveProject } from "#core/paths";
import { p, t } from "#core/texts";
import { getWorkItem } from "#work/work-items";
import { readHarnessConfig } from "#install/install";
import { appendBlockEntry, commitsApart, openFollowUps, pendingDiagnosis, readBlockRecord } from "#work/block-record";
import { BLOCK_AUDIT_SCHEMA_VERSION, blockAuditState, blockAwaitsDiagnosis, separableUnits, unitsJudgedBy } from "#work/block-state";
import { auditValidationPlan, missingValidationFollowUp, preexistingFailureFollowUp } from "#quality/audit-validations";
import { parseBlockRef } from "#work/blocks";
import { readUnitCodeRun } from "#work/candidate";
import { candidateWritePaths, leftOutside, unitReservation } from "#work/reservations";
import { blockClaimUnits, claimBlock, releaseBlockClaim } from "#work/claims";
import { outputPlace } from "#work/command-outputs";
import { ORCHESTRATOR_ACTOR, requirePlanningAuthority } from "#work/planning-authority";
import { scmFor } from "#core/scm";
import { settleDelegation } from "#agents/delegation-store";
import { deployAfterPass } from "#execution/deploy";
import { closeStatusMemory, markStaleMemory } from "#knowledge/memory";
import { markStaleNotes, notesToCheck } from "#knowledge/notes";
import { deliveredPaths, uncommittedCandidatePaths } from "#quality/candidate-plan";
import { mountBlockTree, testedIn } from "#execution/block-tree";
import { unsavedNotice, unsavedOutside, withUnsaved } from "#execution/unsaved-files";
import { asSuiteEntry, runContainerChecks } from "#execution/container-check";
import { REPEATED_FAILURE_UNITS, captureCandidate, storeFailedCandidate, unreviewedFailures } from "#execution/failed-candidates";
import { openBlockFollowUps, preexistingCitations } from "#work/block-follow-ups";
import { declaredFailureClass } from "#execution/failure-taxonomy";
import { openDirectFindings } from "#governance/findings";
import { withArchitectureVerdicts } from "#execution/architecture-check";
import { keepClosedContracts, withInterfaceVerdicts } from "#execution/interface-checks";
import { dependencyRefs } from "#work/dependency-refs";
import { contractValidationId } from "#quality/quality-validations";
import { annotatePass, keepAcceptanceRun, assertCheckCoverage, assertFindingChecks, passBlockers, splitFindingChecks, withCommitRejection, assertDiagnosis, auditTarget, failedCommandDrift, judgeDelivery,
  normalizeCheckResults, recordJudgement, requireRoundActor, runAuditSuite, withSuiteFailures } from "#execution/code-run";

/**
 * El juicio de las entregas de un bloque (8.1.0, #84; por entrega desde VF2, 1.7.0).
 *
 * Un bloque agrupa units de código que sus developers trabajan en paralelo.
 * Cada entrega se juzga en cuanto está lo que ella usa (`blockAuditState`,
 * `judgeable`), sin esperar a sus hermanas: sus checks, su alcance y su
 * aceptación, en un árbol con lo suyo y sin lo que otras llevan a medias. La que
 * pasa se commitea y se cierra; la que falla vuelve a su developer, con su
 * presupuesto y su clase de fallo de siempre. Las que se juzgan a la vez van en
 * un solo árbol y, si alguna falla, las que no dependen de ella se vuelven a
 * probar sin ella: lo que se commitea es lo que se probó.
 *
 * Con la última entrega del bloque va la comprobación conjunta (`joint`): la
 * aceptación de las que ya se cerraron y las validaciones del proyecto que pide
 * el riesgo, una vez. Si algo de eso falla, ninguna unit recibe un FAIL ni gasta
 * ronda: el juicio queda BLOCKED con el bloque abierto y el debugger nombra al
 * culpable (`code:block:diagnose`), que se aplica en el siguiente juicio.
 *
 * Cada unit se juzga y se registra con `judgeDelivery` y `recordJudgement`:
 * aquí se decide cuáles van juntas, quién las juzga y qué se escribe en cada una.
 */

/** Un bloque cuya auditoría paró por la deriva de dependencias espera la instalación: auditarlo antes repetiría el bloqueo. */
function blockAwaitsInstall(ref, drift) {
  return new Error(t(p`BLOCK-AWAITS-INSTALL: lo instalado no es lo que fija el lockfile y el bloque ${ref} no se puede juzgar; `,
    p`instala con ${drift.map((entry) => entry.command).join(t(" y "))} y vuelve a auditar`));
}

/** Un bloque cuya prueba necesita algo sin guardar: juzgarlo antes daría lo mismo (JU1, 1.8.4). */
function blockAwaitsSave(ref, { command, why }) {
  return new Error(t`BLOCK-AWAITS-SAVE: el bloque ${ref} no se puede juzgar todavía: ${why} Guárdalo (${command}) o quítalo, y vuelve a juzgarlo`);
}

/** Las units de cada check: el fichero es una lista de checks, cada uno con la unit que juzga. */
function checksByUnit(checkResults, units) {
  if (!Array.isArray(checkResults)) {
    throw new Error(t("CODE-AUDIT-CHECKS-INCOMPLETE: --check-results es una lista de checks, cada uno con su unit: [{\"unit\": \"...\", \"check\": \"...\", ...}]"));
  }
  const groups = new Map(units.map((unit) => [unit, []]));
  const unknown = [];
  for (const entry of checkResults) {
    if (!groups.has(entry?.unit)) unknown.push(JSON.stringify(entry?.unit ?? null));
    else groups.get(entry.unit).push(entry);
  }
  if (unknown.length) {
    throw new Error(t(p`CODE-AUDIT-CHECKS-UNKNOWN-UNIT: ${[...new Set(unknown)].join(", ")} no es una unit que juzgue esta auditoría del bloque `,
      p`(${units.join(", ")}); cada check lleva la unit que juzga`));
  }
  return groups;
}

/** Un hallazgo de la auditoría del bloque: lo que reprobó, con la unit culpable. */
function findingOf(unit, failure) {
  return { unit, check: failure.check, expected: failure.expected, observed: failure.observed, recommendation: failure.recommendation };
}

/**
 * Lo que impide commitear a cualquier unit, que no es culpa de ninguna: sin
 * identidad de git no hay commit posible. Se comprueba en cada repo donde el
 * bloque va a commitear (`paths`, U3 de 16.0.0) antes de commitear nada; si
 * falla, no se registra nada y la auditoría se repite.
 */
async function assertCanCommit(root, block, paths) {
  const identity = await scmFor(root).canCommit(paths);
  if (!identity.ok) {
    throw new Error(t(p`BLOCK-COMMIT-FAILED: git no tiene identidad para commitear el bloque ${block} (${identity.detail}); `,
      p`no se registró ningún veredicto. Configura user.name y user.email y repite nilo code:block:audit --block ${block}`));
  }
}

/**
 * El orden de commit del bloque (12.3.0): cada unit detrás de las hermanas de
 * las que depende y, a igualdad, en el orden del árbol. Dentro de un bloque una
 * unit se construye sobre la entrega de su dependencia sin esperar su DONE, así
 * que en el orden del árbol un commit podía llevar código que usa lo que aún no
 * está en la historia. El grafo no tiene ciclos (`detectCycles`); si un almacén
 * editado a mano trajera uno, lo que queda sigue en el orden del árbol.
 */
function commitOrder(units, items) {
  const inBlock = new Set(units);
  const pending = [...units];
  const placed = [];
  while (pending.length) {
    const ready = pending.findIndex((unit) => (items.get(unit).depends_on ?? []).every((ref) => !inBlock.has(ref) || placed.includes(ref)));
    placed.push(pending.splice(Math.max(ready, 0), 1)[0]);
  }
  return placed;
}

/**
 * Un commit por unit (U2, 9.0.0) y por repo (U3, 16.0.0), en orden de
 * dependencias (`commitOrder`): lo que cubre su reserva y sigue sin commitear
 * (L2), con su objetivo en el mensaje; cada repo lo commitea con su identidad. Los developers no commitean (U1); si alguno lo hizo, lo suyo ya está
 * en HEAD y esa unit no hace commit. `--only` deja fuera lo que otra unit tenga
 * en el índice. Un commit que falla es el rechazo de un hook a esa unit: sus
 * rutas salen del índice, lo demás sigue, y su veredicto pasa a FAIL con la
 * salida del hook. Lo que depende de ella en el bloque no se commitea sin ella
 * (`behind`): espera, retenido, a juzgarse con su corrección (12.3.0).
 *
 * Dos units aprobadas juntas pueden haber entregado el mismo fichero: el commit de
 * la primera se lo lleva entero (NV1, 1.8.0). Lo de una unit que comparte rutas con
 * lo ya commiteado se vuelve a medir (`remeasure`) y, si no le queda nada, su
 * trabajo está en ese commit (`carried_by`): no es el rechazo de ningún hook.
 */
async function commitUnits(root, block, units, items, agentId, pending, remeasure) {
  const commits = new Map();
  const saved = new Map();
  for (const unit of commitOrder(units, items)) {
    const behind = (items.get(unit).depends_on ?? []).find((ref) => commits.get(ref)?.rejected || commits.get(ref)?.behind);
    if (behind) { commits.set(unit, { behind, paths: [] }); continue; }
    let paths = pending.get(unit);
    if (!paths.length) { commits.set(unit, { sha: null, paths: [] }); continue; }
    const carrier = paths.map((path) => saved.get(path)).filter(Boolean).at(-1);
    if (carrier) paths = await remeasure(unit);
    if (!paths.length) { commits.set(unit, { sha: null, paths: [], carried_by: carrier }); continue; }
    const { goal } = (await getWorkItem(root, unit)).item;
    const { sha, command, commits: repositories, repository, ...result } = await scmFor(root).commitPaths(paths,
      [`feat: ${goal}`, t`Unit ${unit} del bloque ${block}, aprobada por ${agentId}.`]);
    // Con varios repos, el commit de cada uno; si uno rechaza, lo de los anteriores ya está en su historia.
    if (result.exit_code === 0) {
      commits.set(unit, { sha, paths, ...(repositories ? { commits: repositories } : {}) });
      for (const path of paths) saved.set(path, { unit, sha });
    } else if (result.empty) {
      // Lo guardó otro entre la medida y el commit: está en la historia, que es lo que se pedía.
      commits.set(unit, { sha: null, paths: [], carried_by: { unit: null, sha: await scmFor(root).headId() } });
    } else commits.set(unit, { rejected: { id: "commit", category: "git", command, ...(repository ? { repository } : {}), ...result }, paths });
  }
  return commits;
}

/** El bloque con algo que juzgar: al menos una entrega a la que no le falta nada, y nada lo retiene. */
async function readyBlock(root, ref) {
  const state = await blockAuditState(root, ref);
  if (state.ready === "debug") throw blockAwaitsDiagnosis(state.block);
  if (state.ready === "install") throw blockAwaitsInstall(state.block, state.dependency_drift);
  if (state.ready === "save") throw blockAwaitsSave(state.block, state.unsaved);
  if (!state.ready) {
    const waiting = state.units.map((entry) => (entry.phase === "working" ? `${entry.unit} (${entry.run_state ?? t("sin run")})`
      : t`${entry.unit} (entregada, espera a ${(entry.waits_for ?? []).join(", ")})`));
    throw new Error(t`BLOCK-NOT-READY: ${state.block} no tiene ninguna entrega que juzgar todavía; ${waiting.length ? t`falta: ${waiting.join(", ")}` : t("todo está juzgado")}`);
  }
  return state;
}

/** Las units que juzga un auditor: las que tomó con su claim o, sin él, las que tomaría. */
async function auditedUnits(root, state, claimId = null) {
  const claimed = await blockClaimUnits(root, state.block, { claimId, role: "auditor" });
  return claimed.length ? claimed : unitsJudgedBy(state, "auditor");
}

/**
 * La plantilla de `--check-results` del bloque (EF2, 1.3.0): cada check de la
 * aceptación de cada unit que juzga el auditor, escrito exactamente como la
 * auditoría lo exige (`assertCheckCoverage`), y cada DIRECT-CANDIDATE abierto
 * que hay que verificar (`assertFindingChecks`). La lista sale de los mismos
 * datos que valida `auditBlock`, no de una copia. El veredicto y la evidencia
 * van vacíos: una plantilla sin rellenar se rechaza como vaga, nunca pasa.
 */
export async function blockCheckTemplate({ project = ".", block: ref, claimId = null } = {}) {
  const root = await resolveProject(project);
  const state = await readyBlock(root, ref);
  const units = await auditedUnits(root, state, claimId);
  const checkResults = [];
  for (const unit of units) {
    const run = await readUnitCodeRun(root, unit);
    for (const check of run.unit.acceptance.checks) {
      checkResults.push({ unit, check, status: "", expected: "", observed: "", evidence: "", constraint: "", recommendation: "" });
    }
    for (const finding of await openDirectFindings(root, unit)) checkResults.push({ unit, finding, status: "", observed: "", evidence: "" });
  }
  return { schema_version: "1.0.0", block: state.block, units, check_results: checkResults,
    fill: t("status es PASS o FAIL; un PASS se sostiene con observed y evidence reales; un FAIL, además, con expected, constraint y recommendation. ",
      "No cambies unit, check ni finding: la auditoría los compara por igualdad exacta. Pasa la lista (check_results) con --check-results") };
}

/**
 * `nilo code:block:audit`: el auditor juzga las entregas que tomó (`claim
 * --block`, con su delegación). Nada se escribe hasta tener el veredicto de
 * todas ellas. Primero commitea las que pasan y después registra su PASS, que
 * las lleva a DONE: un commit que falla no deja units cerradas sin su commit.
 */
export async function auditBlock({ project = ".", block: ref, agentId, claimId, delegationId, model = null, checkResults, runCommand } = {}) {
  const { root, state, units, runs, groups } = await prepareAudit({ project, block: ref, agentId, claimId, delegationId, checkResults });
  const result = await closeUnits({ root, state, units, runs, runCommand, checksOf: (unit) => groups.get(unit),
    judge: { agentId, claimId, delegationId, model, role: "auditor", sessionId: null } });
  // Un BLOCKED no juzgó nada: el mismo auditor repite cuando se resuelva lo que lo impidió.
  if (result.verdict !== "BLOCKED") await settleDelegation(root, delegationId, { evidence: [`code:block:audit ${state.block} ${result.verdict}`] });
  return result;
}

/**
 * Lo que la auditoría comprueba antes de ejecutar nada, sin escribir: el bloque
 * listo, el auditor con su claim y su delegación en cada unit y los checks de
 * todas. Lo usa también quien la lanza desacoplada (BL2, 1.3.0): un error se
 * dice al pedirla, no minutos después.
 */
export async function prepareAudit({ project = ".", block: ref, agentId, claimId, delegationId, checkResults } = {}) {
  if (typeof agentId !== "string" || !agentId.trim()) throw new Error(t("CODE-AUDIT-CHECKS-INCOMPLETE: falta agent_id del auditor"));
  const root = await resolveProject(project);
  const state = await readyBlock(root, ref);
  // Las que tomó: una entrega que llegó después de su claim es otro encargo.
  const units = await auditedUnits(root, state, claimId);
  const moved = units.filter((unit) => !state.awaiting.includes(unit));
  if (moved.length) throw new Error(t`BLOCK-NOT-READY: ${moved.join(", ")} ya no espera juicio en ${state.block}; suelta el claim y vuelve a tomar lo que espera`);
  const paths = harnessPaths(root);
  const runs = new Map();
  for (const unit of units) {
    const { item } = await getWorkItem(root, unit);
    // El auditor del bloque, con su claim de bloque y la delegación del bloque, en cada unit.
    await requireRoundActor(paths, { unitId: unit, agentId, role: "auditor", claimId, delegationId, assignedRole: item.assigned_role, claimRole: "auditor", block: state.block });
    runs.set(unit, { item, run: await readUnitCodeRun(root, unit) });
  }
  // Los checks de todas las units se validan antes de ejecutar ninguna aceptación:
  // un check mal escrito no puede costar la suite de las demás.
  const groups = checksByUnit(checkResults, units);
  const problems = [];
  for (const unit of units) {
    try {
      const { checks, findings } = splitFindingChecks(groups.get(unit));
      assertCheckCoverage(runs.get(unit).run.unit.acceptance.checks, checks);
      normalizeCheckResults(checks);
      declaredFailureClass(checks);
      await assertFindingChecks(root, unit, findings);
    } catch (error) { problems.push(`${unit}: ${error.message}`); }
  }
  if (problems.length) throw new Error(t`CODE-AUDIT-CHECKS-INCOMPLETE: los checks del bloque ${state.block} no se sostienen; no se ejecutó nada:\n${problems.map((entry) => `  - ${entry}`).join("\n")}`);
  return { root, state, units, runs, groups };
}

/**
 * `nilo code:block:accept` (A1, 20.0.0): la sesión del orchestrator cierra las
 * entregas del bloque que no exigen auditor con su aceptación, por el mismo
 * camino que la auditoría: el veredicto, los commits, el cierre y el despliegue
 * son los mismos; cambia que cada check lo juzga la ejecución real y no un
 * agente aparte. Las toma como orchestrator para correr la aceptación con su
 * claim, y las suelta si algo para antes del cierre.
 */
export async function acceptBlock({ project = ".", block: ref, sessionId, runCommand, onClaimed = null } = {}) {
  const { root, session, state } = await prepareAccept({ project, block: ref, sessionId });
  const judge = { agentId: ORCHESTRATOR_ACTOR, claimId: null, delegationId: null, model: null, role: "orchestrator", sessionId: session.session_id };
  // Todo se cerró por separado y falta comprobarlo junto: no hay unit que tomar.
  if (state.ready === "joint") return closeUnits({ root, state, units: [], runs: new Map(), runCommand, checksOf: () => null, judge });
  const claim = await claimBlock({ project: root, block: state.block, owner: ORCHESTRATOR_ACTOR, role: "orchestrator" });
  // El run que la corre desacoplada (BL2, 1.3.0) guarda el claim: si muere, quien lo detecta lo suelta.
  if (onClaimed) await onClaimed(claim);
  try {
    // El estado, con lo tomado: entre la comprobación y el claim pudo llegar otra entrega.
    const current = await blockAuditState(root, state.block);
    const runs = new Map();
    for (const unit of claim.work_item_ids) {
      const { item } = await getWorkItem(root, unit);
      runs.set(unit, { item, run: await readUnitCodeRun(root, unit) });
    }
    return await closeUnits({ root, state: current, units: claim.work_item_ids, runs, runCommand, checksOf: () => null, judge: { ...judge, claimId: claim.claim_id } });
  } catch (error) {
    // Lo que para el cierre antes de escribir nada (p. ej. sin identidad de git) no deja el bloque tomado.
    await releaseBlockClaim({ project: root, block: state.block, claimId: claim.claim_id, owner: ORCHESTRATOR_ACTOR, via: "code:block:accept" });
    throw error;
  }
}

/** Lo que la aceptación comprueba antes de tomar nada, sin escribir (BL2, 1.3.0): la sesión y que haya entregas que no exigen auditor. */
export async function prepareAccept({ project = ".", block: ref, sessionId } = {}) {
  const root = await resolveProject(project);
  const { session } = await requirePlanningAuthority(root, { sessionId });
  const state = await readyBlock(root, ref);
  if (state.ready !== "joint" && !state.judgeable.acceptance.length) {
    const audited = state.judgeable.auditor.map((unit) => `${unit} (${state.units.find((entry) => entry.unit === unit).risk})`);
    throw new Error(t(p`BLOCK-NEEDS-AUDITOR: lo entregado de ${state.block} es de riesgo alto (${audited.join(", ")}) y lo juzga un auditor: `,
      p`nilo delegation:add --session-id ${session.session_id} --block ${state.block} --role auditor --agent-id ID --objective TEXT`));
  }
  return { root, session, state };
}

/** Lo que se comprueba antes de correr la prueba de lo que espera auditor, sin escribir. */
export async function prepareCheck({ project = ".", block: ref, sessionId } = {}) {
  const root = await resolveProject(project);
  const { session } = await requirePlanningAuthority(root, { sessionId });
  const state = await readyBlock(root, ref);
  if (!state.judgeable.auditor.length) throw new Error(t`BLOCK-NOT-READY: ${state.block} no tiene ninguna entrega de riesgo alto que probar`);
  return { root, session, state };
}

/**
 * La aceptación de lo que va a juzgar un auditor, antes de llamarlo (JU2, 1.8.4). Hasta 1.8.3 corría cuando él ya había
 * escrito su veredicto, y en su proceso no tiene cómo correrla: aprobaba leyendo. Un verde no aprueba nada: queda en la
 * entrega para el auditor, y su juicio lo usa si lo que se prueba es lo mismo. Un rojo de la entrega la devuelve a su rol
 * sin gastar un auditor; lo que no es de ella para como en cualquier juicio, o le llega a él con el resultado.
 */
export async function checkBlock({ project = ".", block: ref, sessionId, runCommand, onClaimed = null } = {}) {
  const { root, session, state } = await prepareCheck({ project, block: ref, sessionId });
  const claim = await claimBlock({ project: root, block: state.block, owner: ORCHESTRATOR_ACTOR, role: "orchestrator", testing: true });
  if (onClaimed) await onClaimed(claim);
  const units = claim.work_item_ids;
  const judge = { agentId: ORCHESTRATOR_ACTOR, claimId: claim.claim_id, delegationId: null, model: null, role: "orchestrator", sessionId: session.session_id };
  const release = () => releaseBlockClaim({ project: root, block: state.block, claimId: claim.claim_id, owner: ORCHESTRATOR_ACTOR, via: "code:block:check" });
  try {
    const runs = new Map();
    for (const unit of units) runs.set(unit, { item: (await getWorkItem(root, unit)).item, run: await readUnitCodeRun(root, unit) });
    const tree = await mountBlockTree(root, { block: state.block, units: units.map((unit) => ({ unit, run: runs.get(unit).run })) });
    const judged = [];
    let captured;
    let tested;
    try {
      captured = await captureCandidate(tree.path, tree.changes).catch((error) => ({ error: error.message }));
      tested = await testedIn(tree);
      for (const unit of units) {
        judged.push({ unit, closing: false, judgement: await judgeDelivery({ root, id: unit, document: runs.get(unit).run, agentId: judge.agentId, claimId: judge.claimId,
          checkResults: null, runCommand, tree: tree.path, changes: tree.changes, beforeAuditor: true }) });
      }
    } finally { await tree.release(); }
    const stopped = await stoppedBySetup({ root, state, units, judge, judged });
    if (stopped) return stopped;
    const failed = judged.filter((entry) => entry.judgement.result === "FAIL");
    for (const { unit, judgement } of judged) if (judgement.result !== "FAIL") await keepAcceptanceRun({ project: root, id: unit, judgement, tested });
    if (failed.length) {
      const failedCandidate = await keepFailedCandidate({ root, block: state.block, base: tree.base, captured, judged: failed, runs });
      return await recordUnits({ root, state, units: failed.map((entry) => entry.unit), runs, judge, judged: failed, joint: false, suite: [], followUps: [], diagnosis: null, failedCandidate });
    }
    await release();
    return { schema_version: BLOCK_AUDIT_SCHEMA_VERSION, block: state.block, verdict: null, tested: units, next: t("su auditor recibe el resultado de la prueba y juzga") };
  } catch (error) {
    await release();
    throw error;
  }
}

/** El resultado del juicio que paró por el entorno y no por la entrega, o null: algo sin guardar que la prueba necesita, o la deriva de dependencias. */
async function stoppedBySetup({ root, state, units, judge, judged }) {
  const unsaved = [...new Set(judged.flatMap((entry) => entry.judgement.unsaved))];
  if (unsaved.length) return blockedByUnsaved({ root, state, units, judge, unsaved, suite: [] });
  // Lo instalado no es lo del lockfile y una aceptación falló: el árbol no es
  // reproducible y ninguna unit es culpable hasta instalar (H3, 9.0.0).
  const drift = failedCommandDrift(judged.flatMap((entry) => entry.judgement.commands));
  return drift.length ? blockedByDependencies({ root, state, units, judge, drift, suite: [] }) : null;
}

/**
 * ¿Va con este juicio la comprobación conjunta? Sí con la última entrega del
 * bloque, y cuando se aplica el diagnóstico de una que falló, si señala a una de
 * estas units o a ninguna del bloque.
 */
function closesTogether(state, units, diagnosis) {
  if (state.units.every((entry) => units.includes(entry.unit))) return true;
  return Boolean(diagnosis) && (diagnosis.culprit === "preexisting" || units.includes(diagnosis.culprit));
}

/** Las de `units` atadas a una que no pasó: dependen de ella o comparten sus ficheros, aunque sea a través de otra. */
function tiedTo(state, units, failed) {
  const free = new Set(separableUnits(state, units.filter((unit) => !failed.includes(unit))));
  return units.filter((unit) => !failed.includes(unit) && !free.has(unit));
}

/**
 * Juzga y cierra `units`: lo común de la auditoría y de la aceptación. `judge`
 * es quien firma (el auditor o la sesión) y `checksOf(unit)` los checks que
 * declaró el auditor, o `null` si los juzga la aceptación.
 *
 * Una que no pasa aparta a las que están atadas a ella, y las demás se vuelven a
 * probar sin ninguna de ellas: su veredicto vale para lo que se va a commitear.
 */
async function closeUnits({ root, state, units, runs, judge, checksOf, runCommand }) {
  const settled = [];
  const passes = [];
  let failedCandidate = null;
  for (let pending = units; ;) {
    // La aceptación y la suite corren en el árbol del bloque, sin lo que otras
    // units llevan a medias (S1, 20.1.0); se quita al terminar de juzgar.
    const tree = await mountBlockTree(root, { block: state.block, units: pending.map((unit) => ({ unit, run: runs.get(unit).run })), commands: await closedCommands(root, state) });
    let captured;
    let pass;
    try {
      captured = await captureCandidate(tree.path, tree.changes).catch((error) => ({ error: error.message }));
      pass = await judgeUnits({ root, state, units: pending, runs, judge, checksOf, runCommand, tree: tree.path, changes: tree.changes, tested: await testedIn(tree) });
    } finally { await tree.release(); }
    if (pass.result) return pass.result;
    passes.push(pass);
    const failed = pass.judged.filter((entry) => entry.judgement.result !== "PASS").map((entry) => entry.unit);
    if (!failed.length) { settled.push(...pass.judged.map((entry) => ({ ...entry, closing: true }))); break; }
    failedCandidate ??= await keepFailedCandidate({ root, block: state.block, base: tree.base, captured, judged: pass.judged, runs });
    const tied = tiedTo(state, pending, failed);
    settled.push(...pass.judged.filter((entry) => failed.includes(entry.unit) || tied.includes(entry.unit)));
    pending = pending.filter((unit) => !failed.includes(unit) && !tied.includes(unit));
    if (!pending.length) break;
  }
  const judged = units.map((unit) => settled.find((entry) => entry.unit === unit));
  const every = (field) => passes.flatMap((pass) => pass[field]);
  return recordUnits({ root, state, units, runs, judge, judged, joint: passes.some((pass) => pass.joint), suite: every("suite"), followUps: every("followUps"),
    diagnosis: passes.find((pass) => pass.diagnosis)?.diagnosis ?? null, skipped: every("skipped"), architectureChecks: every("architectureChecks"), interfaceChecks: every("interfaceChecks"), failedCandidate });
}

/**
 * Lo que reprobó, guardado antes de que el developer lo corrija (RF1, 1.6.1).
 * Guardarlo no decide nada: si no se puede, el veredicto sale igual y el registro
 * del bloque dice por qué falta.
 */
async function keepFailedCandidate({ root, block, base, captured, judged, runs }) {
  const failed = judged.filter((entry) => entry.judgement.result === "FAIL");
  if (!failed.length) return null;
  if (captured.error) return { error: captured.error };
  try {
    const { id } = await storeFailedCandidate(root, { block, base, captured, units: failed.map(({ unit, judgement }) => ({ unit,
      run_id: runs.get(unit).run.run_id, round: runs.get(unit).run.round, causes: judgement.classification?.causes ?? [], paths: deliveredPaths(runs.get(unit).run),
      failures: judgement.failures.map(({ check, cause, expected, observed, evidence }) => ({ check, cause, expected, observed, evidence })) })) });
    return { id };
  } catch (error) { return { error: error.message }; }
}

/** La aceptación de cada unit que ya se cerró en el bloque, como una validación más, salvo la que este juicio ya corrió. */
async function closedAcceptances(root, state, judged) {
  const ran = new Set(judged.map((entry) => entry.judgement.commands[0]?.command).filter(Boolean));
  const validations = [];
  for (const unit of state.judged) {
    const { item } = await getWorkItem(root, unit);
    const command = item.code_unit?.acceptance?.test_command;
    if (!command || ran.has(command)) continue;
    // La que se cerró con un fallo previo del proyecto ya tiene su seguimiento: volver a verlo no dice nada del bloque.
    if (auditTarget(await readUnitCodeRun(root, unit)).entry?.audit?.acceptance_comparison?.status === "PREEXISTENTE") continue;
    ran.add(command);
    validations.push({ id: `acceptance:${unit}`, category: "acceptance", command, cwd: ".", units: [unit] });
  }
  return validations;
}

/** Las aceptaciones de las units ya cerradas del bloque: la comprobación conjunta las vuelve a correr en su copia. */
async function closedCommands(root, state) {
  return (await Promise.all(state.judged.map(async (unit) => (await getWorkItem(root, unit)).item.code_unit?.acceptance?.test_command))).filter(Boolean);
}

/** Lo que falta guardar para que pase lo que falló de la suite, si es eso (JU1, 1.8.4); vacío si no lo explica. */
async function suiteNeedsUnsaved({ root, state, units, judge, runs, validations, failed, changes, runCommand }) {
  const again = validations.filter((entry) => failed.some((result) => result.id === entry.id));
  const unsaved = again.length === failed.length ? await unsavedOutside(root) : [];
  if (!unsaved.length) return [];
  const commands = [...units.map((unit) => runs.get(unit).run.unit.acceptance.test_command), ...await closedCommands(root, state)];
  const results = await withUnsaved(root, { changes, unsaved, commands }, (tree) => runAuditSuite({ root, unitId: units[0] ?? state.judged[0], validations: again,
    runCommand, claimId: judge.claimId, owner: judge.agentId, tree }));
  return results.every((entry) => entry.exit_code === 0) ? unsaved : [];
}

/** Lo que entregó cada unit cerrada del bloque: decide qué validaciones comprueban algo que el bloque cambió. */
async function closedDeliveries(root, state) {
  return (await Promise.all(state.judged.map((unit) => readUnitCodeRun(root, unit)))).flatMap(deliveredPaths);
}

/** Los veredictos de cada unit y la comprobación conjunta, en el árbol del bloque; o `result` si para antes de juzgar. */
async function judgeUnits({ root, state, units, runs, judge, checksOf, runCommand, tree, changes, tested }) {
  const { agentId, claimId, model } = judge;
  const judged = [];
  for (const unit of units) {
    const { run } = runs.get(unit);
    judged.push({ unit, judgement: await judgeDelivery({ root, id: unit, document: run, agentId, claimId, checkResults: checksOf(unit),
      runCommand, tree, changes, tested }) });
  }
  const stopped = await stoppedBySetup({ root, state, units, judge, judged });
  if (stopped) return { result: stopped };
  // La arquitectura que eligió el propietario, en cada bloque que toca su app (A4, 22.8.0): una violación nueva reprueba sea cual sea el riesgo.
  const architectural = await withArchitectureVerdicts({ root, units, runs, judged, tree, runCommand, claimId, owner: agentId });
  judged.splice(0, judged.length, ...architectural.judged);
  // Los dos lados reales de cada interfaz con prueba, en cuanto están los dos (CT2, 1.8.0).
  const joined = await withInterfaceVerdicts({ root, block: state.block, units, runs, judged, tree, runCommand, claimId, owner: agentId });
  judged.splice(0, judged.length, ...joined.judged);
  // La comprobación conjunta, una vez por bloque y sólo con todas en PASS: una
  // entrega que ya falla no la gasta, y su culpable no es ambiguo.
  const pending = pendingDiagnosis(await readBlockRecord(root, state.block));
  const joint = closesTogether(state, units, pending);
  const diagnosis = joint ? pending : null;
  // Sólo lo que comprueba algo que el bloque cambió (BL1, 1.3.0); lo omitido queda en el registro del bloque con su motivo.
  const items = [...units.map((unit) => runs.get(unit).item), ...await Promise.all(state.judged.map(async (unit) => (await getWorkItem(root, unit)).item))];
  const plan = joint ? await auditValidationPlan(root, await readHarnessConfig(root), items,
    { paths: [...units.flatMap((unit) => deliveredPaths(runs.get(unit).run)), ...await closedDeliveries(root, state)] })
    : { validations: [], containers: [], skipped: [], missing: [] };
  const followUps = plan.missing.map(missingValidationFollowUp);
  for (const { unit, judgement } of judged) {
    if (judgement.acceptanceComparison?.status !== "PREEXISTENTE" || runs.get(unit).run.unit.intent === "refactor") continue;
    followUps.push(preexistingFailureFollowUp({ id: `acceptance:${unit}`, category: "acceptance",
      command: runs.get(unit).run.unit.acceptance.test_command,
      evidence: { ...judgement.acceptanceComparison, commands: judgement.commands } }, [unit],
    { cause: t("Nilo ejecutó el comando dos veces en el candidato y una en la base: las tres fallaron") }));
  }
  let suite = [];
  // La que acaba de correr por su interfaz no corre dos veces.
  const already = new Set(joined.checks.map((entry) => contractValidationId(entry.initiative, entry.interface)));
  const validations = joint ? [...await closedAcceptances(root, state, judged), ...plan.validations.filter((entry) => !already.has(entry.id))] : [];
  if (judged.every((entry) => entry.judgement.result === "PASS") && validations.length + plan.containers.length) {
    suite = await runAuditSuite({ root, unitId: units[0] ?? state.judged[0], validations, runCommand, claimId, owner: agentId, tree });
    // El contenedor es lo más lento: sólo si lo demás pasa, o si lo que falla ya se sabe que no es de este bloque.
    if (diagnosis?.culprit === "preexisting" || suite.every((entry) => entry.exit_code === 0)) {
      const checked = await runContainerChecks(root, { checks: plan.containers, mount: ({ inside }) => mountBlockTree(root, { block: state.block, units: units.map((unit) => ({ unit, run: runs.get(unit).run })), environment: false, inside }) });
      suite.push(...checked.filter((entry) => entry.result.status !== "UNCHECKED").map(asSuiteEntry));
      plan.skipped.push(...checked.filter((entry) => entry.result.status === "UNCHECKED").map(({ id, container, result }) => ({ id, scope: container.context ?? ".", reason: t`no se pudo comprobar: ${result.why}` })));
    }
    const failed = suite.filter((entry) => entry.exit_code !== 0);
    const suiteDrift = failedCommandDrift(failed);
    const missing = failed.length && !suiteDrift.length && !diagnosis ? await suiteNeedsUnsaved({ root, state, units, judge, runs, validations, failed, changes, runCommand }) : [];
    if (missing.length) return { result: await blockedByUnsaved({ root, state, units, judge, unsaved: missing, suite }) };
    if (suiteDrift.length) return { result: await blockedByDependencies({ root, state, units, judge, drift: suiteDrift, suite, architectureChecks: architectural.checks }) };
    // Sin ninguna abierta no hay culpable que nombrar ni a quién devolverlo: lo encauza la sesión en otra unit.
    if (failed.length && !units.length) return { result: await jointFailure({ root, state, judge, suite, failed }) };
    if (failed.length && !diagnosis) return { result: await blockedBySuite({ root, state, units, judge, suite, followUps, architectureChecks: architectural.checks }) };
    if (failed.length && diagnosis.culprit === "preexisting") {
      // Un diagnóstico citado (S2, 20.1.0) ya tiene su seguimiento abierto en el bloque citado: no se abre otro.
      const cited = new Set(diagnosis.cited?.validations ?? []);
      followUps.push(...failed.filter((entry) => !cited.has(entry.id)).map((entry) => preexistingFailureFollowUp(entry, units, diagnosis)));
    } else if (failed.length) {
      const target = judged.find((entry) => entry.unit === diagnosis.culprit);
      target.judgement = withSuiteFailures(runs.get(target.unit).run, target.judgement, failed,
        t`diagnóstico del debugger ${diagnosis.agent_id}: ${diagnosis.diagnosis.proposed_change}`);
    }
  }
  return { judged, joint, suite, followUps, diagnosis, skipped: plan.skipped, architectureChecks: architectural.checks, interfaceChecks: joined.checks };
}

/**
 * El seguimiento que pide mirar si los defectos que sólo ve el auditor se
 * repiten (RF2, 1.6.1): uno en el proyecto, cuando se juntan suficientes units
 * sin revisar. Va aparte del bloque: no retiene ninguna unit.
 */
async function repeatedFailures(root) {
  const pending = await unreviewedFailures(root);
  const units = [...new Set(pending.map((entry) => entry.unit.unit))];
  if (units.length < REPEATED_FAILURE_UNITS || (await openBlockFollowUps(root)).some((entry) => entry.kind === "repeated-failures")) return [];
  return [{ kind: "repeated-failures", units, failures: pending.map((entry) => entry.failure),
    detail: t`${units.length} units reprobaron por defectos que ningún comando detectó: puede haber uno que se repite` }];
}

/** Con los veredictos: los commits, el registro de cada unit y del bloque, el despliegue y la memoria. */
async function recordUnits({ root, state, units, runs, judge, judged, joint, suite, followUps, diagnosis, skipped = [], architectureChecks = [], interfaceChecks = [], failedCandidate = null }) {
  const omitted = skipped.map(({ id, scope, reason }) => ({ id, scope, reason }));
  const { agentId, claimId, delegationId, model } = judge;
  // Un PASS se retiene sólo si está atado a una hermana que no pasó (`tiedTo`) o si se rechaza el commit
  // de una dependencia suya del bloque (`commitUnits`).
  const closing = judged.filter((entry) => entry.closing).map((entry) => entry.unit);
  // Lo que impida cerrar una unit se sabe antes de commitear: o se cierran todas las que pasan o no se escribe nada.
  const blockers = [];
  for (const { unit, judgement } of judged.filter((entry) => entry.closing)) {
    blockers.push(...await passBlockers(root, runs.get(unit).item, judgement.verifiedFindings.map((entry) => entry.finding)));
  }
  if (blockers.length) throw new Error(t`BLOCK-NOT-CLOSABLE: ${blockers.map((entry) => entry.message).join(" ")} No se commiteó ni se escribió nada.`);
  // Lo de cada unit que sigue sin commitear, medido una vez: dice en qué repos se commitea.
  const pending = new Map();
  const uncommitted = (unit) => uncommittedCandidatePaths(root, unit, runs.get(unit).run);
  for (const unit of closing) pending.set(unit, await uncommitted(unit));
  if (closing.length) await assertCanCommit(root, state.block, [...pending.values()].flat());
  const refs = await dependencyRefs(root, { initiatives: [parseBlockRef(state.block).initiative_id] });
  const commits = await commitUnits(root, state.block, closing, new Map(closing.map((unit) => [unit, { ...runs.get(unit).item, depends_on: refs(runs.get(unit).item) }])), agentId, pending, uncommitted);
  // Lo que sigue sin commitear en la reserva de cada una, antes de que su cierre la suelte (FE1, 1.7.4).
  const leftOut = closing.length ? await leftOutside(root, await Promise.all(closing.map(async (unit) =>
    [unit, await unitReservation(root, unit, candidateWritePaths(runs.get(unit).run))]))) : new Map();
  // Un hook que rechaza el commit de una unit la reprueba a ella (U2, 9.0.0), y
  // retiene sin ronda lo que se construyó sobre ella en el bloque (12.3.0).
  for (const entry of judged) {
    const rejected = commits.get(entry.unit)?.rejected;
    if (rejected) entry.judgement = withCommitRejection(runs.get(entry.unit).run, entry.judgement, rejected);
  }
  const culprits = judged.filter((entry) => entry.judgement.result === "FAIL" || (entry.judgement.result === "BLOCKED"
    && entry.judgement.classification?.class !== "INESTABLE")).map((entry) => entry.unit);
  const unstable = judged.some((entry) => entry.judgement.classification?.class === "INESTABLE");
  const verdict = culprits.length ? "FAIL" : unstable ? "BLOCKED" : "PASS";
  const held = (unit) => !closing.includes(unit) || Boolean(commits.get(unit)?.behind);
  // Antes de escribir ningún cierre (CT2, 1.8.0): si algo se corta a medias, repetirlo deja la misma validación, no otra.
  const contracts = await keepClosedContracts(root, state.block, judged.filter(({ unit, judgement }) => judgement.result === "PASS" && !held(unit)).map((entry) => entry.unit));
  const recorded = [];
  for (const { unit, judgement } of judged) {
    const document = await recordJudgement({ project: root, id: unit, agentId, claimId, delegationId, model, judgement,
      block: { ref: state.block, verdict, culprits, hold: held(unit) }, role: judge.role, sessionId: judge.sessionId });
    const commit = commits.get(unit);
    if (commit?.sha) await annotatePass({ project: root, id: unit, recordedAt: auditTarget(document).entry?.audit?.recorded_at,
      annotation: { unit_commit: { sha: commit.sha, paths: commit.paths, ...(commit.commits ? { commits: commit.commits } : {}) } } });
    if (commit?.carried_by) await annotatePass({ project: root, id: unit, recordedAt: auditTarget(document).entry?.audit?.recorded_at,
      annotation: { unit_commit: { sha: commit.carried_by.sha, paths: [], carried_by: commit.carried_by.unit } } });
    recorded.push({ unit, result: judgement.result, state: document.state, round: document.round, max_rounds: document.max_rounds,
      ...(judgement.classification ? { class: judgement.classification.class, route: judgement.recovery?.route ?? null } : {}),
      ...(held(unit) && (judgement.result === "PASS" || judgement.classification?.class === "INESTABLE") ? { held: true } : {}),
      ...(judgement.acceptanceComparison ? { acceptance_comparison: judgement.acceptanceComparison } : {}),
      // Con su commit hecho, lo que quedó fuera de él se nombra: si falta algo que se publicó, se ve aquí.
      ...(judgement.result === "PASS" && !held(unit) && leftOut.get(unit)?.length ? { left_out: leftOut.get(unit) } : {}),
      findings: judgement.failures.map((failure) => findingOf(unit, failure)) });
  }
  const at = new Date().toISOString();
  const opened = await openFollowUps(root, state.block, [...followUps, ...(failedCandidate?.id ? await repeatedFailures(root) : [])]);
  // Con la comprobación conjunta en PASS, todo lo commiteado del bloque queda pendiente de desplegar, si el proyecto despliega (F3, 15.0.0).
  const shas = [...commits.values()].map((entry) => entry.sha).filter(Boolean);
  const deploy = verdict === "PASS" && joint
    ? await deployAfterPass(root, state.block, [...commitsApart(await readBlockRecord(root, state.block)), ...shas]) : null;
  // La memoria que cita lo commiteado y ya no dice lo que hay queda obsoleta (M3, 17.0.0).
  const committedPaths = [...commits.values()].filter((entry) => entry.sha).flatMap((entry) => entry.paths);
  const memoryStale = await markStaleMemory(root, committedPaths, at);
  // Y el estado de un trabajo que se acaba de cerrar sale del manual (ME7, 1.8.2).
  await closeStatusMemory(root, [...recorded.filter((entry) => entry.result === "PASS" && !entry.held).map((entry) => entry.unit), ...(verdict === "PASS" ? [state.block] : [])], at);
  // Y las notas abiertas que citan lo commiteado y ya no lo dicen quedan por comprobar (NT3, 1.4.0).
  const notesStale = await markStaleNotes(root, committedPaths, at);
  // Las notas abiertas que el bloque puede haber resuelto (NT2, 1.4.0): el agente las comprueba; las que citan sus units se resuelven solas.
  const toCheck = verdict === "PASS" && committedPaths.length
    ? await notesToCheck(root, { paths: committedPaths, units: units.map((unit) => ({ id: unit, goal: runs.get(unit).item.goal })) })
    : { notes: [] };
  const recordPath = await appendBlockEntry(root, state.block, { kind: "audit", at, auditor: agentId, model, verdict, culprits, joint, ...(deploy ? { deploy } : {}),
    ...(unstable ? { blocked_by: "instability" } : {}),
    ...(judge.role === "orchestrator" ? { judged_by: "acceptance", session_id: judge.sessionId } : {}),
    ...(memoryStale.length ? { memory_stale: memoryStale } : {}),
    ...(notesStale.length ? { notes_stale: notesStale } : {}),
    units: recorded.map(({ findings, ...entry }) => ({ ...entry, findings: findings.length })),
    findings: recorded.flatMap((entry) => entry.findings), suite: suiteSummary(suite),
    ...(architectureChecks.length ? { architecture_checks: architectureChecks } : {}),
    ...(interfaceChecks.length ? { interface_checks: interfaceChecks } : {}), ...(contracts.length ? { contracts } : {}),
    ...(omitted.length ? { validations_skipped: omitted } : {}),
    ...(failedCandidate ? { failed_candidate: failedCandidate } : {}),
    ...(diagnosis ? { diagnosis_applied: diagnosis.at } : {}), ...(opened.length ? { follow_ups: opened.map((entry) => entry.id) } : {}),
    ...(commits.size ? { commits: Object.fromEntries([...commits].filter(([, entry]) => entry.sha).map(([unit, entry]) => [unit, entry.sha])) } : {}) });
  // Las culpables vuelven a sus developers: el claim de quien juzga no las puede retener.
  // Las retenidas se vuelven a reclamar en el siguiente juicio. Las que pasaron llegaron
  // a DONE y `history` ya soltó su claim.
  if (verdict !== "PASS") await releaseBlockClaim({ project: root, block: state.block, claimId, owner: agentId, via: judge.role === "orchestrator" ? "code:block:accept" : "code:block:audit" });
  return { schema_version: BLOCK_AUDIT_SCHEMA_VERSION, block: state.block, verdict, culprits, joint, units: recorded,
    ...(unstable ? { blocked_by: "instability" } : {}),
    findings: recorded.flatMap((entry) => entry.findings), suite: suiteSummary(suite), follow_ups: opened, ...(deploy ? { deploy } : {}),
    ...(interfaceChecks.length ? { interface_checks: interfaceChecks } : {}), ...(contracts.length ? { contracts } : {}),
    ...(omitted.length ? { validations_skipped: omitted } : {}),
    ...(memoryStale.length ? { memory_stale: memoryStale } : {}),
    ...(notesStale.length ? { notes_stale: notesStale } : {}),
    ...(toCheck.notes.length ? { notes_to_check: toCheck.notes, notes_hint: toCheck.hint } : {}),
    ...(commits.size ? { commits: Object.fromEntries([...commits].filter(([, entry]) => entry.sha || entry.rejected || entry.carried_by)
      .map(([unit, entry]) => [unit, entry.sha ? { sha: entry.sha, paths: entry.paths, ...(entry.commits ? { commits: entry.commits } : {}) }
        : entry.carried_by ? { carried_by: entry.carried_by } : { rejected: true, paths: entry.paths }])) } : {}),
    record: recordPath, audited_at: at };
}

function suiteSummary(suite) {
  return suite.map(({ id, category, command, exit_code: exitCode, checked }) => ({ id, category, command, exit_code: exitCode, ...(checked ? { checked } : {}) }));
}

/** La suite, con la salida de lo que falló. */
const failedOutput = (suite) => suite.map(({ id, category, command, exit_code: exitCode, stdout, stderr, output_truncated: truncated, output_file: file }) => ({ id, category, command, exit_code: exitCode,
  ...(exitCode !== 0 ? { stdout, stderr, ...(truncated ? { output_truncated: truncated } : {}), ...(file ? { output_file: file } : {}) } : {}) }));

/**
 * El bloque ya está cerrado entero y, junto, algo falla: no queda ninguna unit a
 * la que devolvérselo. Queda un seguimiento abierto por cada validación, que la
 * sesión encauza en una unit nueva; nada se despliega.
 */
async function jointFailure({ root, state, judge, suite, failed }) {
  const at = new Date().toISOString();
  const opened = await openFollowUps(root, state.block, failed.map((entry) => ({ kind: "joint-failure", category: entry.category, validation: entry.id,
    units: state.judged, detail: t`la validación ${entry.id} (${entry.command}) falla con las units del bloque juntas, ya cerradas por separado` + outputPlace(entry) })));
  const record = await appendBlockEntry(root, state.block, { kind: "audit", at, auditor: judge.agentId, model: judge.model, verdict: "FAIL", culprits: [], joint: true,
    judged_by: "acceptance", session_id: judge.sessionId, units: [], findings: [], suite: failedOutput(suite), follow_ups: opened.map((entry) => entry.id) });
  return { schema_version: BLOCK_AUDIT_SCHEMA_VERSION, block: state.block, verdict: "FAIL", culprits: [], joint: true, units: [], findings: [],
    suite: suiteSummary(suite), follow_ups: opened, record, audited_at: at };
}

/**
 * La suite del proyecto falla con el bloque entero y nadie la ha diagnosticado:
 * nada se escribe en las units ni se gasta ronda. El registro guarda la salida,
 * el auditor suelta el bloque y `next` delega el debugger (H2, 9.0.0).
 */
async function blockedBySuite({ root, state, units, judge, suite, followUps, architectureChecks = [] }) {
  const { agentId, claimId, model } = judge;
  const at = new Date().toISOString();
  const opened = await openFollowUps(root, state.block, followUps);
  const recordPath = await appendBlockEntry(root, state.block, { kind: "audit", at, auditor: agentId, model, verdict: "BLOCKED", culprits: [], joint: true,
    units: units.map((unit) => ({ unit, result: "PASS", held: true })), findings: [], suite: failedOutput(suite),
    ...(architectureChecks.length ? { architecture_checks: architectureChecks } : {}),
    ...(opened.length ? { follow_ups: opened.map((entry) => entry.id) } : {}) });
  await releaseBlockClaim({ project: root, block: state.block, claimId, owner: agentId, via: "code:block:audit" });
  return { schema_version: BLOCK_AUDIT_SCHEMA_VERSION, block: state.block, verdict: "BLOCKED", culprits: [], joint: true,
    units: units.map((unit) => ({ unit, result: "PASS", held: true })), findings: [], suite: suiteSummary(suite), follow_ups: opened,
    next: t`el debugger nombra al culpable: nilo code:block:diagnose --block ${state.block}`, record: recordPath, audited_at: at };
}

/**
 * Un comando falló con lo instalado distinto del lockfile (H3, 9.0.0): nada se
 * escribe en las units, no se gasta ronda ni se llama al debugger. El registro
 * guarda la deriva, el auditor suelta el bloque y `next` da la instalación.
 */
async function blockedByDependencies({ root, state, units: held, judge, drift, suite, architectureChecks = [] }) {
  const { agentId, claimId, model } = judge;
  const at = new Date().toISOString();
  const units = held.map((unit) => ({ unit, held: true }));
  const recordPath = await appendBlockEntry(root, state.block, { kind: "audit", at, auditor: agentId, model, verdict: "BLOCKED",
    blocked_by: "dependencies", culprits: [], units, findings: [], suite: suiteSummary(suite), dependency_drift: drift,
    ...(architectureChecks.length ? { architecture_checks: architectureChecks } : {}) });
  await releaseBlockClaim({ project: root, block: state.block, claimId, owner: agentId, via: "code:block:audit" });
  return { schema_version: BLOCK_AUDIT_SCHEMA_VERSION, block: state.block, verdict: "BLOCKED", blocked_by: "dependencies", culprits: [],
    units, findings: [], suite: suiteSummary(suite), follow_ups: [], dependency_drift: drift,
    next: t`instala las dependencias (${drift.map((entry) => entry.command).join(t(" y "))}) y vuelve a auditar el bloque`, record: recordPath, audited_at: at };
}

/**
 * Una prueba falla sólo porque a la copia le falta algo que el proyecto tiene sin guardar (JU1, 1.8.4): no es de la tarea ni
 * un fallo antiguo. Nada se escribe en las units ni se gasta ronda; el registro lleva los ficheros y `next` dice qué hacer.
 */
async function blockedByUnsaved({ root, state, units: held, judge, unsaved, suite }) {
  const at = new Date().toISOString();
  const units = held.map((unit) => ({ unit, held: true }));
  const record = await appendBlockEntry(root, state.block, { kind: "audit", at, auditor: judge.agentId, model: judge.model, verdict: "BLOCKED",
    blocked_by: "unsaved", culprits: [], units, findings: [], suite: suiteSummary(suite), unsaved });
  if (judge.claimId) await releaseBlockClaim({ project: root, block: state.block, claimId: judge.claimId, owner: judge.agentId, via: "code:block:audit" });
  const { command, why } = unsavedNotice(root, unsaved);
  return { schema_version: BLOCK_AUDIT_SCHEMA_VERSION, block: state.block, verdict: "BLOCKED", blocked_by: "unsaved", culprits: [],
    units, findings: [], suite: suiteSummary(suite), follow_ups: [], unsaved, next: `${command}: ${why}`, record, audited_at: at };
}

/**
 * `nilo code:block:diagnose`: el debugger que tomó un bloque BLOCKED por la suite
 * (`claim --block` con su delegación) registra su diagnóstico y el culpable, una
 * unit del bloque o `preexisting` si la suite ya fallaba sin él. No escribe
 * veredictos: los aplica la siguiente auditoría del bloque, que sigue siendo del
 * auditor. Suelta el bloque al terminar.
 */
export async function diagnoseBlock({ project = ".", block: ref, agentId, claimId, delegationId, model = null, diagnosis, culprit, cite, sessionId } = {}) {
  const root = await resolveProject(project);
  if (cite !== undefined) return citePreexisting({ root, ref, cite, sessionId, agentId, diagnosis, culprit });
  const state = await blockAuditState(root, ref);
  if (state.ready !== "debug") {
    throw new Error(t`BLOCK-NOT-AWAITING-DIAGNOSIS: ${state.block} no espera diagnóstico; sólo se diagnostica un bloque cuya suite falló en su última auditoría`);
  }
  if (culprit !== "preexisting" && !state.awaiting.includes(culprit)) {
    throw new Error(t(p`BLOCK-DIAGNOSIS-CULPRIT-INVALID: --culprit es una unit que espera auditoría en ${state.block} (${state.awaiting.join(", ")}) `,
      "o preexisting si la suite ya fallaba sin el bloque"));
  }
  const value = assertDiagnosis(diagnosis);
  const paths = harnessPaths(root);
  for (const unit of state.awaiting) {
    const { item } = await getWorkItem(root, unit);
    await requireRoundActor(paths, { unitId: unit, agentId, role: "debugger", claimId, delegationId, assignedRole: item.assigned_role, claimRole: "debugger", block: state.block });
  }
  const at = new Date().toISOString();
  const recordPath = await appendBlockEntry(root, state.block, { kind: "diagnosis", at, agent_id: agentId, model, culprit, diagnosis: value });
  await releaseBlockClaim({ project: root, block: state.block, claimId, owner: agentId, via: "code:block:diagnose" });
  await settleDelegation(root, delegationId, { evidence: [`code:block:diagnose ${state.block} ${culprit}`] });
  return { schema_version: BLOCK_AUDIT_SCHEMA_VERSION, block: state.block, culprit, diagnosis: value, record: recordPath, diagnosed_at: at,
    next: t`el auditor vuelve a auditar el bloque: nilo code:block:audit --block ${state.block}` };
}

/**
 * `nilo code:block:diagnose --block B --cite C --session-id ID` (S2, 20.1.0): la
 * sesión cita el diagnóstico `preexisting` del bloque C, cuyo seguimiento sigue
 * abierto y cubre cada validación que falló en B, sin lanzar otro debugger.
 * Decide ella si es la misma falla (`next` le pone las dos salidas delante); si
 * no lo es, delega el debugger como siempre. El diagnóstico citado no abre otro
 * seguimiento: la falla es la misma y su seguimiento ya está abierto.
 */
async function citePreexisting({ root, ref, cite, sessionId, agentId, diagnosis, culprit }) {
  if (agentId !== undefined || diagnosis !== undefined || culprit !== undefined) {
    throw new Error(t("BLOCK-DIAGNOSIS-CITE-EXCLUSIVE: --cite trae el diagnóstico y el culpable (preexisting) del bloque citado y lo firma la ",
      "sesión con --session-id; sin --agent-id, --diagnosis ni --culprit"));
  }
  const { session } = await requirePlanningAuthority(root, { sessionId });
  const state = await blockAuditState(root, ref);
  if (state.ready !== "debug") {
    throw new Error(t`BLOCK-NOT-AWAITING-DIAGNOSIS: ${state.block} no espera diagnóstico; sólo se diagnostica un bloque cuya suite falló en su última auditoría`);
  }
  const { failures, candidates } = await preexistingCitations(root, state.block);
  const citation = candidates.find((entry) => entry.block === cite);
  if (!citation || !citation.diagnosis) {
    throw new Error(t(p`BLOCK-DIAGNOSIS-CITE-INVALID: ${cite} no tiene un diagnóstico preexisting con seguimiento abierto para `,
      p`${failures.map((entry) => entry.id).join(", ")}; ${candidates.length ? t`se puede citar ${candidates.map((entry) => entry.block).join(", ")}` : t("no hay nada que citar")}. `,
      p`Si la falla es otra, el debugger la diagnostica: nilo delegation:add --session-id ${session.session_id} --block ${state.block} --role debugger --agent-id ID --objective TEXT`));
  }
  const at = new Date().toISOString();
  const recordPath = await appendBlockEntry(root, state.block, { kind: "diagnosis", at, agent_id: ORCHESTRATOR_ACTOR, session_id: session.session_id,
    model: null, culprit: "preexisting", diagnosis: citation.diagnosis,
    cited: { block: citation.block, follow_ups: citation.follow_ups, validations: failures.map((entry) => entry.id) } });
  return { schema_version: BLOCK_AUDIT_SCHEMA_VERSION, block: state.block, culprit: "preexisting", diagnosis: citation.diagnosis,
    cited: { block: citation.block, follow_ups: citation.follow_ups }, record: recordPath, diagnosed_at: at,
    next: t`el bloque se vuelve a juzgar: ${state.units.every((entry) => entry.phase !== "awaiting" || entry.closer === "acceptance") ? `nilo code:block:accept --block ${state.block} --session-id ${session.session_id}`
      : `nilo code:block:audit --block ${state.block}`}` };
}
