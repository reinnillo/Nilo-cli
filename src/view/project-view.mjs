import { basename } from "node:path";
import { sha256 } from "#core/json";
import { resolveProject } from "#core/paths";
import { readHarnessConfig } from "#install/install";
import { closedWork, listDelegations } from "#agents/delegation-store";
import { CODE_RUN_STATES, LEGAL_TRANSITIONS, findCodeRun } from "#execution/code-run";
import { affectedBy, buildWorkspaceGraph, scopeAffected } from "#execution/workspace-graph";
import { patternsIntersect } from "#execution/code-unit";
import { ARCHITECTURES, ecosystemApps, listArchitectureContracts } from "#quality/architecture";
import { deployOutcome, readDeployState } from "#execution/deploy";
import { OWNER_WORDS, ownerWaits } from "#work/owner-words";
import { explorationGate } from "#knowledge/exploration-gate";
import { readRuns } from "#knowledge/exploration-runs";
import { FINDINGS_DIRECTORY, FINDING_SEVERITIES, listExplorationFindings } from "#knowledge/findings-ledger";
import { REPORT_FILE } from "#knowledge/exploration-report";
import { memoryStatus } from "#knowledge/memory";
import { learningStatus } from "#knowledge/memory-learning";
import { notesView } from "#knowledge/notes";
import { loadOwnerProfile } from "#governance/owner-profile";
import { allLiveSubagents, delegationLife } from "#runtime/live-subagents";
import { EXTERNAL_PROVIDERS } from "#agents/external-catalog";
import { accountKey } from "#agents/external-providers";
import { externalRunSummary, listExternalRuns, undelivered } from "#agents/external-runs";
import { dependencyRefs } from "#work/dependency-refs";
import { readBlockRecord, recordedBlocks } from "#work/block-record";
import { PROJECT_GATE, answerCommand, humanGatePath, listHumanGates, readHumanGate } from "#work/human-gate";
import { nextAction } from "#work/next";
import { NODE_DECLARATIONS, PHASE_KINDS, declarationErrors } from "#work/phase-kinds";
import { UNIT_STATUSES, isClosed, isOpenStatus, satisfiesDependency } from "#work/unit-states";
import { initiativeTrees, readStreams, workTreeOrder } from "#work/work-plan";
import { pausedInitiatives } from "#work/stream-paused";
import { usageView } from "#view/usage-view";

/**
 * La vista del proyecto para su propietario (M1, 18.1.0): qué hace Nilo ahora,
 * en qué punto del flujo está, qué espera y qué pasó, en un solo modelo.
 *
 * El dashboard que retiró 13.0.0 tenía su propia proyección, que releía los
 * ficheros y divergía de los comandos. Esta no abre un fichero de estado: cada
 * sección sale del lector dueño de su dato, el mismo que usa el comando que lo
 * muestra (`next`, `work:list`, `delegation:list`, `human-gate:list`…). Tampoco
 * escribe nada: la página la reconstruye cada vez que cambia `.Nilo/`, y una
 * escritura aquí la volvería a disparar.
 *
 * `section_hash` es la huella de cada sección: quien la reconstruye avisa sólo
 * de las que cambiaron.
 */

export const VIEW_SCHEMA_VERSION = "1.0.0";
export const VIEW_SECTIONS = Object.freeze(["now", "flow", "work", "agents", "audits", "gate", "exploration", "deploy", "memory", "notes", "usage"]);

const progressOf = (units) => ({ done: units.filter((unit) => unit.status === "DONE").length,
  closed: units.filter((unit) => isClosed(unit.status)).length, total: units.length });

async function projectName(root) {
  const config = await readHarnessConfig(root);
  return config?.project?.name ?? basename(root);
}

const shown = (root, path) => (path ? path.slice(root.length + 1).replaceAll("\\", "/") : null);

/**
 * El nodo de una unit: su estado real (el del fichero, no el del árbol), su
 * objetivo, su fichero y, si tiene run abierto, su estado, su ronda y sus transiciones.
 */
