import { existsSync } from "node:fs";
import { resolveProject } from "#core/paths";
import { getWorkItem, listWorkItems } from "#work/work-items";
import { readInitiativeTree, locateUnitInTree, treeBlocks } from "#work/unit-placement";
import { developerBrief, readCodeRun } from "#execution/code-run";
import { listFindings } from "#governance/findings";
import { pathMatchesPattern } from "#execution/code-unit";
import { exploreProject } from "#knowledge/exploration";
import { validateExternalContractsForUnit } from "#knowledge/external-service-contracts";
import { indexPaths, indexStatus, indexedRecords, projectGraph, refreshProjectIndex } from "#knowledge/project-index";
import { BRIEF_ROLES, retiredRoleError } from "#agents/roles";
import { isOpenStatus } from "#work/unit-states";

/**
 * Briefs por rol (X4, 5.13.0): lo que cada agente necesita en este momento, y
 * nada más.
 *
 * El orchestrator copiaba su propio contexto al subagente: la unit, el estado,
 * lo que había leído. El subagente recibía más de lo que usaba y el
 * orchestrator gastaba su ventana en redactarlo. Aquí el brief sale del estado
 * persistido y del índice, acotado por un presupuesto en bytes, y declara lo
 * que dejó fuera y cómo pedirlo.
 *
 * Un brief nombra rutas, símbolos y rangos de línea; nunca lleva contenido de
 * ficheros. Toda ruta que cita está dentro de lo que la unit deja leer o
 * escribir, y el índice ya excluye lo sensible.
 */

export { BRIEF_ROLES };

export const DEFAULT_BRIEF_BUDGETS = Object.freeze({ developer: 12_000, "ui-ux": 12_000, auditor: 4_000, debugger: 4_000, planner: 3_000 });

const MAX_OUTLINED_FILES = 12;
const MAX_LISTED = 20;

function scopeOf(item, run) {
  const unit = run?.unit ?? item.code_unit ?? null;
  return {
    read: unit?.scope?.read_paths ?? item.read_set ?? [],
    write: unit?.scope?.write_paths ?? item.write_set ?? [],
  };
}

/** ¿Puede el brief citar esta ruta? Sólo si la unit la deja leer o escribir. */
function allowed(scope, path) {
  return [...scope.read, ...scope.write].some((pattern) => pathMatchesPattern(path, pattern));
}

/**
 * El índice sólo se usa si ya existe: un brief no construye diez mil ficheros
 * de índice como efecto secundario. Sin él, el brief sale igual y lo declara.
 */
async function indexIfBuilt(root) {
  if (!existsSync(indexPaths(root).meta)) return null;
  return refreshProjectIndex({ project: root }).catch(() => null);
}

function outline(record) {
  return { path: record.path, ...(record.symbols?.length ? { symbols: record.symbols.map((symbol) => `${symbol.kind} ${symbol.name} ${symbol.line}-${symbol.end}`) } : {}),
    ...(record.headings?.length ? { headings: record.headings.map((heading) => `${"#".repeat(heading.level)} ${heading.text} ${heading.line}-${heading.end}`) } : {}) };
}

function relatedTests(index, graph, paths, scope) {
  const tests = new Set();
  for (const path of paths) for (const test of graph.tests.get(path) ?? []) tests.add(test);
  const all = [...tests].sort();
  return { tests: all.filter((path) => allowed(scope, path)), outside: all.filter((path) => !allowed(scope, path)).length };
}

async function developerSections(root, item, run, index, scope) {
  const brief = await developerBrief({ project: root, id: item.id });
  const sections = { prompt: brief.prompt, context: brief.context };
  if (index) {
    const byPath = new Map(indexedRecords(index).map((record) => [record.path, record]));
    const outlines = brief.context.allowed_read_files.map((path) => byPath.get(path)).filter(Boolean)
      .filter((record) => record.symbols?.length || record.headings?.length).slice(0, MAX_OUTLINED_FILES).map(outline);
    sections.outlines = outlines;
  }
  return { sections, drop: ["outlines"], how: { outlines: `nilo outline PATH` } };
}

function lastDelivered(run) {
  return [...(run.rounds ?? [])].reverse().find((round) => round.developer) ?? null;
}

