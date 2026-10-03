import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { withLock } from "#core/lock";
import { getWorkItem } from "#work/work-items";
import { readBlock } from "#work/blocks";
import { pendingCertification, readUnitCodeRun } from "#work/certification";
import { releaseBlockClaim } from "#work/claims";
import { foreignWork } from "#work/foreign-work";
import { unitKey } from "#work/unit-ref";
import { git } from "#core/git";
import { blockBase, uncommittedCandidatePaths } from "#quality/candidate-plan";
import { declaredFailureClass } from "#execution/failure-taxonomy";
import { annotatePass, assertCheckCoverage, auditTarget, certificationPending, certificationPlan, certificationReceipt, certificationRun, judgeDelivery,
  normalizeCheckResults, recordJudgement, requireRoundActor } from "#execution/code-run";

/**
 * Auditoría por bloque (8.1.0, #84).
 *
 * Un bloque `audit: "block"` agrupa units de código que sus developers trabajan
 * en paralelo. Cuando todas entregan, un solo auditor lo juzga entero: los
 * checks de cada unit, su alcance (cada una con su write-set, sin cargar lo de
 * sus hermanas) y la aceptación de cada una, sobre el árbol que tiene el trabajo
 * de todas. El veredicto es por unit y el del bloque es PASS sólo si todas
 * pasan. Un FAIL devuelve al developer sólo la unit culpable, con su presupuesto
 * y su clase de fallo de siempre; las que pasan esperan en AUDITING, sin gastar
 * ronda, a que la siguiente auditoría del bloque las vuelva a juzgar junto a la
 * culpable corregida: una corrección puede romper la aceptación de otra.
 *
 * Cada unit se juzga y se registra con las mismas reglas que `code:run:audit`
 * (`judgeDelivery`, `recordJudgement`): el bloque sólo decide cuándo se audita,
 * quién y qué se escribe en cada una.
 */

export const BLOCK_AUDIT_SCHEMA_VERSION = "1.0.0";

/**
 * Dónde está cada unit sin cerrar del bloque frente a su auditoría:
 *
 *   - `awaiting`: su run espera auditoría (una entrega sin juzgar o un PASS
 *     retenido por el bloque).
 *   - `passed`: el bloque la aprobó y espera la certificación del bloque.
 *   - `certified`: ya tiene su recibo; queda cerrarla.
 *   - `working`: sin run, o con su run en otro estado (desarrollo, escalado,
 *     depuración o terminado sin PASS).
 */
function phaseOf(run) {
  if (run?.state === "AUDITING") return "awaiting";
  if (run?.state !== "COMPLETED" || run.transitions?.at(-1)?.event !== "audit-pass") return "working";
  const passed = auditTarget(run).entry?.audit;
  return passed?.certification?.status === "CERTIFIED" ? "certified" : "passed";
}