async function unitNode(root, node, item, path, refs) {
  const status = item?.status ?? node.status;
  const run = item?.kind === "code" && isOpenStatus(status) ? await findCodeRun(root, item.id) : null;
  return { ref: node.work_item_id, id: node.id ?? null, title: node.title ?? item?.goal ?? node.work_item_id, goal: item?.goal ?? null, status,
    kind: item?.kind ?? null, risk: item?.risk ?? null, role: item?.assigned_role ?? null, depends_on: item ? refs(item) : [], source: shown(root, path),
    // Las transiciones guardadas del run, en su orden (S4, 22.4.0).
    code_run: run ? { state: run.state, round: run.round, max_rounds: run.max_rounds,
      transitions: (run.transitions ?? []).map((entry) => ({ from: entry.from ?? null, to: entry.to, event: entry.event ?? null, at: entry.at ?? null })) } : null };
}

/** El árbol de cada initiative con el avance de cada nodo y la última auditoría de cada bloque. */
async function work(root, { trees, items, paths }, audits) {
  const lastAudit = new Map(audits.map((record) => [record.block, record.last]));
  const initiatives = [];
  const initiativeOf = new Map();
  // Lo que el propietario pausó (FRE2, 1.4.0) se ve en pausa, con su frente.
  const paused = await pausedInitiatives(root);
  // De dónde nace un frente cuando es lo investigado (SES2, 1.4.0): su resumen y sus fuentes o su nota.
  const researched = new Map((await readStreams(root)).streams.filter((stream) => stream.origin?.note || stream.origin?.sources?.length)
    .map((stream) => [stream.id, { stream: stream.id, stream_title: stream.title, summary: stream.origin.summary, note: stream.origin.note ?? null,
      sources: (stream.origin.sources ?? []).map((source) => source.path) }]));
  const [contracts, graph] = await Promise.all([listArchitectureContracts(root), buildWorkspaceGraph(root)]);
  const apps = ecosystemApps(root);
  const checks = audits.flatMap((record) => record.entries.flatMap((entry) => (entry.architecture_checks ?? []).map((check) => ({ ...check, at: entry.at }))));
  const refs = await dependencyRefs(root, { trees, initiatives: [] });
  for (const tree of trees) {
    const phases = [];
    for (const phase of tree.phases ?? []) {
      const blocks = [];
      for (const block of phase.blocks ?? []) {
        const units = [];
        for (const node of block.units ?? []) {
          units.push(await unitNode(root, node, items.get(node.work_item_id), paths.get(node.work_item_id), refs));
          initiativeOf.set(units.at(-1).ref, tree.id);
        }
        const ref = `${tree.id}/${block.id}`;
        blocks.push({ id: block.id, ref, title: block.title ?? block.id, status: block.status, progress: progressOf(units),
          audit: lastAudit.get(ref) ?? null, units });
      }
      const units = blocks.flatMap((block) => block.units);
      phases.push({ id: phase.id, kind: phase.kind ?? null, title: phase.title ?? phase.id, status: phase.status, progress: progressOf(units), blocks });
    }
    const units = phases.flatMap((phase) => phase.blocks.flatMap((block) => block.units));
    // Lo que resuelve y publica sola (19.0.0): sin las dos, la cabecera lo dice.
    const declared = Object.fromEntries(Object.keys(NODE_DECLARATIONS.initiative).map((field) => [field, typeof tree[field] === "string" ? tree[field] : null]));
    const stream = paused.get(tree.id);
    initiatives.push({ id: tree.id, title: tree.title ?? tree.id, ...declared, declared: !declarationErrors("initiative", tree).length, status: tree.status,
      ...(tree.stream ? { stream: tree.stream } : {}),
      ...(stream ? { paused: { stream: stream.id, stream_title: stream.title, since: stream.paused.since, reason: stream.paused.reason ?? null } } : {}),
      ...(researched.has(tree.stream) ? { origin: researched.get(tree.stream) } : {}),
      progress: progressOf(units), phases });
  }
  const all = initiatives.flatMap((initiative) => initiative.phases.flatMap((phase) => phase.blocks.flatMap((block) => block.units)));
  const totals = Object.fromEntries(UNIT_STATUSES.map((status) => [status, all.filter((unit) => unit.status === status).length]));
  const known = new Set(all.map((unit) => unit.ref));
  // Una arista que cruza de initiative hacia una unit sin terminar hace esperar a una por otra: la página la marca.
  // Hacia una ya terminada no espera nadie (N2, 19.0.0).
  const status = new Map(all.map((unit) => [unit.ref, unit.status]));
  const edges = all.flatMap((unit) => unit.depends_on.filter((to) => known.has(to)).map((to) => ({ from: unit.ref, to,
    cross: initiativeOf.get(unit.ref) !== initiativeOf.get(to) && !satisfiesDependency(status.get(to)) })));
  // El ciclo de código lo dibuja la página con los estados y las transiciones de su dueño.
  const runMachine = { states: CODE_RUN_STATES, transitions: LEGAL_TRANSITIONS };
  // Las partes en orden de entrega (VW1, 1.4.1): el mismo rango que usa `next` para elegir unit (`workTreeOrder`),
  // no un orden propio de la vista. Cada initiative va donde está su primera unit; sin units, al final.
  const rank = await workTreeOrder(root);
  const first = (initiative) => Math.min(Infinity, ...initiative.phases.flatMap((phase) => phase.blocks.flatMap((block) =>
    block.units.map((unit) => rank.get(unit.ref) ?? Infinity))));
  const parts = [];
  for (const initiative of [...initiatives].sort((left, right) => first(left) - first(right))) {
    const units = initiative.phases.flatMap((phase) => phase.blocks.flatMap((block) => block.units));
    const writes = units.flatMap((unit) => items.get(unit.ref)?.write_set ?? []);
    const affected = affectedBy(graph, writes);
    const decisions = ((await readHumanGate(root, initiative.id))?.questions ?? []).filter((question) => question.answer?.answered_at)
      .map((question) => ({ question: question.question, answer: question.answer }));
    const touched = affected.known ? apps.filter((app) => scopeAffected(graph, affected, app.directory).applies
      || writes.some((path) => patternsIntersect(path, app.directory === "." ? "**" : `${app.directory}/**`))) : [];
    parts.push({ id: initiative.id, title: initiative.title, purpose: initiative.purpose, status: initiative.status, progress: initiative.progress, decisions,
      apps: touched.map(({ directory }) => {
        const contract = contracts.find((entry) => entry.app === directory);
        const last = checks.filter((entry) => entry.app === directory).sort((a, b) => String(a.at).localeCompare(String(b.at))).at(-1);
        return { app: directory, architecture: contract?.architecture ?? null,
          architecture_title: contract ? (ARCHITECTURES[contract.architecture]?.title ?? contract.architecture) : null,
          check: last ? { exit_code: last.exit_code, at: last.at } : null };
      }) });
  }
  return { totals, progress: progressOf(all), initiatives, parts, edges, run_machine: runMachine };
}

