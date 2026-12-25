import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { sha256 } from "#core/json";
import { resolveProject } from "#core/paths";
import { p, sameText, stored, t, toAgent } from "#core/texts";
import { readProbe, runProbe } from "#knowledge/probes";
import { appendRun, currentRun, updateRun } from "#knowledge/exploration-runs";
import { INSPECTION_INITIATIVE } from "#knowledge/inspection-runs";
import { explorationOutputs } from "#knowledge/exploration-outputs";
import { writeExplorationReport } from "#knowledge/exploration-report";
import { AUTHORIZE, addQuestions, linkAuthorization, readHumanGate, requireAuthorization } from "#work/human-gate";
import { createComposedUnit } from "#work/work-items";
import { ORCHESTRATOR_ACTOR, creatorOf, planningActor, requirePlanningAuthority } from "#work/planning-authority";
import { readInitiativeTree, locateUnitInTree } from "#work/unit-placement";
import { DIMENSIONS, EXPLORATION_GROUPS, EXPLORATION_GROUP_IDS, annotateExplorationFinding, listExplorationFindings, readExplorationFinding } from "#knowledge/findings-ledger";
import { sentence } from "#knowledge/findings-ledger";
import { projectTree } from "#core/project-boundary";
import { EXPLORATION_INITIATIVE } from "#knowledge/exploration-gate";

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

/** Lo que la initiative de exploración declara (19.0.0): qué resuelve y qué ve el propietario cuando termina. */
const EXPLORATION_DECLARATIONS = Object.freeze({
  initiativePurpose: t("Conocer el proyecto existente y limpiar lo que el propietario autorice"),
  initiativeRelease: t("El informe EXPLORACION.md con los hallazgos y la limpieza autorizada hecha y verificada"),
});
export const EXPLORATION_SCOPE = ".Nilo/exploration";
export function explorerAcceptance(group) {
  const dimensions = EXPLORATION_GROUPS[group].dimensions;
  const probes = [...new Set(dimensions.flatMap((dimension) => DIMENSIONS[dimension].probes))];
  return [
    ...dimensions.map((dimension) => {
      const definition = DIMENSIONS[dimension];
      return t`Dimensión ${dimension}: ${definition.title}. ${definition.categories.length
        ? t`Categorías de detección: ${definition.categories.join(", ")}; cada hallazgo de ellas lleva la evidencia que exige su clase.`
        : t("Sin categoría de detección propia: registra lo vigente y las mejoras, cada uno con su evidencia.")}`;
    }),
    t`Sondas: ${probes.join(", ")} (nilo explore:probe --type TIPO), sólo en esta máquina: otra se inspecciona con el Nilo instalado en ella y publica en el hub (nilo hub:show).`,
    t("Sólo lectura: no escribe fuera de .Nilo/ ni corre comandos que cambien nada; la evidencia sólo admite sondas registradas y ruta:línea."),
    t("Las sondas ven la máquina entera: lo que el proyecto no usa se registra con belongs_to: equipo y relation (qué miraste para saberlo), sin gravedad ni propuesta; en la duda es del proyecto y dices qué falta por comprobar."),
    t("Cada conclusión es un hallazgo: nilo explore:finding --from FILE con su dimension; lo que no se pudo probar va como no-verificado con missing."),
    t("El método está en la guía: nilo guide explore."),
  ];
}

const PLANNING_ACCEPTANCE = toAgent(() => Object.freeze([
  t("Revisa los hallazgos de la corrida (nilo explore:findings) y corrige con nilo explore:finding --id los que no se sostengan."),
  t("Corre nilo explore:classify con tu sesión: Nilo compone el lote del Human-Gate, el informe EXPLORACION.md y las salidas."),
  t("Corre nilo architecture:propose con tu sesión: la arquitectura de cada app sin contrato, y la del ecosistema, va al mismo lote del Human-Gate con sus alternativas."),
  t("Suelta el claim: la unit queda retenida hasta que el propietario responda el lote."),
  t("Con las respuestas, reclámala otra vez y corre nilo explore:apply con tu sesión: crea la limpieza autorizada y su verificación."),
  t("Registra la entrega con nilo history:record."),
]));