export async function blockAuditState(root, ref) {
  const block = await readBlock(root, ref);
  const units = [];
  for (const id of block.units) {
    const { item } = await getWorkItem(root, id);
    if (item.status === "DONE") continue;
    const run = await readUnitCodeRun(root, id);
    units.push({ unit: id, status: item.status, run_state: run?.state ?? null, phase: phaseOf(run) });
  }
  const of = (phase) => units.filter((entry) => entry.phase === phase).map((entry) => entry.unit);
  const working = of("working");
  const ready = working.length ? null : of("passed").length ? "certify" : of("awaiting").length ? "audit" : null;
  return { schema_version: BLOCK_AUDIT_SCHEMA_VERSION, block: block.ref, title: block.title, audit: block.audit, units,
    awaiting: of("awaiting"), passed: of("passed"), certified: of("certified"), working, ready };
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

function blockRecordPath(root, ref) {
  const [initiative, block] = [ref.slice(0, ref.lastIndexOf("/")), ref.slice(ref.lastIndexOf("/") + 1)];
  return join(harnessPaths(root).runtime, "block-audits", initiative, `${block}.json`);
}

/** El registro del bloque: cada auditoría con su veredicto, sus units y sus hallazgos, en orden. */
async function appendBlockRecord(root, ref, attempt) {
  const path = blockRecordPath(root, ref);
  return withLock(harnessPaths(root).locks, "block-audit", async () => {
    const current = (await exists(path)) ? await readJson(path) : { schema_version: BLOCK_AUDIT_SCHEMA_VERSION, block: ref, audits: [] };
    const next = { ...current, audits: [...current.audits, attempt] };
    await mkdir(dirname(path), { recursive: true });
    await writeJsonAtomic(path, next);
    return path.slice(root.length + 1).replaceAll("\\", "/");
  });
}

/** Un hallazgo de la auditoría del bloque: lo que reprobó, con la unit culpable. */
function findingOf(unit, failure) {
  return { unit, check: failure.check, expected: failure.expected, observed: failure.observed, recommendation: failure.recommendation };
}

/**
 * El commit del bloque: lo que sus units entregaron y sigue sin commitear, sin
 * nada de otro dueño. Los developers de un bloque que se audita entero no
 * commitean; si alguno lo hizo, lo suyo ya está en HEAD y no hace falta.
 */
async function commitBlock(root, block, units, runs, agentId) {
  const paths = [];
  for (const [index, unit] of units.entries()) paths.push(...uncommittedCandidatePaths(root, runs[index], await foreignWork(root, unit)));
  const pending = [...new Set(paths)].sort();
  if (!pending.length) return { sha: null, paths: [] };
  const goals = [];
  for (const unit of units) goals.push(`- ${unit}: ${(await getWorkItem(root, unit)).item.goal}`);
  try {
    git(root, ["add", "--", ...pending]);
    git(root, ["commit", "-m", `feat: ${block.title} (${block.block})`,
      "-m", `Bloque auditado y certificado entero por ${agentId}.\n${goals.join("\n")}`, "--", ...pending]);
  } catch (error) {
    return { pending: certificationPending("CERTIFICATION-BLOCK-COMMIT-FAILED", `el commit del bloque ${block.block} falló (${error.message.split("\n")[0]}); `
      + `arregla la causa (identidad Git, hooks) y repite nilo code:block:audit --block ${block.block}: el bloque sigue aprobado`) };
  }
  return { sha: git(root, ["rev-parse", "HEAD"]), paths: pending };
}

/**
 * La certificación del bloque (8.1.0, #84): un commit con lo del bloque, el
 * plan de cada unit medido desde la base del bloque con el bloque como
 * candidato, y su ejecución. La evidencia de una validación se comparte entre
 * las units del bloque (mismo candidato lógico, mismo commit), así que cada
 * validación corre una vez y las demás units la reutilizan. Los recibos se
 * emiten sólo si todas pasan: el bloque se certifica entero o no se certifica.
 */
async function certifyBlock({ root, block, units, agentId, claimId, executionRunIds, runner, runnerOptions }) {
  const runs = [];
  for (const unit of units) runs.push(await readUnitCodeRun(root, unit));
  const commit = await commitBlock(root, block, units, runs, agentId);
  let certifications;
  if (commit.pending) certifications = units.map(() => commit.pending);
  else {
    const base = blockBase(root, runs);
    const scope = { kind: "block", block: block.block, units };
    const prepared = [];
    let failed = null;
    for (const [index, unit] of units.entries()) {
      const planned = await certificationPlan(root, unit, runs[index], { base, certificationScope: scope });
      if (planned.pending) { failed = { unit, pending: planned.pending }; break; }
      const runId = `certificacion-bloque-${block.block}-${unitKey(unit)}-${Date.now()}`.replace(/[^A-Za-z0-9._-]/g, "-");
      const executed = await certificationRun(root, unit, { ...planned, runId, agentId, claimId, executionRunId: executionRunIds.get(unit) ?? null,
        runner, runnerOptions });
      if (executed.pending) { failed = { unit, pending: executed.pending }; break; }
      prepared.push({ unit, planned, executed, runId });
    }
    if (failed) {
      const { status, code, detail, attempted_at: _at, ...extra } = failed.pending;
      certifications = units.map(() => certificationPending(code, `${failed.unit}: ${detail}. El bloque se certifica entero: ninguna unit recibe `
        + `recibo hasta que todas pasen; corregido, repite nilo code:block:audit --block ${block.block}`, extra));
    } else {
      certifications = [];
      for (const { unit, planned, executed, runId } of prepared) {
        certifications.push(await certificationReceipt(root, unit, { ...planned, ...executed, runId, agentId, claimId }));
      }
    }
  }
  for (const [index, unit] of units.entries()) {
    const passed = auditTarget(runs[index]).entry?.audit;
    // Un reintento no tiene nada que commitear: el commit del bloque es el del primer intento.
    const blockCommit = commit.sha ? commit : passed?.block_commit ?? (commit.pending ? null : commit);
    await annotatePass({ project: root, id: unit, recordedAt: passed?.recorded_at,
      annotation: { certification: certifications[index], block_commit: blockCommit } });
  }
  const certified = certifications.every((entry) => entry.status === "CERTIFIED");
  return { status: certified ? "CERTIFIED" : "PENDING", commit: commit.pending ? null : commit, base: commit.pending ? null : blockBase(root, runs),
    units: units.map((unit, index) => ({ unit, ...certifications[index] })) };
}

/**
 * `nilo code:block:audit`: el auditor que tomó el bloque (`claim --block`, con
 * la delegación del bloque) lo juzga entero. Nada se escribe hasta tener el
 * veredicto de todas sus units. Con todas en PASS, lo commitea y lo certifica;
 * si la certificación quedó pendiente, repetir el comando la reintenta sin
 * volver a juzgar.
 */
export async function auditBlock({ project = ".", block: ref, agentId, claimId, delegationId, model = null, checkResults, runCommand,
  runner, runnerOptions } = {}) {
  if (typeof agentId !== "string" || !agentId.trim()) throw new Error("CODE-AUDIT-CHECKS-INCOMPLETE: falta agent_id del auditor");
  const root = await resolveProject(project);
  const state = await blockAuditState(root, ref);
  if (state.audit !== "block") {
    throw new Error(`BLOCK-AUDIT-NOT-DECLARED: ${state.block} se audita por unit; cada unit va por nilo code:run:audit --id UNIT`);
  }
  if (state.ready === "certify") return retryCertification({ root, state, agentId, claimId, delegationId, runner, runnerOptions });
  if (state.ready !== "audit") {
    const waiting = state.units.filter((entry) => entry.phase === "working").map((entry) => `${entry.unit} (${entry.run_state ?? "sin run"})`);
    throw new Error(`BLOCK-NOT-READY: ${state.block} se audita cuando todas sus units han entregado; `
      + (waiting.length ? `falta: ${waiting.join(", ")}` : `no hay entregas que auditar (${state.ready ?? "nada pendiente"})`));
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
      assertCheckCoverage(runs.get(unit).run.unit.acceptance.checks, groups.get(unit));
      normalizeCheckResults(groups.get(unit));
      declaredFailureClass(groups.get(unit));
    } catch (error) { problems.push(`${unit}: ${error.message}`); }
  }
  if (problems.length) throw new Error(`CODE-AUDIT-CHECKS-INCOMPLETE: los checks del bloque ${state.block} no se sostienen; no se ejecutó nada:\n${problems.map((entry) => `  - ${entry}`).join("\n")}`);

  const judged = [];
  for (const unit of units) {
    const { item, run } = runs.get(unit);
    judged.push({ unit, judgement: await judgeDelivery({ root, id: unit, item, document: run, agentId, claimId, checkResults: groups.get(unit),
      runCommand, runner, runnerOptions }) });
  }
  const culprits = judged.filter((entry) => entry.judgement.result !== "PASS").map((entry) => entry.unit);
  const verdict = culprits.length ? "FAIL" : "PASS";
  const recorded = [];
  for (const { unit, judgement } of judged) {
    const document = await recordJudgement({ project: root, id: unit, agentId, claimId, delegationId, model, judgement,
      block: { ref: state.block, verdict, culprits, hold: verdict !== "PASS" } });
    recorded.push({ unit, result: judgement.result, state: document.state, round: document.round, max_rounds: document.max_rounds,
      ...(judgement.classification ? { class: judgement.classification.class, route: judgement.recovery?.route ?? null } : {}),
      ...(judgement.result === "PASS" && verdict !== "PASS" ? { held: true } : {}),
      findings: judgement.failures.map((failure) => findingOf(unit, failure)) });
  }
  const certification = verdict === "PASS"
    ? await certifyBlock({ root, block: state, units, agentId, claimId, runner, runnerOptions,
      executionRunIds: new Map(judged.map(({ unit, judgement }) => [unit, judgement.commands[0]?.execution_run_id ?? null])) })
    : null;
  const at = new Date().toISOString();
  const record = await appendBlockRecord(root, state.block, { at, auditor: agentId, model, verdict, culprits,
    units: recorded.map(({ findings, ...entry }) => ({ ...entry, findings: findings.length })),
    findings: recorded.flatMap((entry) => entry.findings), ...(certification ? { certification: summary(certification) } : {}) });
  // Las culpables vuelven a sus developers: el claim del auditor no las puede retener.
  // Las retenidas se vuelven a reclamar con el bloque en la siguiente auditoría.
  if (verdict !== "PASS") await releaseBlockClaim({ project: root, block: state.block, claimId, owner: agentId, via: "code:block:audit" });
  return { schema_version: BLOCK_AUDIT_SCHEMA_VERSION, block: state.block, verdict, culprits, units: recorded,
    findings: recorded.flatMap((entry) => entry.findings), ...(certification ? { certification } : {}), record, audited_at: at };
}

