import { usageError } from "#core/error-class";
import { sha256 } from "#core/json";
import { changesSinceBrief, rememberBrief, stampBrief } from "#agents/brief-freshness";
import { t, toAgent } from "#core/texts";
import { ownFilesRule } from "#work/runtime-areas";
import { resolveProject } from "#core/paths";
import { getWorkItem, listWorkItems } from "#work/work-items";
import { readInitiativeTree, locateUnitInTree, treeBlocks } from "#work/unit-placement";
import { auditTarget, developerBrief, interfaceBrief, normsBrief, purposeBrief, readCodeRun } from "#execution/code-run";
import { needsVisualEvidence } from "#execution/visual-evidence";
import { listFindings } from "#governance/findings";
import { pathMatchesPattern } from "#execution/code-unit";
import { latestProbe } from "#knowledge/probes";
import { validateExternalContractsForUnit } from "#knowledge/external-service-contracts";
import { BRIEF_ROLES, retiredRoleError } from "#agents/roles";
import { isOpenStatus } from "#work/unit-states";
import { listExternalRuns } from "#agents/external-runs";
import { contractBrief, listArchitectureContracts } from "#quality/architecture";

/**
 * Briefs por rol (X4, 5.13.0): lo que cada agente necesita en este momento, y
 * nada más.
 *
 * El orchestrator copiaba su propio contexto al subagente: la unit, el estado,
 * lo que había leído. El subagente recibía más de lo que usaba y el
 * orchestrator gastaba su ventana en redactarlo. Aquí el brief sale del estado
 * persistido, acotado por un presupuesto en bytes, y declara lo que dejó fuera
 * y cómo pedirlo. El índice de memoria llega al iniciar el agente, no se repite.
 *
 * Un brief nombra rutas y rangos de línea; nunca lleva contenido de ficheros.
 * Las rutas de código están dentro de lo que la unit deja leer o escribir;
 * la evidencia generada se cita aparte con ámbito de lectura `visual`.
 */

export { BRIEF_ROLES };

/**
 * Cómo trabaja cualquier subagente (A2, 20.1.0), en una sola fuente: cada brief
 * las lleva como sección y el lanzamiento de un rol sin brief, en su prompt. En
 * #92 un debugger esperó con Monitor y se detuvo y reanudó 22 veces, cada vez
 * con su contexto entero, y varios agentes en paralelo se pararon procesos
 * unos a otros.
 */
export const EXECUTION_RULES = toAgent(() => Object.freeze([
  t("Comandos largos (suites, builds) en primer plano con su timeout; sin Monitor ni esperas en segundo plano: cada reanudación se paga entera."),
  t("Detén sólo los procesos que lanzaste tú, y al acabar cierra los que abriste para probar; un contenedor, con --rm --label nilo.test=$NILO_SESSION_ID."),
]));

/** Las reglas en una línea, para el prompt de un lanzamiento sin brief. */
export const executionRulesLine = () => EXECUTION_RULES.join(" ");

export const DEFAULT_BRIEF_BUDGETS = Object.freeze({ developer: 12_000, "ui-ux": 12_000, auditor: 4_000, debugger: 4_000 });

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

async function developerSections(root, item, run, scope) {
  const brief = await developerBrief({ project: root, id: item.id });
  const architecture = await architectureSection(root, scope);
  const sections = { prompt: brief.prompt, context: brief.context, ...(architecture.length ? { architecture } : {}) };
  return { sections, drop: [], how: {} };
}

/**
 * El contrato de arquitectura de cada app que la unit escribe (A5, 22.8.0): su
 * arquitectura, sus partes, qué puede importar qué, dónde va cada tipo de código
 * y lo protegido. El agente escribe sabiendo la regla que lo juzgará (A4); no se
 * recorta por presupuesto.
 */
async function architectureSection(root, scope) {
  const contracts = await listArchitectureContracts(root);
  const touched = contracts.filter((contract) => scope.write.some((pattern) => contract.app === "." || pattern.startsWith(`${contract.app}/`) || pattern === contract.app));
  return touched.map((contract) => ({ ...contractBrief(contract),
    how: t("el contrato manda sobre la tarea: escribe dentro de su colocación y sus reglas; lo protegido no se toca; lo que no quepa se escala") }));
}

function lastDelivered(run) {
  return [...(run.rounds ?? [])].reverse().find((round) => round.developer) ?? null;
}

const TAIL_CHARS = 600;

/** El resultado de la aceptación para quien juzga: cómo acabó, el final de su salida y dónde está entera. */
function acceptanceSeen(kept) {
  if (!kept) return {};
  const [command] = kept.commands;
  const comparison = kept.acceptance_comparison?.status;
  return { acceptance_run: { exit_code: command.exit_code, output_tail: [command.stdout, command.stderr].filter(Boolean).join("\n").trim().slice(-TAIL_CHARS),
    ...(command.output_file ? { output_file: command.output_file } : {}), ...(comparison ? { comparison } : {}), ran_at: kept.ran_at } };
}