/** Lo que no corre: documentos e imágenes, y las reglas de git. Ante la duda, un fichero cuenta como del proyecto que corre. */
const NOT_RUNNABLE = /\.(?:md|mdx|txt|rst|adoc|pdf|docx?|odt|rtf|png|jpe?g|gif|webp|svg|ico)$|(?:^|\/)(?:LICENSE|\.git(?:ignore|attributes|keep))$/i;

/**
 * Los grupos que no tiene sentido abrir (EI2, 1.8.0): en una carpeta sin código
 * ni servicios declarados no hay infraestructura del proyecto, y mirarla sólo
 * listaría lo que la máquina tiene para otras cosas.
 */
export function skippedGroups(root) {
  const runs = projectTree(root).files.some((path) => !NOT_RUNNABLE.test(path));
  return runs ? [] : [{ group: "infraestructura", why: t("porque la carpeta no tiene todavía código ni servicios declarados") }];
}

/**
 * Abre una corrida de exploración con la sesión del orchestrator. Rechaza
 * abrir otra mientras la anterior sigue en el plan.
 */
export async function startExploration({ project = ".", sessionId } = {}) {
  const root = await resolveProject(project);
  if (await readInitiativeTree(root, EXPLORATION_INITIATIVE)) {
    throw new Error(t`EXPLORE-OPEN: la exploración ${EXPLORATION_INITIATIVE} sigue en el plan; termínala antes de abrir otra (nilo next la trabaja)`);
  }
  // Sus hallazgos irían a la pasada de la inspección en curso (I2, 21.7.0): una a la vez.
  if (await readInitiativeTree(root, INSPECTION_INITIATIVE)) {
    throw new Error(t`INSPECT-OPEN: la inspección ${INSPECTION_INITIATIVE} sigue en el plan; termínala antes de abrir la exploración (nilo next la trabaja)`);
  }
  const authority = await requirePlanningAuthority(root, { sessionId, adds: EXPLORATION_INITIATIVE });
  const createdBy = creatorOf(planningActor(authority));
  const units = {};
  let where = null;
  const skipped = skippedGroups(root);
  for (const group of EXPLORATION_GROUP_IDS.filter((id) => !skipped.some((entry) => entry.group === id))) {
    const placement = where
      ? { phase: where.phase.id, block: where.block.id }
      : { ...EXPLORATION_DECLARATIONS, phaseTitle: t("Exploración"), phaseKind: "exploracion", phaseDeliverable: t("Los hallazgos de cada dimensión, cada uno con su evidencia"),
        phaseExitCriteria: t("Cada dimensión registró sus hallazgos o dijo qué no pudo probar"),
        blockTitle: t("Exploradores en paralelo"), blockScope: [EXPLORATION_SCOPE] };
    const unit = await createComposedUnit(root, { goal: t`Explorar ${EXPLORATION_GROUPS[group].title}`, kind: "general", risk: "medium", deliverable: "report",
      assignedRole: "explorer", writeSet: [EXPLORATION_SCOPE], acceptance: explorerAcceptance(group), initiativeId: EXPLORATION_INITIATIVE, ...placement },
    { createdBy });
    units[unit.id] = group;
    where ??= locateUnitInTree((await readInitiativeTree(root, EXPLORATION_INITIATIVE)).tree, unit.id);
  }
  const planning = await createComposedUnit(root, { goal: t("Clasificar los hallazgos y llevar al Human-Gate, en un solo lote, lo que muta y cada mejora"),
    kind: "general", risk: "medium", deliverable: "report", assignedRole: "orchestrator", writeSet: [EXPLORATION_SCOPE], acceptance: [...PLANNING_ACCEPTANCE],
    initiativeId: EXPLORATION_INITIATIVE, phaseTitle: t("Clasificación"), phaseKind: "planeacion",
    phaseDeliverable: t("El lote del Human-Gate y la limpieza autorizada planificada"), phaseExitCriteria: t("El propietario respondió el lote y la limpieza autorizada está en el plan"),
    blockTitle: t("Clasificar y pedir autorización"), blockScope: [EXPLORATION_SCOPE] }, { createdBy });
  const run = await appendRun(root, (runs) => ({ id: `R-${String(runs.length + 1).padStart(3, "0")}`, initiative: EXPLORATION_INITIATIVE, started_at: new Date().toISOString(),
      started_by: createdBy, units, ...(skipped.length ? { skipped } : {}), planning_unit: planning.id, previous: runs.at(-1)?.id ?? null, classified_at: null, applied_at: null }));
  return { run: run.id, initiative: EXPLORATION_INITIATIVE,
    explorers: Object.entries(units).map(([unit, group]) => ({ unit, group, dimensions: [...EXPLORATION_GROUPS[group].dimensions] })),
    ...(skipped.length ? { skipped } : {}), planning_unit: planning.id, next: "nilo next" };
}

