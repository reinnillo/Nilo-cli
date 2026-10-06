import { harnessPaths, resolveProject } from "#core/paths";
import { getWorkItem } from "#work/work-items";
import { readHarnessConfig } from "#install/install";
import { appendBlockEntry, awaitingDiagnosis, awaitingInstall, openFollowUps, pendingDiagnosis, readBlockRecord } from "#work/block-record";
import { dependencyDrift } from "#execution/dependency-drift";
import { auditValidationPlan, missingValidationFollowUp, preexistingFailureFollowUp } from "#quality/audit-validations";
import { readBlock } from "#work/blocks";
import { readUnitCodeRun } from "#work/candidate";
import { releaseBlockClaim } from "#work/claims";
import { git, gitResult } from "#core/git";
import { uncommittedCandidatePaths } from "#quality/candidate-plan";
import { declaredFailureClass } from "#execution/failure-taxonomy";
import { annotatePass, assertCheckCoverage, assertFindingChecks, passBlockers, splitFindingChecks, withCommitRejection, assertDiagnosis, auditTarget, failedCommandDrift, judgeDelivery,
  normalizeCheckResults, recordJudgement, requireRoundActor, runAuditSuite, withSuiteFailures } from "#execution/code-run";

/**
 * Auditoría por bloque (8.1.0, #84), la única auditoría de código desde 9.0.0 (U1).
 *
 * Un bloque agrupa units de código que sus developers trabajan en paralelo.
 * Cuando todas entregan, un solo auditor lo juzga entero: los
 * checks de cada unit, su alcance (cada una con su write-set, sin cargar lo de
 * sus hermanas) y la aceptación de cada una, sobre el árbol que tiene el trabajo
 * de todas. El veredicto es por unit y el del bloque es PASS sólo si todas
 * pasan. Un FAIL devuelve al developer sólo la unit culpable, con su presupuesto
 * y su clase de fallo de siempre; las que pasan esperan en AUDITING, sin gastar
 * ronda, a que la siguiente auditoría del bloque las vuelva a juzgar junto a la
 * culpable corregida: una corrección puede romper la aceptación de otra.
 *
 * Cada unit se juzga y se registra con `judgeDelivery` y `recordJudgement`: el
 * bloque decide cuándo se audita, quién y qué se escribe en cada una.
 *
 * Las validaciones del proyecto que pide el riesgo corren una vez por bloque,
 * con todas sus units en PASS (H2, 9.0.0). Si fallan, ninguna unit recibe un FAIL
 * ni gasta ronda: el bloque queda BLOCKED y el debugger nombra al culpable
 * (`code:block:diagnose`). La siguiente auditoría aplica ese diagnóstico.
 */

export const BLOCK_AUDIT_SCHEMA_VERSION = "2.1.0";

/** Un bloque cuya suite falló espera al debugger: ni se audita ni lo toma un auditor hasta el diagnóstico. */
export function blockAwaitsDiagnosis(ref) {
  return new Error(`BLOCK-AWAITS-DIAGNOSIS: la suite del proyecto falló con el bloque ${ref} entero; antes de otra auditoría `
    + `el debugger nombra al culpable con nilo code:block:diagnose --block ${ref}`);
}

/**
 * Dónde está cada unit de código sin cerrar del bloque frente a su auditoría:
 *
 *   - `awaiting`: su run espera auditoría (una entrega sin juzgar o un PASS
 *     retenido por el bloque).
 *   - `working`: sin run, o con su run en otro estado (desarrollo, escalado,
 *     depuración o terminado sin PASS).
 *
 * Con el PASS del bloque cada unit llega a DONE y deja de contarse. Una unit
 * general no entrega un candidato que juzgar: sigue su vía y no retiene la
 * auditoría de sus hermanas de código.
 */
function phaseOf(run) {
  return run?.state === "AUDITING" ? "awaiting" : "working";
}

