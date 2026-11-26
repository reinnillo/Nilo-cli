import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { readJson, sha256 } from "#core/json";
import { harnessPaths, resolveProject } from "#core/paths";
import { readProbe, runProbe } from "#knowledge/probes";
import { appendRun, currentRun, updateRun } from "#knowledge/exploration-runs";
import { INSPECTION_INITIATIVE } from "#knowledge/inspection-runs";
import { explorationOutputs } from "#knowledge/exploration-outputs";
import { reportStatus, writeExplorationReport } from "#knowledge/exploration-report";
import { AUTHORIZE, addQuestions, linkAuthorization, pendingQuestions, readHumanGate, requireAuthorization } from "#work/human-gate";
import { createComposedUnit } from "#work/work-items";
import { ORCHESTRATOR_ACTOR, creatorOf, planningActor, requirePlanningAuthority } from "#work/planning-authority";
import { readInitiativeTree, locateUnitInTree } from "#work/unit-placement";
import { DIMENSIONS, EXPLORATION_GROUPS, EXPLORATION_GROUP_IDS, annotateExplorationFinding, listExplorationFindings, readExplorationFinding } from "#knowledge/findings-ledger";

/**
 * `nilo explore` (E2, 18.0.0): el paso que entiende el proyecto contra lo que
 * corre. Hasta 17.0.0 no existía: el análisis tras `init` leía manifiestos y
 * cada unit volvía a descubrir lo mismo.
 *
 * Compone una initiative fija, `exploracion-proyecto`:
 *
 * - la fase `exploracion`, con una unit `report` por dimensión en un mismo
 *   bloque, para lanzarlas en paralelo: cada explorador con sus categorías de
 *   detección, sus sondas y la regla de sólo lectura en su contrato;
 * - la fase `planeacion`, con la unit que clasifica los hallazgos, lleva al
 *   Human-Gate en un solo lote lo que muta y cada mejora (G1) y, con las
 *   respuestas, planifica la limpieza autorizada (C1).
 *
 * Cada corrida queda en `.Nilo/exploration/runs.json`: qué unit explora qué
 * dimensión y cuál clasifica. Repetirla abre otra corrida que se compara con
 * la anterior (S2).
 */

export const EXPLORATION_INITIATIVE = "exploracion-proyecto";
/** Lo que la initiative de exploración declara (19.0.0): qué resuelve y qué ve el propietario cuando termina. */
const EXPLORATION_DECLARATIONS = Object.freeze({
  initiativePurpose: "Conocer el proyecto existente y limpiar lo que el propietario autorice",
  initiativeRelease: "El informe EXPLORACION.md con los hallazgos y la limpieza autorizada hecha y verificada",
});
export const EXPLORATION_SCOPE = ".Nilo/exploration";
export function explorerAcceptance(group) {
  const dimensions = EXPLORATION_GROUPS[group].dimensions;
  const probes = [...new Set(dimensions.flatMap((dimension) => DIMENSIONS[dimension].probes))];
  return [
    ...dimensions.map((dimension) => {
      const definition = DIMENSIONS[dimension];
      return `Dimensión ${dimension}: ${definition.title}. ${definition.categories.length
        ? `Categorías de detección: ${definition.categories.join(", ")}; cada hallazgo de ellas lleva la evidencia que exige su clase.`
        : "Sin categoría de detección propia: registra lo vigente y las mejoras, cada uno con su evidencia."}`;
    }),
    `Sondas: ${probes.join(", ")} (nilo explore:probe --type TIPO), sólo en esta máquina: otra se inspecciona con su propio Nilo y publica en el hub (nilo hub:show).`,
    "Sólo lectura: no escribe fuera de .Nilo/ ni corre comandos que cambien nada; la evidencia sólo admite sondas registradas y ruta:línea.",
    "Cada conclusión es un hallazgo: nilo explore:finding --from FILE con su dimension; lo que no se pudo probar va como no-verificado con missing.",
    "El método está en la guía: nilo guide explore.",
  ];
}