/**
 * Quien clasifica y planifica la limpieza (G1 y C1): la sesión del orchestrator
 * (P3, 20.0.0; hasta 19.x, el planner con el claim de la unit de `planeacion` y
 * su delegación). Devuelve la corrida y lo que la unit nueva guarda de quien la
 * creó.
 */
export async function requireClassifier(root, sessionId) {
  const run = await currentRun(root);
  if (!run) throw new Error(t("EXPLORE-NO-RUN: no hay exploración abierta; ábrela con nilo explore"));
  const authority = await requirePlanningAuthority(root, { sessionId, touches: [EXPLORATION_INITIATIVE] });
  return { run, session: authority.session, createdBy: creatorOf(planningActor(authority)) };
}

/** La cabecera de la pregunta de un hallazgo: hasta 12 caracteres, en palabras de todos los días. */
const headers = () => ({ "publicado-sin-registrar": t("Publicado"), "migracion-a-mano": t("Migración"), "ruta-del-proxy": t("Rutas web"),
  "servicio-duplicado": t("Duplicado"), "pieza-sin-uso": t("Sin uso"), "definicion-que-miente": t("Definición"), "programa-cumplido": t("Programa"),
  "programa-peligroso": t("Programa"), "documentacion-que-engana": t("Documentos"), resto: t("Restos"), seguridad: t("Seguridad") });

export const IMPROVEMENT_OPTIONS = Object.freeze({ take: stored("Llevarla al trabajo"), later: stored("Más adelante"), drop: stored("Descartarla") });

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
    return { ...base, kind: "decision", header: t("Mejora"),
      question: t`${sentence(finding.title)}. Prueba: ${sentence(finding.proof)}. ¿La llevamos al trabajo?`,
      options: [{ label: t(IMPROVEMENT_OPTIONS.take), description: t("Entra como pedido al flujo y se planifica") },
        { label: t(IMPROVEMENT_OPTIONS.later), description: t("Queda anotada en el informe, sin pedido por ahora") },
        { label: t(IMPROVEMENT_OPTIONS.drop), description: t("No se hará") }],
      recommended: t(urgent ? IMPROVEMENT_OPTIONS.take : IMPROVEMENT_OPTIONS.later) };
  }
  return { ...base, kind: "authorization", header: headers()[finding.category] ?? t("Limpieza"),
    question: t`${sentence(finding.title)}. Prueba: ${sentence(finding.proof)}. Si se hace: ${sentence(finding.consequence)}. ¿Lo autorizas?` };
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
  if (run.classified_at) throw new Error(t`EXPLORE-CLASSIFIED: ${run.id} ya se clasificó (${run.classified_at}); con las respuestas sigue nilo explore:apply`);
  const findings = await listExplorationFindings(root, { run: run.id });
  const pending = findings.filter(askable);
  const asked = [];
  if (pending.length) {
    const gate = await addQuestions(root, EXPLORATION_INITIATIVE, () => pending.map((finding) => findingQuestion(finding, run.planning_unit)),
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
      then: t`suelta el claim de ${run.planning_unit}; con las respuestas, reclámala y corre nilo explore:apply` }
      : { then: t`nada que preguntar: nilo explore:apply planifica la verificación` }) };
}

