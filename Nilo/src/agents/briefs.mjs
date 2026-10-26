import { resolveProject } from "#core/paths";
import { getWorkItem, listWorkItems } from "#work/work-items";
import { readInitiativeTree, locateUnitInTree, treeBlocks } from "#work/unit-placement";
import { developerBrief, readCodeRun } from "#execution/code-run";
import { listFindings } from "#governance/findings";
import { pathMatchesPattern } from "#execution/code-unit";
import { latestProbe } from "#knowledge/probes";
import { validateExternalContractsForUnit } from "#knowledge/external-service-contracts";
import { memoryFor } from "#knowledge/memory";
import { BRIEF_ROLES, retiredRoleError } from "#agents/roles";
import { isOpenStatus } from "#work/unit-states";

/**
 * Briefs por rol (X4, 5.13.0): lo que cada agente necesita en este momento, y
 * nada más.
 *
 * El orchestrator copiaba su propio contexto al subagente: la unit, el estado,
 * lo que había leído. El subagente recibía más de lo que usaba y el
 * orchestrator gastaba su ventana en redactarlo. Aquí el brief sale del estado
 * persistido y de la memoria del proyecto (17.0.0, M4: sustituye al índice),
 * acotado por un presupuesto en bytes, y declara lo que dejó fuera y cómo
 * pedirlo.
 *
 * Un brief nombra rutas, entradas de la memoria y rangos de línea; nunca lleva
 * contenido de ficheros. Toda ruta y toda entrada que cita está dentro de lo que
 * la unit deja leer o escribir.
 */

export { BRIEF_ROLES };

export const DEFAULT_BRIEF_BUDGETS = Object.freeze({ developer: 12_000, "ui-ux": 12_000, auditor: 4_000, debugger: 4_000, planner: 3_000 });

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
 * Lo que la memoria del proyecto sabe de lo que la unit toca: las entradas que
 * citan una ruta que la unit deja leer o escribir, con su fichero para leerlas
 * enteras y si están obsoletas.
 */
async function memorySection(root, scope) {
  return (await memoryFor(root, (path) => allowed(scope, path))).slice(0, MAX_LISTED);
}

const MEMORY_HOW = "nilo memory:list";

async function developerSections(root, item, run, scope) {
  const brief = await developerBrief({ project: root, id: item.id });
  const sections = { prompt: brief.prompt, context: brief.context, memory: await memorySection(root, scope) };
  return { sections, drop: ["memory"], how: { memory: MEMORY_HOW } };
}

function lastDelivered(run) {
  return [...(run.rounds ?? [])].reverse().find((round) => round.developer) ?? null;
}

async function auditorSections(root, item, run, scope) {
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
  sections.memory = await memorySection(root, scope);
  const how = { memory: MEMORY_HOW, direct_tests: `nilo code:run:show --id ${item.id} --full` };
  return { sections, drop: ["memory", "direct_tests", "candidate"], how };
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

async function debuggerSections(root, item, run, scope) {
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

async function plannerSections(root, item, run, scope, initiativeId) {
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
  // Lo que investigaba el architect (P1, 9.0.0): el planner fija el write-set
  // con los repos que hay, los contratos externos y quién usa lo que la unit
  // toca. Desde 18.0.0 los repos salen del inventario registrado, no de leer
  // manifiestos en cada brief, y lo que la exploración probó está en la memoria.
  const inventory = await latestProbe(root, "inventory").catch(() => null);
  const contracts = await validateExternalContractsForUnit({ project: root, unit: run?.unit ?? item.code_unit ?? {} }).catch((error) => [{ error: error.message }]);
  const sections = { position: placement ? { initiative: initiativeId, phase: placement.phase, block: placement.block } : null,
    depends_on: item.depends_on ?? [], related_units: related.slice(0, MAX_LISTED),
    repositories: (inventory?.summary?.repositories ?? []).slice(0, MAX_LISTED).map((repo) => ({ path: repo.path, branch: repo.branch,
      modified: repo.modified.length, untracked: repo.untracked.length })),
    external_contracts: contracts.map((contract) => contract.error ? contract
      : { contract_id: contract.contract_id, service_id: contract.service_id, aspects: Object.keys(contract.limits ?? {}) }),
    memory: await memorySection(root, scope) };
  return { sections, drop: ["repositories", "memory", "related_units"],
    how: { repositories: "nilo explore:probe --type inventory", memory: MEMORY_HOW, related_units: "nilo work:list" } };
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
  const limit = Number.isInteger(budget) && budget > 0 ? budget : DEFAULT_BRIEF_BUDGETS[role];
  const built = await BUILDERS[role](root, item, run, scope, initiativeId);
  const brief = { role, role_prompt: `.Nilo/prompts/${role}.md`, unit: { id: item.id, status: item.status, goal: item.goal, kind: item.kind ?? null }, ...built.sections };
  const omitted = [];
  for (const section of built.drop) {
    if (size(brief) <= limit) break;
    if (brief[section] === undefined) continue;
    delete brief[section];
    omitted.push({ section, reason: "presupuesto", how: built.how[section] ?? `nilo brief --role ${role} --id ${id} --budget ${limit * 2}` });
  }
  return { ...brief,
    ...(omitted.length ? { omitted } : {}), budget: { limit, bytes: size(brief), ...(size(brief) > limit ? { exceeded: true } : {}) } };
}