const PLANNING_ACCEPTANCE = Object.freeze([
  "Revisa los hallazgos de la corrida (nilo explore:findings) y corrige con nilo explore:finding --id los que no se sostengan.",
  "Corre nilo explore:classify con tu sesión: Nilo compone el lote del Human-Gate, el informe EXPLORACION.md y las salidas.",
  "Corre nilo architecture:propose con tu sesión: la arquitectura de cada app sin contrato, y la del ecosistema, va al mismo lote del Human-Gate con sus alternativas.",
  "Suelta el claim: la unit queda retenida hasta que el propietario responda el lote.",
  "Con las respuestas, reclámala otra vez y corre nilo explore:apply con tu sesión: crea la limpieza autorizada y su verificación.",
  "Registra la entrega con nilo history:record.",
]);

/**
 * Abre una corrida de exploración con la sesión del orchestrator. Rechaza
 * abrir otra mientras la anterior sigue en el plan.
 */
export async function startExploration({ project = ".", sessionId } = {}) {
  const root = await resolveProject(project);
  if (await readInitiativeTree(root, EXPLORATION_INITIATIVE)) {
    throw new Error(`EXPLORE-OPEN: la exploración ${EXPLORATION_INITIATIVE} sigue en el plan; termínala antes de abrir otra (nilo next la trabaja)`);
  }
  // Sus hallazgos irían a la pasada de la inspección en curso (I2, 21.7.0): una a la vez.
  if (await readInitiativeTree(root, INSPECTION_INITIATIVE)) {
    throw new Error(`INSPECT-OPEN: la inspección ${INSPECTION_INITIATIVE} sigue en el plan; termínala antes de abrir la exploración (nilo next la trabaja)`);
  }
  const authority = await requirePlanningAuthority(root, { sessionId, adds: EXPLORATION_INITIATIVE });
  const createdBy = creatorOf(planningActor(authority));
  const units = {};
  let where = null;
  for (const group of EXPLORATION_GROUP_IDS) {
    const placement = where
      ? { phase: where.phase.id, block: where.block.id }
      : { ...EXPLORATION_DECLARATIONS, phaseTitle: "Exploración", phaseKind: "exploracion", phaseDeliverable: "Los hallazgos de cada dimensión, cada uno con su evidencia",
        phaseExitCriteria: "Cada dimensión registró sus hallazgos o dijo qué no pudo probar",
        blockTitle: "Exploradores en paralelo", blockScope: [EXPLORATION_SCOPE] };
    const unit = await createComposedUnit(root, { goal: `Explorar ${EXPLORATION_GROUPS[group].title}`, kind: "general", risk: "medium", deliverable: "report",
      assignedRole: "explorer", writeSet: [EXPLORATION_SCOPE], acceptance: explorerAcceptance(group), initiativeId: EXPLORATION_INITIATIVE, ...placement },
    { createdBy });
    units[unit.id] = group;
    where ??= locateUnitInTree((await readInitiativeTree(root, EXPLORATION_INITIATIVE)).tree, unit.id);
  }
  const planning = await createComposedUnit(root, { goal: "Clasificar los hallazgos y llevar al Human-Gate, en un solo lote, lo que muta y cada mejora",
    kind: "general", risk: "medium", deliverable: "report", assignedRole: "orchestrator", writeSet: [EXPLORATION_SCOPE], acceptance: [...PLANNING_ACCEPTANCE],
    initiativeId: EXPLORATION_INITIATIVE, phaseTitle: "Clasificación", phaseKind: "planeacion",
    phaseDeliverable: "El lote del Human-Gate y la limpieza autorizada planificada", phaseExitCriteria: "El propietario respondió el lote y la limpieza autorizada está en el plan",
    blockTitle: "Clasificar y pedir autorización", blockScope: [EXPLORATION_SCOPE] }, { createdBy });
  const run = await appendRun(root, (runs) => ({ id: `R-${String(runs.length + 1).padStart(3, "0")}`, initiative: EXPLORATION_INITIATIVE, started_at: new Date().toISOString(),
      started_by: createdBy, units, planning_unit: planning.id, previous: runs.at(-1)?.id ?? null, classified_at: null, applied_at: null }));
  return { run: run.id, initiative: EXPLORATION_INITIATIVE,
    explorers: Object.entries(units).map(([unit, group]) => ({ unit, group, dimensions: [...EXPLORATION_GROUPS[group].dimensions] })),
    planning_unit: planning.id, next: "nilo next" };
}