/**
 * Los temas de la limpieza en un repo (C1): cada uno es una unit, y su PASS
 * commitea por repo y por tema, sólo las rutas de sus hallazgos (el commit por
 * unit y por repo de 16.0.0).
 */
const REPOSITORY_THEMES = Object.freeze([
  ["proxy", t("la fuente del proxy"), ["ruta-del-proxy"]],
  ["programas", t("los programas"), ["programa-cumplido", "programa-peligroso"]],
  ["definiciones", t("las definiciones de servicios"), ["definicion-que-miente", "servicio-duplicado"]],
  ["documentacion", t("la documentación"), ["documentacion-que-engana"]],
  ["publicado", t("lo publicado sin registrar"), ["publicado-sin-registrar"]],
  ["datos", t("las migraciones aplicadas a mano"), ["migracion-a-mano"]],
  ["seguridad", t("lo que expone secretos"), ["seguridad"]],
  ["restos", t("los restos y las piezas sin uso"), ["resto", "pieza-sin-uso"]],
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

const CLEANUP_FORBIDDEN = toAgent(() => Object.freeze([t("Tocar rutas que no son de un hallazgo autorizado"), t("Editar SQL que ya se aplicó"),
  t("Reconstruir servicios o quitar huérfanos con una lista de servicios desactualizada"), t("Borrar sin la sonda de uso del hallazgo")]));

/** La unit de código que limpia en los repos los hallazgos autorizados de un tema. */
async function repositoryCleanup(root, [theme, title], findings) {
  const writes = await writePatterns(root, findings.flatMap((finding) => finding.paths));
  const verify = `nilo explore:verify ${findings.map((finding) => `--finding ${finding.id}`).join(" ")}`;
  return {
    goal: t`Limpiar en los repositorios ${title}: ${findings.map((finding) => finding.id).join(", ")}`,
    kind: "code",
    // Lo que work:add --from deriva del code_unit, dicho aquí: alcance, aceptación y prueba.
    readSet: writes, writeSet: writes, tests: [verify], acceptance: findings.map((finding) => `${finding.id}: ${finding.title}`),
    codeUnit: {
      title: t`Limpieza de ${title}`,
      objective: { outcome: findings.map((finding) => `${finding.id}: ${finding.action}`).join("; "),
        non_goals: [t("Cambiar lo que el propietario no autorizó"), t("Mejorar el código de paso")] },
      scope: { read_paths: writes, write_paths: writes, forbidden_paths: [], max_files_changed: 200 },
      contract: { inputs: findings.map((finding) => t`${finding.id} (${finding.subject}), autorizado en ${finding.gate.question_id}`),
        outputs: findings.map((finding) => finding.action),
        invariants: [t("Sólo cambian las rutas de los hallazgos autorizados"), t("Cada hallazgo autorizado queda resuelto como dice su acción")],
        edge_cases: findings.filter((finding) => finding.deletes).map((finding) => t`${finding.id} borra: su sonda de uso dijo que nadie lo usa`) },
      implementation_guidance: { required: findings.map((finding) => finding.action), forbidden: [...CLEANUP_FORBIDDEN],
        references: findings.map((finding) => `.Nilo/exploration/findings/${finding.id}.json`) },
      acceptance: { checks: findings.map((finding) => `${finding.id}: ${finding.title}`), test_command: verify },
    },
    executionProfile: { deterministic: true, ambiguity: "low", architecture_dependency: false,
      justification: t`Limpieza de ${theme} acotada a las rutas de hallazgos autorizados y comprobada por su prueba` },
    theme, writes,
  };
}

/** La unit que entrega como programa lo que necesita root o toca producción, datos o algo vivo. */
function productionCleanup(finding) {
  const program = `${PROGRAMS_DIRECTORY}/${finding.id}`;
  return {
    goal: t`Entregar el programa que resuelve ${finding.id} en producción: ${finding.subject}`,
    kind: "general", risk: "high", deliverable: "report", assignedRole: "orchestrator", writeSet: [PROGRAMS_DIRECTORY],
    // La prueba que no lo ejecuta: que el programa es sh válido. Correrlo es del propietario, con root.
    tests: [`sh -n ${program}.sh`],
    acceptance: [
      t`Qué hace: ${finding.action}. Autorizado por el propietario en ${finding.gate.question_id}.`,
      t`Antes del programa, ${program}.diff: lo que cambiaría frente a lo vivo, sin comentarios.`,
      t`El programa, ${program}.sh: idempotente; respalda, prueba (nginx -t o equivalente), recarga y vuelve atrás solo si falla.`,
      t("El auditor rechaza el programa al que le falte el respaldo, la prueba, la recarga o la vuelta atrás."),
      t("El esqueleto está en la guía: nilo guide explore."),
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
    goal: t`Verificar la limpieza autorizada: ${findings.map((finding) => finding.id).join(", ")}`,
    kind: "general", risk: "medium", deliverable: "report", assignedRole: "auditor", writeSet: [EXPLORATION_SCOPE],
    acceptance: [
      smoke.length ? t`Humo, con nilo explore:probe --type http --param url=URL, de cada sitio y API afectados: ${smoke.join(", ")}.`
        : t("Humo, con nilo explore:probe --type http, de cada sitio y API que tocó la limpieza."),
      t`Lo que debía cerrarse ya no llega, por sonda (ports y http): ${findings.map((finding) => `${finding.id} (${finding.subject})`).join("; ")}.`,
      t("Lo durable que se aprendió va a la memoria con nilo memory:add, citando sus fuentes."),
      t("Lo que quedó pendiente lo planifica la sesión del orchestrator como units nuevas; esta unit sólo lo dice en su entrega."),
      t("La vuelta atrás de cada limpieza queda en su hallazgo: nilo explore:finding --id H-NNN --rollback TEXT."),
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
  if (!run.classified_at) throw new Error(t`EXPLORE-NOT-CLASSIFIED: ${run.id} no se clasificó; corre nilo explore:classify`);
  if (run.applied_at) throw new Error(t`EXPLORE-APPLIED: ${run.id} ya se aplicó (${run.applied_at})`);
  const gate = await readHumanGate(root, EXPLORATION_INITIATIVE);
  const asked = (await listExplorationFindings(root, { run: run.id })).filter((finding) => finding.gate);
  const answers = new Map(asked.map((finding) => [finding.id, gate.questions.find((question) => question.id === finding.gate.question_id)]));
  const waiting = asked.filter((finding) => !answers.get(finding.id)?.answer);
  if (waiting.length) {
    throw new Error(t(p`EXPLORE-AWAITING-OWNER: ${waiting.map((finding) => `${finding.id} (${finding.gate.question_id})`).join(", ")} sigue sin respuesta; `,
      p`pregúntalo con nilo human-gate:list --initiative ${EXPLORATION_INITIATIVE}`));
  }
  const choice = (finding) => answers.get(finding.id).answer.choice;
  const authorized = asked.filter((finding) => finding.mutates && sameText(choice(finding), AUTHORIZE));
  const denied = asked.filter((finding) => finding.mutates && !sameText(choice(finding), AUTHORIZE));
  for (const finding of denied) await annotateExplorationFinding(root, finding.id, { decision: "denied" });
  for (const finding of asked.filter((entry) => entry.class === "mejora")) {
    await annotateExplorationFinding(root, finding.id, { decision: sameText(choice(finding), IMPROVEMENT_OPTIONS.take) ? "approved"
      : sameText(choice(finding), IMPROVEMENT_OPTIONS.drop) ? "dropped" : "later" });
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
    const placed = await placeComposed(root, spec, { phaseTitle: t("Limpieza en los repositorios"), phaseKind: "desarrollo",
      phaseDeliverable: t("Los repositorios sin lo que el propietario autorizó quitar"), phaseExitCriteria: t("Cada limpieza autorizada pasó su prueba y se commiteó"),
      blockTitle: t("Limpieza por tema"), blockScope }, where, createdBy);
    where = placed.where;
    await link(placed.unit, findings);
  }
  where = null;
  for (const finding of authorized.filter((entry) => entry.effect !== "repositorio")) {
    const placed = await placeComposed(root, productionCleanup(finding), { phaseTitle: t("Entrega en producción"), phaseKind: "entrega",
      phaseDeliverable: t("Un programa auditado por cada cambio autorizado en producción"),
      phaseExitCriteria: t("Cada programa tiene su diff, su respaldo, su prueba, su recarga y su vuelta atrás"),
      blockTitle: t("Programas de producción"), blockScope: [PROGRAMS_DIRECTORY] }, where, createdBy);
    where = placed.where;
    await link(placed.unit, [finding]);
  }
  // La verificación (C2): sin humo, una limpieza puede dejar caído lo que tocó.
  let verification = null;
  if (authorized.length) {
    const placed = await placeComposed(root, verificationUnit(authorized), { phaseTitle: t("Verificación de la limpieza"), phaseKind: "verificacion",
      phaseDeliverable: t("El humo de lo afectado y el registro de lo que quedó"), phaseExitCriteria: t("Lo afectado responde y lo cerrado ya no llega"),
      blockTitle: t("Humo y registro"), blockScope: [EXPLORATION_SCOPE] }, null, createdBy);
    verification = placed.unit.id;
  }
  const applied = await updateRun(root, run.id, { applied_at: new Date().toISOString(), applied_by: session.session_id, verification_unit: verification });
  await writeExplorationReport({ project: root });
  return { run: applied.id, created, verification, denied: denied.map((finding) => finding.id),
    improvements: asked.filter((finding) => finding.class === "mejora").map((finding) => ({ finding: finding.id, choice: choice(finding) })),
    then: t`registra la entrega de ${run.planning_unit} con nilo history:record` };
}

/**
 * `nilo explore:verify --finding H-NNN` (C1): la aceptación de una unit de
 * limpieza. La autorización sigue respondida (`requireAuthorization`) y el
 * efecto se ve: lo publicado sin registrar sigue igual a lo que corre (se
 * vuelven a correr sus sondas compare) y lo demás cambió o ya no existe.
 */
export async function verifyExploration({ project = ".", findings: ids = [], executor } = {}) {
  const root = await resolveProject(project);
  if (!ids.length) throw new Error(t("EXPLORE-VERIFY: --finding H-NNN (repetible) nombra lo que se limpió"));
  const results = [];
  for (const id of ids) {
    const finding = await readExplorationFinding(root, id);
    const problems = [];
    if (!finding.cleanup_unit) problems.push(t("no tiene unit de limpieza: no se autorizó o no se aplicó"));
    else await requireAuthorization(root, finding.cleanup_unit).catch((error) => problems.push(error.message));
    if (finding.class === "publicado-sin-registrar") {
      for (const evidence of finding.evidence.filter((entry) => entry.type === "compare")) {
        const original = await readProbe(root, evidence.probe);
        // Una sonda tomada por ssh antes de 22.0.0 no se repite desde aquí: esa máquina la repite con su propio Nilo.
        if ((original.host ?? "local") !== "local") {
          problems.push(t`${original.params.file} se comparó en ${original.host} por ssh, que ya no se usa, y desde aquí no se repite: verifícalo con el Nilo instalado en esa máquina`);
          continue;
        }
        const again = await runProbe({ project: root, type: "compare", params: original.params, ...(executor ? { executor } : {}) });
        if (again.summary?.equal !== true) problems.push(t`${original.params.file} ya no es igual a lo que corre (${again.id})`);
      }
    } else {
      for (const evidence of finding.evidence.filter((entry) => entry.file)) {
        const current = await readFile(join(root, evidence.file)).then((bytes) => sha256(bytes)).catch(() => null);
        if (current === evidence.sha256) problems.push(t`${evidence.file} sigue como estaba cuando se registró el hallazgo`);
      }
      if (finding.deletes) {
        for (const path of finding.paths) if (await stat(join(root, path)).then(() => true).catch(() => false)) problems.push(t`${path} sigue existiendo`);
      }
    }
    results.push({ finding: id, ok: problems.length === 0, ...(problems.length ? { problems } : {}) });
  }
  return { ok: results.every((result) => result.ok), results };
}