/** Las fases de cada initiative en su orden, y dónde está el trabajo activo. */
function flow(workView, active) {
  const kinds = Object.entries(PHASE_KINDS).map(([kind, value]) => ({ kind, purpose: value.purpose }));
  const initiatives = workView.initiatives.map((initiative) => ({ id: initiative.id, title: initiative.title, status: initiative.status,
    phases: initiative.phases.map((phase) => ({ id: phase.id, kind: phase.kind, title: phase.title, status: phase.status, progress: phase.progress })) }));
  const placement = active?.placement ?? null;
  const phase = placement ? workView.initiatives.find((entry) => entry.id === placement.initiative)?.phases.find((entry) => entry.id === placement.phase) : null;
  return { kinds, initiatives, current: placement ? { initiative: placement.initiative, phase: placement.phase, kind: phase?.kind ?? null } : null };
}

async function auditRecords(root) {
  const records = [];
  for (const ref of await recordedBlocks(root)) {
    const record = await readBlockRecord(root, ref);
    const entries = record.entries.map((entry) => ({ kind: entry.kind, at: entry.at ?? null, verdict: entry.verdict ?? null,
      actor: entry.auditor ?? entry.agent_id ?? null, culprits: entry.culprits ?? (entry.culprit ? [entry.culprit] : []),
      ...(entry.joint === false ? { units: (entry.units ?? []).map((unit) => unit.unit) } : {}),
      ...(["deploy", "live"].includes(entry.kind) ? { passed: entry.passed ?? null } : {}),
      ...(entry.architecture_checks ? { architecture_checks: entry.architecture_checks } : {}) }));
    records.push({ block: ref, last: entries.filter((entry) => entry.kind === "audit").at(-1) ?? null, entries,
      follow_ups: record.follow_ups.length });
  }
  return records;
}