/**
 * Quien clasifica y planifica la limpieza (G1 y C1): la sesión del orchestrator
 * (P3, 20.0.0; hasta 19.x, el planner con el claim de la unit de `planeacion` y
 * su delegación). Devuelve la corrida y lo que la unit nueva guarda de quien la
 * creó.
 */
export async function requireClassifier(root, sessionId) {
  const run = await currentRun(root);
  if (!run) throw new Error("EXPLORE-NO-RUN: no hay exploración abierta; ábrela con nilo explore");
  const authority = await requirePlanningAuthority(root, { sessionId, touches: [EXPLORATION_INITIATIVE] });
  return { run, session: authority.session, createdBy: creatorOf(planningActor(authority)) };
}

/** La cabecera de la pregunta de un hallazgo: hasta 12 caracteres, en palabras de todos los días. */
const HEADERS = Object.freeze({ "publicado-sin-registrar": "Publicado", "migracion-a-mano": "Migración", "ruta-del-proxy": "Rutas web",
  "servicio-duplicado": "Duplicado", "pieza-sin-uso": "Sin uso", "definicion-que-miente": "Definición", "programa-cumplido": "Programa",
  "programa-peligroso": "Programa", "documentacion-que-engana": "Documentos", resto: "Restos", seguridad: "Seguridad" });

export const IMPROVEMENT_OPTIONS = Object.freeze({ take: "Llevarla al trabajo", later: "Más adelante", drop: "Descartarla" });

const sentence = (value) => String(value ?? "").trim().replace(/[.\s]+$/, "");
/** La clave de su pregunta: por ella Nilo la reencuentra (las claves del gate van en minúsculas). */
export const findingKey = (finding) => `explore:${finding.id.toLowerCase()}`;

/**
 * La pregunta de un hallazgo, compuesta por Nilo de sus campos: qué es, la
 * prueba y qué pasa si se hace. Una que muta es una autorización; una mejora,
 * una decisión. Las dos retienen la unit de clasificación hasta la respuesta.
 */
export function findingQuestion(finding, planningUnit) {
  const base = { key: findingKey(finding), affects: [planningUnit], needed_before: "work" };
  if (finding.class === "mejora") {
    const urgent = ["critica", "alta"].includes(finding.severity);
    return { ...base, kind: "decision", header: "Mejora",
      question: `${sentence(finding.title)}. Prueba: ${sentence(finding.proof)}. ¿La llevamos al trabajo?`,
      options: [{ label: IMPROVEMENT_OPTIONS.take, description: "Entra como pedido al flujo y se planifica" },
        { label: IMPROVEMENT_OPTIONS.later, description: "Queda anotada en el informe, sin pedido por ahora" },
        { label: IMPROVEMENT_OPTIONS.drop, description: "No se hará" }],
      recommended: urgent ? IMPROVEMENT_OPTIONS.take : IMPROVEMENT_OPTIONS.later };
  }
  return { ...base, kind: "authorization", header: HEADERS[finding.category] ?? "Limpieza",
    question: `${sentence(finding.title)}. Prueba: ${sentence(finding.proof)}. Si se hace: ${sentence(finding.consequence)}. ¿Lo autorizas?` };
}

/** Lo que llega al Human-Gate: lo que muta y cada mejora, y todavía no se preguntó. */
const askable = (finding) => !finding.gate && (finding.mutates || finding.class === "mejora");