export async function blockAuditState(root, ref) {
  const block = await readBlock(root, ref);
  const units = [];
  for (const id of block.units) {
    const { item } = await getWorkItem(root, id);
    if (item.kind !== "code" || item.status === "DONE") continue;
    const run = await readUnitCodeRun(root, id);
    units.push({ unit: id, status: item.status, run_state: run?.state ?? null, phase: phaseOf(run) });
  }
  const of = (phase) => units.filter((entry) => entry.phase === phase).map((entry) => entry.unit);
  const working = of("working");
  const record = await readBlockRecord(root, block.ref);
  const complete = !working.length && of("awaiting").length > 0;
  // Una suite que falló con el bloque entero espera al debugger antes de otra auditoría (H2, 9.0.0).
  const blocked = complete ? awaitingDiagnosis(record) : null;
  // Una auditoría que paró por la deriva de dependencias espera la instalación: se
  // vuelve a medir, así que instalar basta para auditar de nuevo (H3, 9.0.0).
  const drift = complete && !blocked ? await remainingDrift(root, awaitingInstall(record)) : [];
  const ready = complete ? (blocked ? "debug" : (drift.length ? "install" : "audit")) : null;
  return { schema_version: BLOCK_AUDIT_SCHEMA_VERSION, block: block.ref, title: block.title, units,
    awaiting: of("awaiting"), working, ready,
    ...(blocked ? { suite_failures: blocked.suite.filter((entry) => entry.exit_code !== 0).map(({ id, category, command, exit_code }) => ({ id, category, command, exit_code })) } : {}),
    ...(drift.length ? { dependency_drift: drift } : {}) };
}

/** La deriva que paró la última auditoría, medida de nuevo en cada lockfile que la tenía. */
async function remainingDrift(root, entry) {
  const drift = [];
  for (const directory of new Set((entry?.dependency_drift ?? []).map((value) => value.directory))) drift.push(...await dependencyDrift(root, directory));
  return drift;
}

/** Un bloque cuya auditoría paró por la deriva de dependencias espera la instalación: auditarlo antes repetiría el bloqueo. */
function blockAwaitsInstall(ref, drift) {
  return new Error(`BLOCK-AWAITS-INSTALL: lo instalado no es lo que fija el lockfile y el bloque ${ref} no se puede juzgar; `
    + `instala con ${drift.map((entry) => entry.command).join(" y ")} y vuelve a auditar`);
}

/** Las units de cada check: el fichero es una lista de checks, cada uno con la unit que juzga. */
function checksByUnit(checkResults, units) {
  if (!Array.isArray(checkResults)) {
    throw new Error("CODE-AUDIT-CHECKS-INCOMPLETE: --check-results es una lista de checks, cada uno con su unit: [{\"unit\": \"...\", \"check\": \"...\", ...}]");
  }
  const groups = new Map(units.map((unit) => [unit, []]));
  const unknown = [];
  for (const entry of checkResults) {
    if (!groups.has(entry?.unit)) unknown.push(JSON.stringify(entry?.unit ?? null));
    else groups.get(entry.unit).push(entry);
  }
  if (unknown.length) {
    throw new Error(`CODE-AUDIT-CHECKS-UNKNOWN-UNIT: ${[...new Set(unknown)].join(", ")} no es una unit que espere esta auditoría del bloque `
      + `(${units.join(", ")}); cada check lleva la unit que juzga`);
  }
  return groups;
}

/** Un hallazgo de la auditoría del bloque: lo que reprobó, con la unit culpable. */
function findingOf(unit, failure) {
  return { unit, check: failure.check, expected: failure.expected, observed: failure.observed, recommendation: failure.recommendation };
}

/**
 * Lo que impide commitear a cualquier unit, que no es culpa de ninguna: sin
 * identidad de git no hay commit posible. Se comprueba antes de commitear nada;
 * si falla, no se registra nada y la auditoría se repite.
 */