/** Cuántos runs externos ya entregados muestra la vista, los más recientes. */
const RECENT_EXTERNAL_RUNS = 10;

/**
 * Los runs de agentes de otro proveedor (W1, 21.5.0), del registro y sin
 * escribir nada: los vivos, los terminados cuyo informe no llegó a la sesión y
 * los últimos entregados, cada uno con el comando que lo consulta.
 */
async function externalRuns(root) {
  const runs = await listExternalRuns(root);
  const live = runs.filter((run) => run.status === "RUNNING");
  const pending = runs.filter(undelivered);
  const recent = runs.filter((run) => run.status !== "RUNNING" && !undelivered(run)).slice(-RECENT_EXTERNAL_RUNS).reverse();
  return Promise.all([...live, ...pending, ...recent].map(async (run) => ({ ...await externalRunSummary(root, run),
    command: run.status === "RUNNING" ? `nilo external:status --run ${run.run_id} --wait` : `nilo external:status --run ${run.run_id}`,
    source: `.Nilo/runtime/external/${run.run_id}/run.json` })));
}

function agents(delegations, registry, external = []) {
  // Una delegación PREPARED aún no tiene `dispatched_at` (C2, 21.0.0): se ordena por cuándo se preparó.
  const shown = delegations.map((delegation) => ({ id: delegation.delegation_id, role: delegation.to_role, agent_id: delegation.agent_id ?? null,
    unit: delegation.work_item_id ?? null, block: delegation.block ?? null, units: delegation.work_item_ids ?? [],
    planning_context: delegation.planning_context ?? null, objective: delegation.objective ?? null, model: delegation.model ?? null,
    effort: delegation.effort ?? null, status: delegation.status, prepared_at: delegation.prepared_at ?? null, dispatched_at: delegation.dispatched_at ?? null,
    completed_at: delegation.completed_at ?? null }))
    .sort((left, right) => String(left.dispatched_at ?? left.prepared_at).localeCompare(String(right.dispatched_at ?? right.prepared_at)));
  // El catálogo de proveedores (S3, 22.4.0): las órbitas dibujan un núcleo por cada uno, haya corrido o no.
  return { delegations: shown, live: registry.agents, pending_review: registry.pending_review, external_runs: external, providers: [...EXTERNAL_PROVIDERS] };
}

/** Las preguntas pendientes con sus opciones y la fecha en que se abrieron, por initiative, con el comando que responde cada opción. */
async function pendingGate(root) {
  const listed = await listHumanGates({ project: root });
  const initiatives = [];
  for (const entry of listed.initiatives) {
    const stored = new Map(((await readHumanGate(root, entry.initiative_id))?.questions ?? []).map((question) => [question.id, question]));
    initiatives.push({ initiative_id: entry.initiative_id, project_gate: entry.initiative_id === PROJECT_GATE, answer: entry.answer, source: shown(root, humanGatePath(root, entry.initiative_id)), questions: entry.questions.map((question) => {
      const full = stored.get(question.id) ?? {};
      return { ...question, answer: answerCommand(entry.initiative_id, question.id),
        options: (full.options ?? []).map((option) => ({ label: option.label, description: option.description ?? null,
          answer: answerCommand(entry.initiative_id, question.id, option.label) })),
        recommended: full.recommended ?? null, multi_select: full.multi_select === true, opened_at: full.opened_at ?? null };
    }) });
  }
  return { pending: listed.pending, initiatives };
}

/** Las pendientes y, de todo el proyecto, las que ya se contestaron. */
async function gate(root) {
  // Las ya respondidas (T2, 22.3.0): la máquina del tiempo las pinta como estaban antes de responderse.
  const answered = [];
  for (const id of [PROJECT_GATE, ...(await initiativeTrees(root)).trees.map((tree) => tree.id)]) {
    for (const question of (await readHumanGate(root, id))?.questions ?? []) {
      if (!question.answer?.answered_at) continue;
      answered.push({ initiative_id: id, project_gate: id === PROJECT_GATE, source: shown(root, humanGatePath(root, id)), id: question.id,
        kind: question.kind ?? null, header: question.header, question: question.question, affects: question.affects ?? [],
        needed_before: question.needed_before ?? null, options: (question.options ?? []).map((option) => ({ label: option.label, description: option.description ?? null })),
        recommended: question.recommended ?? null, multi_select: question.multi_select === true, opened_at: question.opened_at ?? null,
        answered_at: question.answer.answered_at });
    }
  }
  return { ...await pendingGate(root), answered };
}