/**
 * `nilo explore:classify` (G1, 18.0.0): lleva al Human-Gate, en un solo lote,
 * cada hallazgo de la corrida que borra datos, apaga algo vivo, toca
 * producción o cambia un repo, y cada mejora. Hasta 17.0.0 una autorización se
 * pedía al ejecutar (`requireAuthorization`), de una en una y sin la prueba:
 * una limpieza de veinte piezas llegaba al propietario a goteo. Ahora todas
 * salen juntas, y la unit de cada una nace sólo si se concede (C1).
 */
export async function classifyExploration({ project = ".", sessionId } = {}) {
  const root = await resolveProject(project);
  const { run, session } = await requireClassifier(root, sessionId);
  if (run.classified_at) throw new Error(`EXPLORE-CLASSIFIED: ${run.id} ya se clasificó (${run.classified_at}); con las respuestas sigue nilo explore:apply`);
  const findings = await listExplorationFindings(root, { run: run.id });
  const pending = findings.filter(askable);
  const asked = [];
  if (pending.length) {
    const gate = await addQuestions(root, EXPLORATION_INITIATIVE, pending.map((finding) => findingQuestion(finding, run.planning_unit)),
      { source: "nilo", openedBy: { role: "orchestrator", agent_id: ORCHESTRATOR_ACTOR, session_id: session.session_id } });
    for (const finding of pending) {
      const question = gate.questions.find((entry) => entry.key === findingKey(finding) && !entry.answer);
      await annotateExplorationFinding(root, finding.id, { gate: { initiative: EXPLORATION_INITIATIVE, question_id: question.id, kind: question.kind } });
      asked.push({ finding: finding.id, question: question.id, kind: question.kind });
    }
  }
  // Lo descubierto llega a donde el flujo lo lee (S1): memoria, validaciones, despliegue e interfaz.
  const outputs = await explorationOutputs(root, run.id);
  const classified = await updateRun(root, run.id, { classified_at: new Date().toISOString(), classified_by: session.session_id, outputs });
  // El informe sale ya con el lote (S2): con él la exploración deja de retener el resto del trabajo (F1).
  const report = await writeExplorationReport({ project: root });
  return { run: classified.id, findings: findings.length, asked, outputs, report: report.file,
    ...(asked.length ? { human_gate: `nilo human-gate:list --initiative ${EXPLORATION_INITIATIVE}`,
      then: `suelta el claim de ${run.planning_unit}; con las respuestas, reclámala y corre nilo explore:apply` }
      : { then: `nada que preguntar: nilo explore:apply planifica la verificación` }) };
}

/**
 * Los temas de la limpieza en un repo (C1): cada uno es una unit, y su PASS
 * commitea por repo y por tema, sólo las rutas de sus hallazgos (el commit por
 * unit y por repo de 16.0.0).
 */
const REPOSITORY_THEMES = Object.freeze([
  ["proxy", "la fuente del proxy", ["ruta-del-proxy"]],
  ["programas", "los programas", ["programa-cumplido", "programa-peligroso"]],
  ["definiciones", "las definiciones de servicios", ["definicion-que-miente", "servicio-duplicado"]],
  ["documentacion", "la documentación", ["documentacion-que-engana"]],
  ["publicado", "lo publicado sin registrar", ["publicado-sin-registrar"]],
  ["datos", "las migraciones aplicadas a mano", ["migracion-a-mano"]],
  ["seguridad", "lo que expone secretos", ["seguridad"]],
  ["restos", "los restos y las piezas sin uso", ["resto", "pieza-sin-uso"]],
]);

const themeOf = (finding) => REPOSITORY_THEMES.find(([, , categories]) => categories.includes(finding.category)) ?? REPOSITORY_THEMES.at(-1);

/** Las rutas de escritura de un hallazgo: un directorio se cubre entero. */
async function writePatterns(root, paths) {
  const patterns = [];
  for (const path of paths) {
    const directory = await stat(join(root, path)).then((entry) => entry.isDirectory()).catch(() => false);
    patterns.push(directory ? `${path}/**` : path);
  }
  return [...new Set(patterns)].sort();
}