async function auditorSections(root, item, run, index, scope) {
  if (!run) throw new Error(`BRIEF-NOT-APPLICABLE: ${item.id} no tiene run de código que auditar`);
  const round = lastDelivered(run);
  const changed = round?.developer?.diff?.changed_paths ?? [];
  const sections = {
    round: run.round,
    candidate: { changed_paths: changed, stat: round?.developer?.diff?.stat ?? null },
    // Lo que la unit escribió fuera de su write-set y por qué (L1, 9.0.0): se juzga con la entrega.
    extensions: [...new Map([...(run.rounds ?? []).map((entry) => entry.developer), ...(run.debug_rounds ?? [])]
      .flatMap((delivery) => delivery?.extensions ?? []).map((entry) => [entry.path, entry])).values()],
    checks: run.unit.acceptance.checks,
    acceptance_command: run.unit.acceptance.test_command,
    // Los escribió el implementador y el arnés no los ejecutó: son una
    // declaración que contrastar, no una prueba.
    direct_tests: (round?.developer?.response?.direct_tests ?? []).map((entry) => ({ command: entry.command, exit_code: entry.exit_code, verified: false })),
  };
  // Cada DIRECT-CANDIDATE abierto se verifica en la auditoría con un check que lo nombra (U3, 9.0.0).
  const open = (await listFindings(root, item.id)).map(({ finding }) => finding)
    .filter((finding) => finding?.body?.classification === "DIRECT-CANDIDATE" && finding.lifecycle?.status === "OPEN");
  if (open.length) {
    sections.open_findings = open.map(({ body }) => ({ finding: body.finding_id, summary: body.summary, paths: body.paths,
      check: { unit: item.id, finding: body.finding_id, status: "PASS|FAIL", observed: "...", evidence: "..." } }));
  }
  const how = { related_tests: "nilo related PATH", direct_tests: `nilo code:run:show --id ${item.id} --full` };
  if (index) {
    const found = relatedTests(index, projectGraph(index), changed, scope);
    sections.related_tests = found.tests;
    if (found.outside) sections.related_tests_outside_scope = found.outside;
  }
  return { sections, drop: ["related_tests", "direct_tests", "candidate"], how };
}