async function exploration(root) {
  const [state, runs, findings] = await Promise.all([explorationGate(root), readRuns(root), listExplorationFindings(root)]);
  const shown = findings.map((finding) => ({ id: finding.id, run: finding.run ?? null, dimension: finding.dimension ?? null, category: finding.category ?? null,
    class: finding.class ?? null, severity: finding.severity ?? null, belongs_to: finding.belongs_to ?? "proyecto", title: finding.title ?? null, impact: finding.impact ?? null,
    action: finding.action ?? null, decision: finding.decision ?? null, recorded_at: finding.recorded_at ?? null,
    source: `${FINDINGS_DIRECTORY}/${finding.id}.json` }));
  const bySeverity = Object.fromEntries(FINDING_SEVERITIES.map((severity) => [severity, shown.filter((finding) => finding.severity === severity).length]));
  return { state, runs, findings: shown, by_severity: bySeverity, report: state.report.exists ? REPORT_FILE : null };
}

/** La cuenta de un run, una delegación o un subagente (`claude:trabajo`), o null si no consta: no se supone la principal. */
const accountOf = (provider, account) => (provider && account ? accountKey(provider, account) : null);

/**
 * Quién trabaja ahora: las delegaciones cuyo agente sigue en ello (`delegationLife`), los runs vivos sin delegación y los
 * subagentes que Nilo no delegó. Cada uno con la cuenta de la que gasta (CU3, 1.7.4): la de su run, la de su delegación o la de su sesión.
 */
async function workers(root, delegations, registry, runs) {
  const live = runs.filter((run) => run.status === "RUNNING");
  const runOf = new Map(live.map((run) => [run.run_id, run]));
  const closed = (delegation) => closedWork(root, delegation);
  const lives = await Promise.all(delegations.map(async (delegation) => ({ delegation, life: await delegationLife(delegation, { registry, runs: runOf, closed }) })));
  const open = lives.filter(({ life }) => life !== "ended").map(({ delegation, life }) => ({ ...delegation, stale: life === "unknown" }));
  const agentOf = new Map(registry.agents.map((agent) => [agent.agent_id, agent]));
  const spends = (delegation) => {
    const run = runOf.get(delegation.external_run); const agent = agentOf.get(delegation.runtime_agent_id);
    return run ? accountOf(run.provider, run.account) : agent ? accountOf(agent.provider, agent.account) : accountOf(delegation.executor?.provider, delegation.executor?.account);
  };
  const known = new Set(open.flatMap((delegation) => [delegation.runtime_agent_id, delegation.external_run]));
  return [...open.map((delegation) => ({ role: delegation.to_role, target: delegation.work_item_id ?? delegation.block ?? delegation.planning_context ?? null, objective: delegation.objective ?? null,
    provider: runOf.get(delegation.external_run)?.provider ?? delegation.executor?.provider ?? null, account: spends(delegation), model: delegation.model ?? null, since: delegation.dispatched_at ?? null, stale: delegation.stale })),
  ...live.filter((run) => !known.has(run.run_id)).map((run) => ({ role: run.role_run?.role ?? null, target: run.work_item_id ?? run.initiative_id ?? null, objective: null, provider: run.provider, account: accountOf(run.provider, run.account),
    model: run.model ?? null, since: run.started_at ?? null, stale: false })),
  ...registry.agents.filter((agent) => !known.has(agent.agent_id)).map((agent) => ({ role: agent.role ?? null, target: null, objective: null, provider: agent.provider ?? null, account: accountOf(agent.provider, agent.account), model: null,
    since: agent.started_at ?? null, stale: agent.stale === true }))].sort((left, right) => String(left.since).localeCompare(String(right.since)));
}

/**
 * Lo que se mira de un vistazo (TR4, 1.7.3): `nilo top` y `nilo` a solas. Los
 * mismos lectores que `projectView` y sólo los de estas secciones, en dos partes
 * porque no cuestan lo mismo: quién trabaja y qué te espera se lee en décimas;
 * el avance y lo siguiente miran el plan entero, que en un proyecto grande son segundos.
 */