export const PROGRAMS_DIRECTORY = ".Nilo/exploration/programs";

const CLEANUP_FORBIDDEN = Object.freeze(["Tocar rutas que no son de un hallazgo autorizado", "Editar SQL que ya se aplicó",
  "Reconstruir servicios o quitar huérfanos con una lista de servicios desactualizada", "Borrar sin la sonda de uso del hallazgo"]);

/** La unit de código que limpia en los repos los hallazgos autorizados de un tema. */
async function repositoryCleanup(root, [theme, title], findings) {
  const writes = await writePatterns(root, findings.flatMap((finding) => finding.paths));
  const verify = `nilo explore:verify ${findings.map((finding) => `--finding ${finding.id}`).join(" ")}`;
  return {
    goal: `Limpiar en los repositorios ${title}: ${findings.map((finding) => finding.id).join(", ")}`,
    kind: "code",
    // Lo que work:add --from deriva del code_unit, dicho aquí: alcance, aceptación y prueba.
    readSet: writes, writeSet: writes, tests: [verify], acceptance: findings.map((finding) => `${finding.id}: ${finding.title}`),
    codeUnit: {
      title: `Limpieza de ${title}`,
      objective: { outcome: findings.map((finding) => `${finding.id}: ${finding.action}`).join("; "),
        non_goals: ["Cambiar lo que el propietario no autorizó", "Mejorar el código de paso"] },
      scope: { read_paths: writes, write_paths: writes, forbidden_paths: [], max_files_changed: 200 },
      contract: { inputs: findings.map((finding) => `${finding.id} (${finding.subject}), autorizado en ${finding.gate.question_id}`),
        outputs: findings.map((finding) => finding.action),
        invariants: ["Sólo cambian las rutas de los hallazgos autorizados", "Cada hallazgo autorizado queda resuelto como dice su acción"],
        edge_cases: findings.filter((finding) => finding.deletes).map((finding) => `${finding.id} borra: su sonda de uso dijo que nadie lo usa`) },
      implementation_guidance: { required: findings.map((finding) => finding.action), forbidden: [...CLEANUP_FORBIDDEN],
        references: findings.map((finding) => `.Nilo/exploration/findings/${finding.id}.json`) },
      acceptance: { checks: findings.map((finding) => `${finding.id}: ${finding.title}`), test_command: verify },
    },
    executionProfile: { deterministic: true, ambiguity: "low", architecture_dependency: false,
      justification: `Limpieza de ${theme} acotada a las rutas de hallazgos autorizados y comprobada por su prueba` },
    theme, writes,
  };
}

/** La unit que entrega como programa lo que necesita root o toca producción, datos o algo vivo. */
function productionCleanup(finding) {
  const program = `${PROGRAMS_DIRECTORY}/${finding.id}`;
  return {
    goal: `Entregar el programa que resuelve ${finding.id} en producción: ${finding.subject}`,
    kind: "general", risk: "high", deliverable: "report", assignedRole: "orchestrator", writeSet: [PROGRAMS_DIRECTORY],
    // La prueba que no lo ejecuta: que el programa es sh válido. Correrlo es del propietario, con root.
    tests: [`sh -n ${program}.sh`],
    acceptance: [
      `Qué hace: ${finding.action}. Autorizado por el propietario en ${finding.gate.question_id}.`,
      `Antes del programa, ${program}.diff: lo que cambiaría frente a lo vivo, sin comentarios.`,
      `El programa, ${program}.sh: idempotente; respalda, prueba (nginx -t o equivalente), recarga y vuelve atrás solo si falla.`,
      "El auditor rechaza el programa al que le falte el respaldo, la prueba, la recarga o la vuelta atrás.",
      "El esqueleto está en la guía: nilo guide explore.",
    ],
  };
}