function assertCanCommit(root, block) {
  const identity = gitResult(root, ["var", "GIT_COMMITTER_IDENT"]);
  if (identity.exit_code !== 0) {
    throw new Error(`BLOCK-COMMIT-FAILED: git no tiene identidad para commitear el bloque ${block} (${identity.stderr.trim().split("\n")[0]}); `
      + `no se registró ningún veredicto. Configura user.name y user.email y repite nilo code:block:audit --block ${block}`);
  }
}

/**
 * Un commit por unit (U2, 9.0.0), en el orden del bloque: lo que cubre su
 * reserva y sigue sin commitear (L2), con su objetivo en el mensaje. Los
 * developers no commitean (U1); si alguno lo hizo, lo suyo ya está en HEAD y esa
 * unit no hace commit. `--only` deja fuera lo que otra unit tenga en el índice.
 * Un commit que falla es el rechazo de un hook a esa unit: sus rutas salen del
 * índice, lo demás sigue, y su veredicto pasa a FAIL con la salida del hook.
 */
async function commitUnits(root, block, units, agentId) {
  const commits = new Map();
  for (const unit of units) {
    const paths = await uncommittedCandidatePaths(root, unit, await readUnitCodeRun(root, unit));
    if (!paths.length) { commits.set(unit, { sha: null, paths: [] }); continue; }
    const { goal } = (await getWorkItem(root, unit)).item;
    git(root, ["add", "--", ...paths]);
    const result = gitResult(root, ["commit", "--only", "-m", `feat: ${goal}`,
      "-m", `Unit ${unit} del bloque ${block}, auditado entero por ${agentId}.`, "--", ...paths]);
    if (result.exit_code === 0) commits.set(unit, { sha: git(root, ["rev-parse", "HEAD"]), paths });
    else {
      git(root, ["reset", "-q", "--", ...paths]);
      commits.set(unit, { rejected: { id: "commit", category: "git", command: "git commit", ...result }, paths });
    }
  }
  return commits;
}

/**
 * `nilo code:block:audit`: el auditor que tomó el bloque (`claim --block`, con
 * la delegación del bloque) lo juzga entero. Nada se escribe hasta tener el
 * veredicto de todas sus units. Con todas en PASS, primero lo commitea y después
 * registra los PASS, que llevan cada unit a DONE: un commit que falla no deja
 * units cerradas sin su commit.
 */