export async function liveNow(project = ".") {
  const root = await resolveProject(project);
  const [name, delegations, registry, runs, gateView] = await Promise.all([projectName(root), listDelegations(root, { includeArchived: false }), allLiveSubagents(root),
    listExternalRuns(root, {}, { includeArchived: false }), pendingGate(root)]);
  return { project: name, root, agents: await workers(root, delegations, registry, runs), gate: gateView };
}

export async function livePlan(project = ".") {
  const root = await resolveProject(project);
  const [next, { trees, items }] = await Promise.all([nextAction({ project: root, observer: true }), initiativeTrees(root)]);
  const units = trees.flatMap((tree) => (tree.phases ?? []).flatMap((phase) => (phase.blocks ?? []).flatMap((block) => (block.units ?? [])
    .map((node) => ({ status: items.get(node.work_item_id)?.status ?? node.status })))));
  return { progress: progressOf(units), next: next.next ?? null,
    blockers: (next.blockers ?? []).map((blocker) => blocker.message ?? blocker.detail ?? blocker.why ?? blocker.reason ?? blocker.code) };
}

/** El modelo entero. Cada lector es el del comando que muestra ese dato; nada se escribe: de next, sólo la decisión (V1, 22.4.1). */
export async function projectView(project = ".", { now = new Date() } = {}) {
  const root = await resolveProject(project);
  const [name, next, tree, delegations, registry, audits, gateView, explorationView, deploy, memory, owner, usage, notes] = await Promise.all([
    projectName(root), nextAction({ project: root, observer: true }), initiativeTrees(root), listDelegations(root), allLiveSubagents(root),
    auditRecords(root), gate(root), exploration(root), readDeployState(root), memoryStatus({ project: root, readOnly: true }), loadOwnerProfile(root),
    usageView(root, {}, { now }), notesView(root, { now }),
  ]);
  // Un run sin latido se lee cortado (K2; V1, 22.4.1): la vista lo muestra así sin escribirlo.
  const external = await externalRuns(root);
  const workView = await work(root, tree, audits);
  const sections = {
    now: { owner: (({ name, email, phone, organization, role, location, timezone, links }) => ({ name, email, phone, organization, role, location, timezone, links }))(owner.effective), next: next.next ?? null, active: next.active ?? null, in_flight: next.in_flight ?? [], blockers: (next.blockers ?? []).map((blocker) => ({ ...blocker, ...(blocker.cause ? { words: OWNER_WORDS[blocker.cause.code] } : {}) })), elsewhere: next.held_elsewhere ?? [],
      // Por qué espera cada cosa y lo que puede empezar a la vez (F1, 1.8.0): lo decide `next`; aquí sólo se junta para enseñarlo.
      waits: ownerWaits(next.waits), together: (next.launch?.units ?? []).filter((entry) => !entry.actor && entry.unit !== next.active?.unit_id).map(({ unit, role = null }) => ({ unit, role })),
      blocks: next.blocks ?? [], live: registry.agents, live_pending_review: registry.pending_review,
      workers: await workers(root, delegations, registry, await listExternalRuns(root, {}, { includeArchived: false })), signals: { blockers: (next.blockers ?? []).length, human_gate: gateView.pending,
        deploy: deployOutcome(deploy) } },
    flow: flow(workView, next.active),
    work: workView,
    // El consumo vive en `usage` (X1, 22.2.0): una sola cifra para el mismo consumo, la del Observatorio.
    agents: agents(delegations, registry, external),
    audits,
    gate: gateView,
    exploration: explorationView,
    deploy,
    // Si la memoria acierta y qué cambió para acertar más (ME6, 1.8.2).
    memory: { entries: memory.entries, budget: memory.budget, learning: await learningStatus(root, { now: now.getTime() }) },
    // Lo pendiente que no es trabajo (NT6, 1.4.0): buscar y leer una nota entera van por /api/notes.
    notes,
    // El consumo de todos los proveedores (O1, 22.2.0): agregados del registro de consumo; el detalle va por /api/usage.
    usage,
  };
  const sectionHash = Object.fromEntries(VIEW_SECTIONS.map((section) => [section, sha256(JSON.stringify(sections[section]))]));
  return { schema_version: VIEW_SCHEMA_VERSION, generated_at: now.toISOString(), project: { name, root }, ...sections, section_hash: sectionHash };
}