/**
 * La unit que verifica la limpieza (C2, 18.0.0), del auditor: el humo de cada
 * sitio y API afectados por sonda, y que lo que debía cerrarse ya no llega. Lo
 * durable va a la memoria, lo pendiente a units y la vuelta atrás que quedó, al
 * hallazgo.
 */
function verificationUnit(findings) {
  const smoke = [...new Set(findings.flatMap((finding) => finding.smoke ?? []))];
  return {
    goal: `Verificar la limpieza autorizada: ${findings.map((finding) => finding.id).join(", ")}`,
    kind: "general", risk: "medium", deliverable: "report", assignedRole: "auditor", writeSet: [EXPLORATION_SCOPE],
    acceptance: [
      smoke.length ? `Humo, con nilo explore:probe --type http --param url=URL, de cada sitio y API afectados: ${smoke.join(", ")}.`
        : "Humo, con nilo explore:probe --type http, de cada sitio y API que tocó la limpieza.",
      `Lo que debía cerrarse ya no llega, por sonda (ports y http): ${findings.map((finding) => `${finding.id} (${finding.subject})`).join("; ")}.`,
      "Lo durable que se aprendió va a la memoria con nilo memory:add, citando sus fuentes.",
      "Lo que quedó pendiente lo planifica la sesión del orchestrator como units nuevas; esta unit sólo lo dice en su entrega.",
      "La vuelta atrás de cada limpieza queda en su hallazgo: nilo explore:finding --id H-NNN --rollback TEXT.",
    ],
  };
}

/** Coloca una unit compuesta: la primera abre su fase y su bloque, las siguientes van en ellos. */
async function placeComposed(root, spec, opening, where, createdBy) {
  const placement = where ? { phase: where.phase.id, block: where.block.id } : opening;
  const unit = await createComposedUnit(root, { ...spec, initiativeId: EXPLORATION_INITIATIVE, ...placement }, { createdBy });
  return { unit, where: where ?? locateUnitInTree((await readInitiativeTree(root, EXPLORATION_INITIATIVE)).tree, unit.id) };
}

/**
 * `nilo explore:apply` (C1, 18.0.0): con el lote respondido, la limpieza
 * autorizada entra al plan de la misma initiative.
 *
 * - Lo que cambia un repo: una unit de código por tema, en `desarrollo`, con
 *   las rutas de sus hallazgos. Su aceptación es `nilo explore:verify`.
 * - Lo que toca producción, datos o algo vivo: una unit en `entrega` por
 *   hallazgo, que entrega su programa y su diff, y que audita el auditor.
 *
 * Cada unit nace ligada a sus preguntas (`linkAuthorization`) y se comprueba con
 * `requireAuthorization`. Una autorización denegada no crea nada; una mejora
 * aprobada queda como pedido para el flujo.
 */