export async function auditBlock({ project = ".", block: ref, agentId, claimId, delegationId, model = null, checkResults, runCommand,
  runner, runnerOptions } = {}) {
  if (typeof agentId !== "string" || !agentId.trim()) throw new Error("CODE-AUDIT-CHECKS-INCOMPLETE: falta agent_id del auditor");
  const root = await resolveProject(project);
  const state = await blockAuditState(root, ref);
  if (state.ready === "debug") throw blockAwaitsDiagnosis(state.block);
  if (state.ready === "install") throw blockAwaitsInstall(state.block, state.dependency_drift);
  if (state.ready !== "audit") {
    const waiting = state.units.filter((entry) => entry.phase === "working").map((entry) => `${entry.unit} (${entry.run_state ?? "sin run"})`);
    throw new Error(`BLOCK-NOT-READY: ${state.block} se audita cuando todas sus units han entregado; `
      + (waiting.length ? `falta: ${waiting.join(", ")}` : "no hay entregas que auditar"));
  }
  const units = state.awaiting;
  const paths = harnessPaths(root);
  const runs = new Map();
  for (const unit of units) {
    const { item } = await getWorkItem(root, unit);
    // El auditor del bloque, con su claim de bloque y la delegación del bloque, en cada unit.
    await requireRoundActor(paths, { unitId: unit, agentId, role: "auditor", claimId, delegationId, assignedRole: item.assigned_role, claimRole: "auditor" });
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
  if (problems.length) throw new Error(`CODE-AUDIT-CHECKS-INCOMPLETE: los checks del bloque ${state.block} no se sostienen; no se ejecutó nada:\n${problems.map((entry) => `  - ${entry}`).join("\n")}`);

  const judged = [];
  for (const unit of units) {
    const { item, run } = runs.get(unit);
    judged.push({ unit, judgement: await judgeDelivery({ root, id: unit, item, document: run, agentId, claimId, checkResults: groups.get(unit),
      runCommand, runner, runnerOptions }) });
  }
  // Lo instalado no es lo del lockfile y una aceptación falló: el árbol no es
  // reproducible y ninguna unit es culpable hasta instalar (H3, 9.0.0).
  const acceptanceDrift = failedCommandDrift(judged.flatMap((entry) => entry.judgement.commands));
  if (acceptanceDrift.length) return blockedByDependencies({ root, state, agentId, claimId, model, drift: acceptanceDrift, suite: [] });
  // La suite del proyecto, una vez por bloque y sólo con todas en PASS: una entrega
  // que ya falla no la gasta, y su culpable no es ambiguo.
  const record = await readBlockRecord(root, state.block);
  const diagnosis = pendingDiagnosis(record);
  const plan = await auditValidationPlan(root, await readHarnessConfig(root), units.map((unit) => runs.get(unit).item));
  const followUps = plan.missing.map(missingValidationFollowUp);
  let suite = [];
  if (judged.every((entry) => entry.judgement.result === "PASS") && plan.validations.length) {
    suite = await runAuditSuite({ root, unitId: units[0], validations: plan.validations, runCommand, claimId, owner: agentId, runner, runnerOptions });
    const failed = suite.filter((entry) => entry.exit_code !== 0);
    const suiteDrift = failedCommandDrift(failed);
    if (suiteDrift.length) return blockedByDependencies({ root, state, agentId, claimId, model, drift: suiteDrift, suite });
    if (failed.length && !diagnosis) return blockedBySuite({ root, state, agentId, claimId, model, suite, followUps });
    if (failed.length && diagnosis.culprit === "preexisting") {
      followUps.push(...failed.map((entry) => preexistingFailureFollowUp(entry, units, diagnosis)));
    } else if (failed.length) {
      const target = judged.find((entry) => entry.unit === diagnosis.culprit);
      target.judgement = withSuiteFailures(runs.get(target.unit).run, target.judgement, failed,
        `diagnóstico del debugger ${diagnosis.agent_id}: ${diagnosis.diagnosis.proposed_change}`);
    }
  }
  // Las units juzgadas en PASS sólo se retienen si alguna hermana reprobó: su commit espera a la del bloque entero.
  const passed = judged.every((entry) => entry.judgement.result === "PASS");
  // Lo que impida cerrar una unit se sabe antes de commitear: el bloque se cierra entero o no se escribe nada.
  if (passed) {
    const blockers = [];
    for (const { unit, judgement } of judged) blockers.push(...await passBlockers(root, runs.get(unit).item, judgement.verifiedFindings.map((entry) => entry.finding)));
    if (blockers.length) throw new Error(`BLOCK-NOT-CLOSABLE: ${blockers.map((entry) => entry.message).join(" ")} No se commiteó ni se escribió nada.`);
    assertCanCommit(root, state.block);
  }
  const commits = passed ? await commitUnits(root, state.block, units, agentId) : new Map();
  // Un hook que rechaza el commit de una unit la reprueba a ella sola (U2, 9.0.0).
  for (const entry of judged) {
    const rejected = commits.get(entry.unit)?.rejected;
    if (rejected) entry.judgement = withCommitRejection(runs.get(entry.unit).run, entry.judgement, rejected);
  }
  const culprits = judged.filter((entry) => entry.judgement.result !== "PASS").map((entry) => entry.unit);
  const verdict = culprits.length ? "FAIL" : "PASS";
  const recorded = [];
  for (const { unit, judgement } of judged) {
    const document = await recordJudgement({ project: root, id: unit, agentId, claimId, delegationId, model, judgement,
      block: { ref: state.block, verdict, culprits, hold: !passed } });
    const commit = commits.get(unit);
    if (commit?.sha) await annotatePass({ project: root, id: unit, recordedAt: auditTarget(document).entry?.audit?.recorded_at, annotation: { unit_commit: { sha: commit.sha, paths: commit.paths } } });
    recorded.push({ unit, result: judgement.result, state: document.state, round: document.round, max_rounds: document.max_rounds,
      ...(judgement.classification ? { class: judgement.classification.class, route: judgement.recovery?.route ?? null } : {}),
      ...(judgement.result === "PASS" && verdict !== "PASS" ? { held: true } : {}),
      findings: judgement.failures.map((failure) => findingOf(unit, failure)) });
  }
  const at = new Date().toISOString();
  const opened = await openFollowUps(root, state.block, followUps);
  const recordPath = await appendBlockEntry(root, state.block, { kind: "audit", at, auditor: agentId, model, verdict, culprits,
    units: recorded.map(({ findings, ...entry }) => ({ ...entry, findings: findings.length })),
    findings: recorded.flatMap((entry) => entry.findings), suite: suiteSummary(suite),
    ...(diagnosis ? { diagnosis_applied: diagnosis.at } : {}), ...(opened.length ? { follow_ups: opened.map((entry) => entry.id) } : {}),
    ...(commits.size ? { commits: Object.fromEntries([...commits].filter(([, entry]) => entry.sha).map(([unit, entry]) => [unit, entry.sha])) } : {}) });
  // Las culpables vuelven a sus developers: el claim del auditor no las puede retener.
  // Las retenidas se vuelven a reclamar con el bloque en la siguiente auditoría. Con
  // el PASS cada unit llegó a DONE y `history` ya soltó su claim.
  if (verdict !== "PASS") await releaseBlockClaim({ project: root, block: state.block, claimId, owner: agentId, via: "code:block:audit" });
  return { schema_version: BLOCK_AUDIT_SCHEMA_VERSION, block: state.block, verdict, culprits, units: recorded,
    findings: recorded.flatMap((entry) => entry.findings), suite: suiteSummary(suite), follow_ups: opened,
    ...(commits.size ? { commits: Object.fromEntries([...commits].map(([unit, entry]) => [unit, entry.sha ? { sha: entry.sha, paths: entry.paths } : { rejected: true, paths: entry.paths }])) } : {}),
    record: recordPath, audited_at: at };
}

function suiteSummary(suite) {
  return suite.map(({ id, category, command, exit_code: exitCode }) => ({ id, category, command, exit_code: exitCode }));
}

/**
 * La suite del proyecto falla con el bloque entero y nadie la ha diagnosticado:
 * nada se escribe en las units ni se gasta ronda. El registro guarda la salida,
 * el auditor suelta el bloque y `next` delega el debugger (H2, 9.0.0).
 */
async function blockedBySuite({ root, state, agentId, claimId, model, suite, followUps }) {
  const at = new Date().toISOString();
  const opened = await openFollowUps(root, state.block, followUps);
  const output = suite.map(({ id, category, command, exit_code: exitCode, stdout, stderr }) => ({ id, category, command, exit_code: exitCode,
    ...(exitCode !== 0 ? { stdout, stderr } : {}) }));
  const recordPath = await appendBlockEntry(root, state.block, { kind: "audit", at, auditor: agentId, model, verdict: "BLOCKED", culprits: [],
    units: state.awaiting.map((unit) => ({ unit, result: "PASS", held: true })), findings: [], suite: output,
    ...(opened.length ? { follow_ups: opened.map((entry) => entry.id) } : {}) });
  await releaseBlockClaim({ project: root, block: state.block, claimId, owner: agentId, via: "code:block:audit" });
  return { schema_version: BLOCK_AUDIT_SCHEMA_VERSION, block: state.block, verdict: "BLOCKED", culprits: [],
    units: state.awaiting.map((unit) => ({ unit, result: "PASS", held: true })), findings: [], suite: suiteSummary(suite), follow_ups: opened,
    next: `el debugger nombra al culpable: nilo code:block:diagnose --block ${state.block}`, record: recordPath, audited_at: at };
}

/**
 * Un comando falló con lo instalado distinto del lockfile (H3, 9.0.0): nada se
 * escribe en las units, no se gasta ronda ni se llama al debugger. El registro
 * guarda la deriva, el auditor suelta el bloque y `next` da la instalación.
 */
async function blockedByDependencies({ root, state, agentId, claimId, model, drift, suite }) {
  const at = new Date().toISOString();
  const units = state.awaiting.map((unit) => ({ unit, held: true }));
  const recordPath = await appendBlockEntry(root, state.block, { kind: "audit", at, auditor: agentId, model, verdict: "BLOCKED",
    blocked_by: "dependencies", culprits: [], units, findings: [], suite: suiteSummary(suite), dependency_drift: drift });
  await releaseBlockClaim({ project: root, block: state.block, claimId, owner: agentId, via: "code:block:audit" });
  return { schema_version: BLOCK_AUDIT_SCHEMA_VERSION, block: state.block, verdict: "BLOCKED", blocked_by: "dependencies", culprits: [],
    units, findings: [], suite: suiteSummary(suite), follow_ups: [], dependency_drift: drift,
    next: `instala las dependencias (${drift.map((entry) => entry.command).join(" y ")}) y vuelve a auditar el bloque`, record: recordPath, audited_at: at };
}

/**
 * `nilo code:block:diagnose`: el debugger que tomó un bloque BLOCKED por la suite
 * (`claim --block` con su delegación) registra su diagnóstico y el culpable, una
 * unit del bloque o `preexisting` si la suite ya fallaba sin él. No escribe
 * veredictos: los aplica la siguiente auditoría del bloque, que sigue siendo del
 * auditor. Suelta el bloque al terminar.
 */
export async function diagnoseBlock({ project = ".", block: ref, agentId, claimId, delegationId, model = null, diagnosis, culprit } = {}) {
  const root = await resolveProject(project);
  const state = await blockAuditState(root, ref);
  if (state.ready !== "debug") {
    throw new Error(`BLOCK-NOT-AWAITING-DIAGNOSIS: ${state.block} no espera diagnóstico; sólo se diagnostica un bloque cuya suite falló en su última auditoría`);
  }
  if (culprit !== "preexisting" && !state.awaiting.includes(culprit)) {
    throw new Error(`BLOCK-DIAGNOSIS-CULPRIT-INVALID: --culprit es una unit que espera auditoría en ${state.block} (${state.awaiting.join(", ")}) `
      + "o preexisting si la suite ya fallaba sin el bloque");
  }
  const value = assertDiagnosis(diagnosis);
  const paths = harnessPaths(root);
  for (const unit of state.awaiting) {
    const { item } = await getWorkItem(root, unit);
    await requireRoundActor(paths, { unitId: unit, agentId, role: "debugger", claimId, delegationId, assignedRole: item.assigned_role, claimRole: "debugger" });
  }
  const at = new Date().toISOString();
  const recordPath = await appendBlockEntry(root, state.block, { kind: "diagnosis", at, agent_id: agentId, model, culprit, diagnosis: value });
  await releaseBlockClaim({ project: root, block: state.block, claimId, owner: agentId, via: "code:block:diagnose" });
  return { schema_version: BLOCK_AUDIT_SCHEMA_VERSION, block: state.block, culprit, diagnosis: value, record: recordPath, diagnosed_at: at,
    next: `el auditor vuelve a auditar el bloque: nilo code:block:audit --block ${state.block}` };
}
