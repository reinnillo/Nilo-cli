import { stat } from "node:fs/promises";
import { join } from "node:path";
import { assertString } from "#core/json";
import { resolveProject, safeRelativePath } from "#core/paths";
import { t } from "#core/texts";
import { mountRevision } from "#execution/block-tree";
import { runProjectCommand } from "#execution/execution";
import { auditorFailures, failedContent, failureReviews, reviewFailures, unreviewedFailures } from "#execution/failed-candidates";
import { resolveOperationCwd } from "#execution/operation-cwd";
import { readRunDocuments } from "#execution/routing-trace";
import { buildWorkspaceGraph } from "#execution/workspace-graph";
import { addQualityValidation, assertQualityValidation } from "#quality/quality-validations";
import { requirePlanningAuthority } from "#work/planning-authority";

/**
 * Un fallo que se repite se convierte en una comprobación (RF2, 1.6.1).
 *
 * Un defecto que un auditor encuentra leyendo se corregía en su unit y ahí
 * terminaba. Aquí la sesión lo junta con los demás: lo que significa cada fallo
 * lo juzga ella, porque los casos reales dicen lo mismo con otras palabras. Lo
 * que no se deja a nadie es si la comprobación sirve: corre contra lo que
 * reprobó y contra lo que se aprobó, y sólo se registra si detecta lo primero y
 * deja pasar lo segundo en al menos dos units.
 */

const MIN_UNITS = 2;

/** El commit con que se aprobó la unit después de reprobar, o null si aún no pasó. */
async function approvedRevision(root, { record, unit }) {
  const documents = await readRunDocuments(root, { id: unit.unit });
  const commits = documents.flatMap((run) => [...(run.rounds ?? []), ...(run.debug_rounds ?? [])]).map((entry) => entry.audit)
    .filter((audit) => audit?.result === "PASS" && audit.unit_commit?.sha && audit.recorded_at > record.at)
    .sort((left, right) => left.recorded_at.localeCompare(right.recorded_at));
  return commits[0]?.unit_commit.sha ?? null;
}

/** `nilo failures:list`: los defectos que sólo vio un auditor, sin revisar o todos. */
export async function listFailures({ project = ".", all = false } = {}) {
  const root = await resolveProject(project);
  const reviews = await failureReviews(root);
  const entries = all ? await auditorFailures(root) : await unreviewedFailures(root);
  const failures = await Promise.all(entries.map(async (entry) => ({ failure: entry.failure, unit: entry.unit.unit, at: entry.record.at, paths: entry.unit.paths,
    // Se puede probar una comprobación con él: ya se aprobó su corrección y se guardó entero.
    provable: Boolean(entry.record.base) && Boolean(await approvedRevision(root, entry)) && !missingContent(entry.record).length,
    defects: entry.unit.failures.map(({ check, observed, evidence }) => ({ check, observed, evidence })),
    ...(reviews[entry.failure] ? { review: reviews[entry.failure] } : {}) })));
  return { schema_version: "1.0.0", failures };
}

/** Lo que no se guardó y haría falta: una credencial es entorno de la máquina, no contenido de la entrega. */
const missingContent = (record) => record.omitted.filter((entry) => entry.reason !== "credential").map((entry) => entry.path);

async function selected(root, failures) {
  if (!Array.isArray(failures) || !failures.length) throw new Error(t("FAILURE-CHECK-EMPTY: di qué fallos con --failures (los da nilo failures:list)"));
  const known = new Map((await auditorFailures(root)).map((entry) => [entry.failure, entry]));
  const unknown = failures.filter((failure) => !known.has(failure));
  if (unknown.length) throw new Error(t`FAILURE-CHECK-UNKNOWN: ${unknown.join(", ")} no es un fallo guardado; nilo failures:list --all los da`);
  return [...new Set(failures)].map((failure) => known.get(failure));
}

/** `nilo failures:dismiss`: fallos revisados que no comparten nada comprobable, con su motivo. */
export async function dismissFailures({ project = ".", sessionId, failures, reason } = {}) {
  const root = await resolveProject(project);
  await requirePlanningAuthority(root, { sessionId });
  assertString(reason, "reason", { min: 12 });
  const entries = await selected(root, failures);
  await reviewFailures(root, entries.map((entry) => entry.failure), { outcome: "dismissed", reason, at: new Date().toISOString() });
  return { schema_version: "1.0.0", dismissed: entries.map((entry) => entry.failure), pending: (await unreviewedFailures(root)).length };
}