export async function applyExploration({ project = ".", sessionId } = {}) {
  const root = await resolveProject(project);
  const { run, session, createdBy } = await requireClassifier(root, sessionId);
  if (!run.classified_at) throw new Error(`EXPLORE-NOT-CLASSIFIED: ${run.id} no se clasificó; corre nilo explore:classify`);
  if (run.applied_at) throw new Error(`EXPLORE-APPLIED: ${run.id} ya se aplicó (${run.applied_at})`);
  const gate = await readHumanGate(root, EXPLORATION_INITIATIVE);
  const asked = (await listExplorationFindings(root, { run: run.id })).filter((finding) => finding.gate);
  const answers = new Map(asked.map((finding) => [finding.id, gate.questions.find((question) => question.id === finding.gate.question_id)]));
  const waiting = asked.filter((finding) => !answers.get(finding.id)?.answer);
  if (waiting.length) {
    throw new Error(`EXPLORE-AWAITING-OWNER: ${waiting.map((finding) => `${finding.id} (${finding.gate.question_id})`).join(", ")} sigue sin respuesta; `
      + `pregúntalo con nilo human-gate:list --initiative ${EXPLORATION_INITIATIVE}`);
  }
  const choice = (finding) => answers.get(finding.id).answer.choice;
  const authorized = asked.filter((finding) => finding.mutates && choice(finding) === AUTHORIZE);
  const denied = asked.filter((finding) => finding.mutates && choice(finding) !== AUTHORIZE);
  for (const finding of denied) await annotateExplorationFinding(root, finding.id, { decision: "denied" });
  for (const finding of asked.filter((entry) => entry.class === "mejora")) {
    await annotateExplorationFinding(root, finding.id, { decision: choice(finding) === IMPROVEMENT_OPTIONS.take ? "approved"
      : choice(finding) === IMPROVEMENT_OPTIONS.drop ? "dropped" : "later" });
  }
  const created = [];
  const link = async (unit, findings) => {
    for (const finding of findings) {
      await linkAuthorization(root, EXPLORATION_INITIATIVE, finding.gate.question_id, unit.id);
      await annotateExplorationFinding(root, finding.id, { decision: "authorized", cleanup_unit: unit.id });
    }
    const authorization = await requireAuthorization(root, unit.id);
    created.push({ unit: unit.id, findings: findings.map((finding) => finding.id), authorization: authorization.question_id });
  };
  const repository = authorized.filter((finding) => finding.effect === "repositorio");
  const specs = [];
  for (const theme of REPOSITORY_THEMES) {
    const findings = repository.filter((finding) => themeOf(finding) === theme);
    if (findings.length) specs.push([await repositoryCleanup(root, theme, findings), findings]);
  }
  const blockScope = [...new Set(specs.flatMap(([spec]) => spec.writes))].sort();
  let where = null;
  for (const [{ theme: _theme, writes: _writes, ...spec }, findings] of specs) {
    const placed = await placeComposed(root, spec, { phaseTitle: "Limpieza en los repositorios", phaseKind: "desarrollo",
      phaseDeliverable: "Los repositorios sin lo que el propietario autorizó quitar", phaseExitCriteria: "Cada limpieza autorizada pasó su prueba y se commiteó",
      blockTitle: "Limpieza por tema", blockScope }, where, createdBy);
    where = placed.where;
    await link(placed.unit, findings);
  }
  where = null;
  for (const finding of authorized.filter((entry) => entry.effect !== "repositorio")) {
    const placed = await placeComposed(root, productionCleanup(finding), { phaseTitle: "Entrega en producción", phaseKind: "entrega",
      phaseDeliverable: "Un programa auditado por cada cambio autorizado en producción",
      phaseExitCriteria: "Cada programa tiene su diff, su respaldo, su prueba, su recarga y su vuelta atrás",
      blockTitle: "Programas de producción", blockScope: [PROGRAMS_DIRECTORY] }, where, createdBy);
    where = placed.where;
    await link(placed.unit, [finding]);
  }
  // La verificación (C2): sin humo, una limpieza puede dejar caído lo que tocó.
  let verification = null;
  if (authorized.length) {
    const placed = await placeComposed(root, verificationUnit(authorized), { phaseTitle: "Verificación de la limpieza", phaseKind: "verificacion",
      phaseDeliverable: "El humo de lo afectado y el registro de lo que quedó", phaseExitCriteria: "Lo afectado responde y lo cerrado ya no llega",
      blockTitle: "Humo y registro", blockScope: [EXPLORATION_SCOPE] }, null, createdBy);
    verification = placed.unit.id;
  }
  const applied = await updateRun(root, run.id, { applied_at: new Date().toISOString(), applied_by: session.session_id, verification_unit: verification });
  await writeExplorationReport({ project: root });
  return { run: applied.id, created, verification, denied: denied.map((finding) => finding.id),
    improvements: asked.filter((finding) => finding.class === "mejora").map((finding) => ({ finding: finding.id, choice: choice(finding) })),
    then: `registra la entrega de ${run.planning_unit} con nilo history:record` };
}