async function auditorSections(root, item, run, scope) {
  if (!run) throw new Error(t`BRIEF-NOT-APPLICABLE: ${item.id} no tiene run de código que auditar`);
  const round = lastDelivered(run);
  const changed = round?.developer?.diff?.changed_paths ?? [];
  const sections = {
    round: run.round,
    candidate: { changed_paths: changed, stat: round?.developer?.diff?.stat ?? null,
      // De esos repos la base no sabe nada: se midieron desde su propia historia (RN1, 1.8.2).
      ...(round?.developer?.diff?.without_before ? { without_before: round.developer.diff.without_before } : {}) },
    // Lo que la unit escribió fuera de su write-set y por qué (L1, 9.0.0): se juzga con la entrega.
    extensions: [...new Map([...(run.rounds ?? []).map((entry) => entry.developer), ...(run.debug_rounds ?? [])]
      .flatMap((delivery) => delivery?.extensions ?? []).map((entry) => [entry.path, entry])).values()],
    checks: run.unit.acceptance.checks,
    acceptance_command: run.unit.acceptance.test_command,
    // La aceptación que Nilo ya corrió sobre esta entrega, antes de llamarlo (JU2, 1.8.4): sin ella juzgaba sin haber visto ninguna prueba.
    ...acceptanceSeen(auditTarget(run).entry?.acceptance_run),
    // Los declarados los escribió el implementador y el arnés no los ejecutó:
    // son una declaración que contrastar, no una prueba. El de `code:run:try`
    // sobre esta misma entrega sí lo corrió el arnés (EF1, 1.3.0).
    direct_tests: (round?.developer?.response?.direct_tests ?? []).map((entry) => ({ command: entry.command, exit_code: entry.exit_code,
      verified: entry.verified_by_harness === true, ...(entry.verified_by_harness ? { source: entry.source } : {}) })),
  };
  if (needsVisualEvidence(item)) {
    const target = auditTarget(run);
    const delivery = target.kind === "debug" ? target.entry : target.entry?.developer;
    const tried = delivery?.response?.direct_tests?.find((entry) => entry.verified_by_harness && entry.source === "code:run:try");
    const evidence = target.entry?.acceptance_run?.commands[0]?.visual_evidence ?? target.entry?.audit?.commands?.[0]?.visual_evidence ?? tried?.visual_evidence;
    // Ámbito de lectura propio: la evidencia generada puede estar fuera del
    // read/write-set del código. No se recorta ni concede permiso de escritura.
    sections.visual_evidence = { scope: "visual", status: "MISSING", directory: run.unit.acceptance.visual_evidence ?? null, paths: [],
      ...evidence, checks: run.unit.acceptance.checks };
  }
  // Cada DIRECT-CANDIDATE abierto se verifica en la auditoría con un check que lo nombra (U3, 9.0.0).
  const open = (await listFindings(root, item.id)).map(({ finding }) => finding)
    .filter((finding) => finding?.body?.classification === "DIRECT-CANDIDATE" && finding.lifecycle?.status === "OPEN");
  if (open.length) {
    sections.open_findings = open.map(({ body }) => ({ finding: body.finding_id, summary: body.summary, paths: body.paths,
      check: { unit: item.id, finding: body.finding_id, status: "PASS|FAIL", observed: "...", evidence: "..." } }));
  }
  const how = { direct_tests: `nilo code:run:show --id ${item.id} --full` };
  return { sections, drop: ["direct_tests", "candidate"], how };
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
  if (!run) throw new Error(t`BRIEF-NOT-APPLICABLE: ${item.id} no tiene run de código que depurar`);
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

/**
 * Lo que otro proveedor hizo para la unit (W2, 21.3.0): cada run ligado, su
 * estado y lo que dejó en su `out/`. Lo de un run que no terminó bien está
 * marcado `partial`: es un borrador, no un insumo. No se recorta: es el
 * insumo que la unit declaró necesitar.
 */
export async function externalBriefSection(root, item) {
  const runs = await listExternalRuns(root, { unit: item.id }, { includeArchived: false });
  if (!item.needs_external && !runs.length) return null;
  return { need: item.needs_external ?? null,
    runs: runs.map((run) => ({ run: run.run_id, provider: run.provider, status: run.status,
      out: `${run.out ?? `.Nilo/runtime/external/${run.run_id}/out`}/`, ...(run.resumed_from ? { resumed_from: run.resumed_from } : {}), last_message: run.last_message_file ?? `.Nilo/runtime/external/${run.run_id}/stdout.log`,
      produced: (run.produced ?? []).map((path) => (run.status === "COMPLETED" ? { path } : { path, partial: true })) })),
    how: t("Lo producido es un insumo: llévalo a tu write-set dentro de tu unit; lo partial es de un run que no terminó bien") };
}

// El agente UI/UX trabaja su unit de código con el mismo ciclo que el developer (R1, 14.0.0).
const BUILDERS = { developer: developerSections, "ui-ux": developerSections, auditor: auditorSections, debugger: debuggerSections };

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
export const roleBrief = async (options) => (await composeBrief(options)).brief;

/** El brief que se entrega a un agente: queda como referencia del siguiente (X1, 1.8.0). Consultarlo por dentro no cuenta. */
export async function deliverBrief(options) {
  const { root, brief, stamps } = await composeBrief(options);
  await rememberBrief(root, { role: brief.role, id: brief.unit.id, stamps });
  return brief;
}

/** Lo que cita un brief: sus rutas, y las decisiones y resultados con su versión. */
async function citedBy(root, item, run, sections, scope) {
  const delivered = run ? lastDelivered(run)?.developer?.diff?.changed_paths ?? [] : [];
  const paths = [...sections.context?.allowed_read_files ?? [], ...sections.candidate?.changed_paths ?? [], ...delivered.filter((path) => allowed(scope, path)),
    ...(sections.line_ranges ?? []).map((reference) => reference.replace(/:\d+$/, ""))];
  const version = (value) => sha256(JSON.stringify(value)).slice(0, 16);
  const decisions = { "la definición de la unit": version(run?.unit ?? item.code_unit ?? [item.goal, item.write_set, item.acceptance]) };
  for (const { mark, request, response } of await interfaceBrief(root, item.id)) decisions[`lo acordado en ${mark.split("@")[0]}`] = version([request, response]);
  for (const round of run?.rounds ?? []) if (round.audit) decisions[t`auditoría de la ronda ${round.round}`] = round.audit.result;
  for (const round of run?.debug_rounds ?? []) decisions[t`diagnóstico ${round.index}`] = round.outcome;
  return { paths, decisions };
}

async function composeBrief({ project = ".", role, id, budget } = {}) {
  if (!BRIEF_ROLES.includes(role)) throw retiredRoleError(role) ?? new Error(t`--role debe ser ${BRIEF_ROLES.join(", ")}`);
  if (typeof id !== "string" || !id) throw usageError(t("brief requiere --id UNIT"));
  const root = await resolveProject(project);
  const { item, initiative_id: initiativeId } = await getWorkItem(root, id);
  const run = await readCodeRun(root, id).catch(() => null);
  const scope = scopeOf(item, run);
  const limit = Number.isInteger(budget) && budget > 0 ? budget : DEFAULT_BRIEF_BUDGETS[role];
  const built = await BUILDERS[role](root, item, run, scope, initiativeId);
  const external = await externalBriefSection(root, item);
  // Lo que se pasa con otras units (CT1, 1.8.0) no se recorta: es contra lo que se escribe y se juzga. Quien implementa lo lee en su `prompt`.
  const interfaces = built.sections.prompt ? [] : await interfaceBrief(root, item.id);
  // Para qué es (PQ1, 1.8.3): quien implementa lo lee en su `prompt`; quien juzga o depura, aquí, y tampoco se recorta.
  const purpose = built.sections.prompt || !run ? null : await purposeBrief(root, run);
  // Y las normas contra las que se juzga lo escrito (NP1, 1.8.3).
  const norms = built.sections.prompt || !run ? null : await normsBrief(root, run);
  const stamps = await stampBrief(root, await citedBy(root, item, run, built.sections, scope));
  const since = await changesSinceBrief(root, { role, id: item.id, stamps });
  // Las reglas de ejecución no se recortan por presupuesto: valen para todo rol (A2, 20.1.0).
  const brief = { role, role_prompt: `.Nilo/prompts/${role}.md`, unit: { id: item.id, status: item.status, goal: item.goal, kind: item.kind ?? null }, ...(purpose ? { purpose } : {}), ...(norms ? { norms } : {}),
    execution_rules: EXECUTION_RULES, own_files: ownFilesRule(item.id), ...(external ? { external } : {}), ...(interfaces.length ? { interfaces } : {}), ...built.sections, ...(since ? { since_previous: since } : {}) };
  const omitted = [];
  for (const section of ["since_previous", ...built.drop]) {
    if (size(brief) <= limit) break;
    if (brief[section] === undefined) continue;
    delete brief[section];
    omitted.push({ section, reason: t("presupuesto"), how: built.how[section] ?? `nilo brief --role ${role} --id ${id} --budget ${limit * 2}` });
  }
  return { root, stamps, brief: { ...brief,
    ...(omitted.length ? { omitted } : {}), budget: { limit, bytes: size(brief), ...(size(brief) > limit ? { exceeded: true } : {}) } } };
}