const summary = (certification) => ({ status: certification.status, commit: certification.commit?.sha ?? null,
  units: certification.units.map((entry) => ({ unit: entry.unit, status: entry.status, ...(entry.code ? { code: entry.code } : {}) })) });

/**
 * El bloque ya pasó entero y su certificación quedó pendiente (un commit que
 * falló, una validación en rojo): la reintenta el auditor que lo aprobó, sin
 * volver a juzgarlo.
 */
async function retryCertification({ root, state, agentId, claimId, delegationId, runner, runnerOptions }) {
  const paths = harnessPaths(root);
  const executionRunIds = new Map();
  for (const unit of state.passed) {
    const { item } = await getWorkItem(root, unit);
    await requireRoundActor(paths, { unitId: unit, agentId, role: "auditor", claimId, delegationId, assignedRole: item.assigned_role, claimRole: "auditor" });
    const pending = await pendingCertification(root, unit);
    if (!pending.ok || pending.agent_id !== agentId) {
      throw new Error(`BLOCK-CERTIFY-NOT-PENDING: ${unit} no espera la certificación de ${agentId} `
        + `(${pending.ok ? `la firma es de ${pending.agent_id}` : `${pending.code}: ${pending.detail}`})`);
    }
    executionRunIds.set(unit, auditTarget(await readUnitCodeRun(root, unit)).entry?.audit?.commands?.[0]?.execution_run_id ?? null);
  }
  const certification = await certifyBlock({ root, block: state, units: state.passed, agentId, claimId, executionRunIds, runner, runnerOptions });
  const at = new Date().toISOString();
  const record = await appendBlockRecord(root, state.block, { at, auditor: agentId, verdict: "PASS", certification_retry: true,
    certification: summary(certification) });
  return { schema_version: BLOCK_AUDIT_SCHEMA_VERSION, block: state.block, verdict: "PASS", culprits: [], certification, record, audited_at: at };
}