/**
 * `nilo explore:verify --finding H-NNN` (C1): la aceptación de una unit de
 * limpieza. La autorización sigue respondida (`requireAuthorization`) y el
 * efecto se ve: lo publicado sin registrar sigue igual a lo que corre (se
 * vuelven a correr sus sondas compare) y lo demás cambió o ya no existe.
 */
export async function verifyExploration({ project = ".", findings: ids = [], executor } = {}) {
  const root = await resolveProject(project);
  if (!ids.length) throw new Error("EXPLORE-VERIFY: --finding H-NNN (repetible) nombra lo que se limpió");
  const results = [];
  for (const id of ids) {
    const finding = await readExplorationFinding(root, id);
    const problems = [];
    if (!finding.cleanup_unit) problems.push("no tiene unit de limpieza: no se autorizó o no se aplicó");
    else await requireAuthorization(root, finding.cleanup_unit).catch((error) => problems.push(error.message));
    if (finding.class === "publicado-sin-registrar") {
      for (const evidence of finding.evidence.filter((entry) => entry.type === "compare")) {
        const original = await readProbe(root, evidence.probe);
        // Una sonda tomada por ssh antes de 22.0.0 no se repite desde aquí: esa máquina la repite con su propio Nilo.
        if ((original.host ?? "local") !== "local") {
          problems.push(`${original.params.file} se comparó en ${original.host} por ssh (antes de 22.0.0) y desde aquí no se repite: verifícalo con el Nilo de esa máquina`);
          continue;
        }
        const again = await runProbe({ project: root, type: "compare", params: original.params, ...(executor ? { executor } : {}) });
        if (again.summary?.equal !== true) problems.push(`${original.params.file} ya no es igual a lo que corre (${again.id})`);
      }
    } else {
      for (const evidence of finding.evidence.filter((entry) => entry.file)) {
        const current = await readFile(join(root, evidence.file)).then((bytes) => sha256(bytes)).catch(() => null);
        if (current === evidence.sha256) problems.push(`${evidence.file} sigue como estaba cuando se registró el hallazgo`);
      }
      if (finding.deletes) {
        for (const path of finding.paths) if (await stat(join(root, path)).then(() => true).catch(() => false)) problems.push(`${path} sigue existiendo`);
      }
    }
    results.push({ finding: id, ok: problems.length === 0, ...(problems.length ? { problems } : {}) });
  }
  return { ok: results.every((result) => result.ok), results };
}

/**
 * Lo que la exploración pide al flujo (F1, 18.0.0), para `next`:
 *
 * - `required`: una instalación nueva (`exploration.mandatory`, que fija `init`)
 *   sin informe sólo trabaja la exploración. Con el informe escrito, la
 *   limpieza pendiente es trabajo como cualquier otro y no retiene nada.
 * - `proposed`: en una instalación anterior, o sin corrida, se propone sin
 *   parar lo que está en curso.
 * - lo que espera al planner (`apply`), el informe viejo (`stale`) y las
 *   mejoras aprobadas que todavía no son un pedido (`requests`).
 */
export async function explorationGate(root) {
  const config = await readJson(harnessPaths(root).config).catch(() => null);
  const mandatory = config?.exploration?.mandatory === true;
  const report = await reportStatus(root);
  const open = Boolean(await readInitiativeTree(root, EXPLORATION_INITIATIVE));
  const run = await currentRun(root);
  const findings = await listExplorationFindings(root);
  const pending = new Set(pendingQuestions(await readHumanGate(root, EXPLORATION_INITIATIVE)).map((question) => question.id));
  const asked = run ? findings.filter((finding) => finding.run === run.id && finding.gate) : [];
  return { mandatory, required: mandatory && !report.exists, open, report, run: run?.id ?? null,
    apply: Boolean(open && run?.classified_at && !run.applied_at && asked.every((finding) => !pending.has(finding.gate.question_id))) ? run.planning_unit : null,
    requests: findings.filter((finding) => finding.decision === "approved" && !finding.request)
      .map((finding) => ({ finding: finding.id, title: finding.title, record: `nilo explore:finding --id ${finding.id} --request SLUG` })) };
}