/** Corre la comprobación en un árbol montado para ella. */
async function runIn(root, mount, { id, command, cwd }) {
  const tree = await mountRevision(root, mount);
  try { return await runProjectCommand(root, { id: `failure-check:${id}`, command, cwd, tree: tree.path }); }
  finally { await tree.release(); }
}

const tail = (result) => (result.stderr || result.stdout || "").trim().split(/\r?\n/).filter(Boolean).slice(-8).join(" | ").slice(-600) || t("sin salida");
const neverRan = (result) => result.started === false || [126, 127, -1].includes(result.exit_code);

/** Por qué la comprobación no vale para `entry`, o la prueba de que sí. */
async function proveWith(root, entry, { id, command, cwd, files }) {
  const { record, unit, failure } = entry;
  const missing = missingContent(record);
  if (missing.length) return { failure, problem: t`no se guardó ${missing.join(", ")}` };
  if (!record.base) return { failure, problem: t("reprobó antes del primer commit: no hay revisión sobre la que montarlo") };
  const approved = await approvedRevision(root, entry);
  if (!approved) return { failure, problem: t`${unit.unit} todavía no tiene una entrega aprobada con la que comparar` };
  const contents = await Promise.all(record.files.map(async (file) => ({ path: file.path, bytes: await failedContent(root, file) })));
  const detected = await runIn(root, { revision: record.base, contents, current: files }, { id, command, cwd });
  if (detected.timed_out) return { failure, problem: t`no terminó a tiempo sobre lo que reprobó: ${tail(detected)}` };
  if (neverRan(detected)) return { failure, problem: t`no llegó a correr sobre lo que reprobó: ${tail(detected)}` };
  if (detected.exit_code === 0) return { failure, problem: t("no detecta lo que reprobó: termina en verde") };
  const passed = await runIn(root, { revision: approved, current: files }, { id, command, cwd });
  if (passed.exit_code !== 0) return { failure, problem: t`también falla sobre lo que se aprobó (exit ${passed.exit_code}): ${tail(passed)}` };
  return { failure, output: tail(detected), proof: { failure, detected_exit: detected.exit_code, approved } };
}

/**
 * `nilo failures:check`: prueba la comprobación contra cada fallo y, si todos la
 * sostienen y son de al menos dos units, la registra como validación del
 * proyecto (`proven_by`) y da esos fallos por revisados. Si no, no escribe nada
 * y dice qué pasó con cada uno. `detected` trae lo que dijo sobre cada fallo:
 * un comando también falla por romperse, y eso se ve ahí. `files` son los ficheros de la comprobación que
 * no estaban entonces (la prueba, la regla): se toman del proyecto de ahora.
 */
export async function checkFailures({ project = ".", sessionId, id, category, scope, command, failures, files = [] } = {}) {
  const root = await resolveProject(project);
  await requirePlanningAuthority(root, { sessionId });
  await assertQualityValidation(root, { id, category, scope, command });
  const entries = await selected(root, failures);
  const units = new Set(entries.map((entry) => entry.unit.unit));
  if (units.size < MIN_UNITS) throw new Error(t`FAILURE-CHECK-SINGLE: un fallo que se repite es de al menos ${MIN_UNITS} units y éstos son de ${[...units].join(", ")}`);
  const current = files.map((path) => safeRelativePath(path, "--files"));
  for (const path of current) {
    if (!(await stat(join(root, path)).catch(() => null))?.isFile()) throw new Error(t`FAILURE-CHECK-FILE-MISSING: ${path} no es un fichero del proyecto`);
  }
  const cwd = await resolveOperationCwd(root, await buildWorkspaceGraph(root), { id: t`comprobación ${id}`, scope, command });
  const results = [];
  for (const entry of entries) results.push(await proveWith(root, entry, { id, command, cwd, files: current }));
  const problems = results.filter((entry) => entry.problem);
  if (problems.length) {
    throw new Error(t`FAILURE-CHECK-UNPROVEN: ${command} (desde ${cwd}) no se registró:\n${problems.map((entry) => `  - ${entry.failure}: ${entry.problem}`).join("\n")}`);
  }
  const at = new Date().toISOString();
  const { added } = await addQualityValidation({ project: root, id, category, scope, command, provenBy: results.map((entry) => entry.proof), apply: true });
  await reviewFailures(root, entries.map((entry) => entry.failure), { outcome: "check", validation: id, at });
  return { schema_version: "1.0.0", added, detected: results.map(({ failure, output }) => ({ failure, output })), pending: (await unreviewedFailures(root)).length };
}