/** Rutas con línea que cita la evidencia de un fallo: `src/x.mjs:12` o `src/x.mjs line 12`. */
function lineRefs(text, scope) {
  const refs = new Set();
  for (const match of String(text ?? "").matchAll(/([\w./-]+\.[A-Za-z0-9]+)(?::|\s+(?:linea|línea|line)\s+)(\d+)/g)) {
    const path = match[1].replace(/^\.\//, "");
    if (allowed(scope, path)) refs.add(`${path}:${match[2]}`);
  }
  return [...refs];
}

async function debuggerSections(root, item, run, _index, scope) {
  if (!run) throw new Error(`BRIEF-NOT-APPLICABLE: ${item.id} no tiene run de código que depurar`);
  const failed = (run.rounds ?? []).filter((round) => round.audit && round.audit.result !== "PASS");
  const sections = {
    state: run.state,
    classification: run.escalation?.recovery?.class ?? failed.at(-1)?.audit?.classification?.class ?? null,
    failed_rounds: failed.map((round) => ({ round: round.round, class: round.audit.classification?.class ?? null,
      failures: (round.audit.failures ?? []).map((failure) => ({ check: failure.check, observed: failure.observed, evidence: failure.evidence })) })),
    hypotheses: (run.debug_rounds ?? []).map((round) => ({ index: round.index, outcome: round.outcome, cause: round.diagnosis?.cause ?? null,
      proposed_change: round.diagnosis?.proposed_change ?? null })),
    line_ranges: [...new Set(failed.flatMap((round) => (round.audit.failures ?? []).flatMap((failure) => lineRefs(`${failure.evidence} ${failure.observed}`, scope))))],
  };
  return { sections, drop: ["hypotheses", "failed_rounds"], how: { failed_rounds: `nilo code:run:show --id ${item.id} --full`, hypotheses: `nilo code:run:log --id ${item.id}` } };
}

function candidatePaths(index, scope) {
  if (!index) return null;
  const graph = projectGraph(index);
  return indexedRecords(index).filter((record) => scope.write.some((pattern) => pathMatchesPattern(record.path, pattern)))
    .map((record) => ({ path: record.path, dependents: (graph.importers.get(record.path) ?? []).length }))
    .sort((left, right) => right.dependents - left.dependents || left.path.localeCompare(right.path));
}

async function plannerSections(root, item, run, index, scope, initiativeId) {
  const found = initiativeId ? await readInitiativeTree(root, initiativeId).catch(() => null) : null;
  const placement = found ? locateUnitInTree(found.tree, item.id) : null;
  const open = (await listWorkItems(root)).filter((entry) => isOpenStatus(entry.status) && entry.id !== item.id);
  const siblings = new Set();
  // Los hermanos son los del bloque que contiene la unit, no los de cualquier
  // bloque que se llame igual: un id de bloque sólo es único bajo su padre.
  if (found && placement) {
    for (const { block } of treeBlocks(found.tree)) {
      if ((block.units ?? []).some((unit) => unit.work_item_id === item.id)) for (const unit of block.units) siblings.add(unit.work_item_id);
    }
  }
  const related = open.filter((entry) => siblings.has(entry.id) || (item.depends_on ?? []).includes(entry.id) || (entry.depends_on ?? []).includes(item.id))
    .map((entry) => ({ id: entry.id, status: entry.status, goal: entry.goal }));
  const candidates = candidatePaths(index, scope);
  // Lo que investigaba el architect (P1, 9.0.0): el planner fija el write-set
  // con el stack, los contratos externos y quién usa lo que la unit toca.
  const explored = await exploreProject(root).catch(() => null);
  const contracts = await validateExternalContractsForUnit({ project: root, unit: run?.unit ?? item.code_unit ?? {} }).catch((error) => [{ error: error.message }]);
  const sections = { position: placement ? { initiative: initiativeId, phase: placement.phase, block: placement.block } : null,
    depends_on: item.depends_on ?? [], related_units: related.slice(0, MAX_LISTED),
    stack: explored?.stack ?? null,
    ...(explored?.gaps?.length ? { gaps: explored.gaps.slice(0, MAX_LISTED) } : {}),
    external_contracts: contracts.map((contract) => contract.error ? contract
      : { contract_id: contract.contract_id, service_id: contract.service_id, aspects: Object.keys(contract.limits ?? {}) }),
    affected_modules: affectedModules(index, scope),
    ...(candidates ? { candidate_paths: candidates.slice(0, MAX_LISTED) } : {}) };
  return { sections, drop: ["gaps", "candidate_paths", "affected_modules", "related_units"],
    how: { gaps: "nilo project:explore", candidate_paths: "nilo related PATH", affected_modules: "nilo related PATH", related_units: "nilo work:list" } };
}

/** Los módulos que toca el write-set, con cuántos ficheros y qué otros módulos los importan. */
function affectedModules(index, scope) {
  const modules = new Map();
  if (index) {
    const graph = projectGraph(index);
    for (const record of indexedRecords(index).filter((entry) => scope.write.some((pattern) => pathMatchesPattern(entry.path, pattern)))) {
      const module = record.path.includes("/") ? record.path.slice(0, record.path.lastIndexOf("/")) : ".";
      const entry = modules.get(module) ?? { module, files: 0, importers_outside: new Set() };
      entry.files += 1;
      for (const importer of graph.importers.get(record.path) ?? []) {
        const other = importer.includes("/") ? importer.slice(0, importer.lastIndexOf("/")) : ".";
        if (other !== module) entry.importers_outside.add(other);
      }
      modules.set(module, entry);
    }
  }
  return [...modules.values()].map((entry) => ({ module: entry.module, files: entry.files, used_by: [...entry.importers_outside].sort() }));
}

// El agente UI/UX trabaja su unit de código con el mismo ciclo que el developer (R1, 14.0.0).
const BUILDERS = { developer: developerSections, "ui-ux": developerSections, auditor: auditorSections, debugger: debuggerSections, planner: plannerSections };

/**
 * Lo que el brief ocupa en la ventana de quien lo lee. El `context` del de
 * developer no cuenta: repite el prompt y sólo sigue ahí para quien ya leía
 * `code:run:brief` como JSON; en modo agente no viaja.
 */
const size = ({ context: _context, ...value }) => Buffer.byteLength(JSON.stringify(value), "utf8");

/**
 * `nilo brief --role ROL --id UNIT [--budget BYTES]`. Si el brief no cabe, se
 * quitan secciones en el orden que el rol puede prescindir de ellas, y cada
 * una queda declarada con el comando que la trae entera.
 */
export async function roleBrief({ project = ".", role, id, budget } = {}) {
  if (!BRIEF_ROLES.includes(role)) throw retiredRoleError(role) ?? new Error(`--role debe ser ${BRIEF_ROLES.join(", ")}`);
  if (typeof id !== "string" || !id) throw new Error("brief requiere --id UNIT");
  const root = await resolveProject(project);
  const { item, initiative_id: initiativeId } = await getWorkItem(root, id);
  const run = await readCodeRun(root, id).catch(() => null);
  const scope = scopeOf(item, run);
  const index = await indexIfBuilt(root);
  const limit = Number.isInteger(budget) && budget > 0 ? budget : DEFAULT_BRIEF_BUDGETS[role];
  const built = await BUILDERS[role](root, item, run, index, scope, initiativeId);
  const brief = { role, role_prompt: `.Nilo/prompts/${role}.md`, unit: { id: item.id, status: item.status, goal: item.goal, kind: item.kind ?? null }, ...built.sections };
  const omitted = [];
  for (const section of built.drop) {
    if (size(brief) <= limit) break;
    if (brief[section] === undefined) continue;
    delete brief[section];
    omitted.push({ section, reason: "presupuesto", how: built.how[section] ?? `nilo brief --role ${role} --id ${id} --budget ${limit * 2}` });
  }
  return { ...brief, index: index ? indexStatus(index) : { available: false, how: "nilo index" },
    ...(omitted.length ? { omitted } : {}), budget: { limit, bytes: size(brief), ...(size(brief) > limit ? { exceeded: true } : {}) } };
}
