import { resolveProject } from "#core/paths";
import { scmFor } from "#core/scm";
import { assertInspectionAllowed } from "#autonomy/machine";
import { t, toAgent } from "#core/texts";
import { createComposedUnit } from "#work/work-items";
import { creatorOf, planningActor, requirePlanningAuthority } from "#work/planning-authority";
import { locateUnitInTree, readInitiativeTree } from "#work/unit-placement";
import { EXPLORATION_GROUPS, listExplorationFindings } from "#knowledge/findings-ledger";
import { EXPLORATION_SCOPE, explorerAcceptance } from "#knowledge/explore";
import { EXPLORATION_INITIATIVE } from "#knowledge/exploration-gate";
import { INSPECTION_INITIATIVE, inspectionBaseline, nextInspectionId, openModelInspection, readInspections, writeInspection } from "#knowledge/inspection-runs";

/**
 * La capa con modelo de la inspección (I2, 21.7.0): los exploradores, sólo
 * sobre lo que cambió desde la línea base y sobre lo que marcó la capa sin
 * modelo. La exploración de 18.0.0 no guarda «hasta dónde se revisó», así que
 * repetirla es volver a pagar el proyecto entero; aquí la línea base es el HEAD
 * de la última pasada con modelo terminada, y se mueve al terminar la nueva.
 *
 * Sin cambios desde la línea base y con la capa sin modelo limpia no se lanza
 * nada. La primera vez no hay línea base: se revisa sólo lo marcado y desde
 * ahí se cuenta, en vez de explorar el proyecto entero, que ya es el trabajo de
 * `nilo explore`.
 */

const PATHS_LISTED = 80;
/** Lo que no es contenido del proyecto: el estado de Nilo y de los agentes cambia en cada sesión. */
const NOT_CONTENT = /^(?:\.Nilo|\.claude|\.codex|\.agents)(?:\/|$)/;

const headOf = async (root) => { try { return await scmFor(root).headId(); } catch { return null; } };

/**
 * El alcance de la próxima pasada con modelo: lo commiteado desde la línea
 * base y lo que la última pasada
 * sin modelo dejó abierto. `empty` dice que no hay nada que mirar.
 */
export async function inspectionScope(root) {
  const baseline = await inspectionBaseline(root);
  const head = await headOf(root);
  let paths = [];
  // Lo commiteado entre la línea base y HEAD: lo que el árbol tiene sin commitear (ficheros locales, trabajo a medias
  // del propietario) no es lo que se revisó ni lo que se entrega, y repetiría la pasada cada día.
  if (baseline && head && head !== baseline.head) {
    try { paths = (await scmFor(root).changedPaths(baseline.head, head)).map((change) => change.path); } catch { paths = []; }
  }
  paths = [...new Set(paths.filter((path) => !NOT_CONTENT.test(path)))].sort();
  const checks = (await readInspections(root)).filter((run) => run.layer === "checks" && run.finished_at).at(-1) ?? null;
  const marked = new Set(checks?.flagged ?? []);
  const flagged = (await listExplorationFindings(root)).filter((finding) => marked.has(finding.id) && finding.status === "open")
    .map((finding) => ({ id: finding.id, title: finding.title, subject: finding.subject, dimension: finding.dimension }));
  return { baseline, head, checks: checks?.id ?? null, paths, flagged, empty: !paths.length && !flagged.length };
}

/** Los grupos de exploradores que el alcance pide: el de código si cambió algo; el de cada dimensión marcada. */
export function scopeGroups(scope) {
  const groups = new Set(scope.paths.length ? ["codigo"] : []);
  for (const finding of scope.flagged) {
    const group = Object.entries(EXPLORATION_GROUPS).find(([, definition]) => definition.dimensions.includes(finding.dimension))?.[0];
    if (group) groups.add(group);
  }
  return Object.keys(EXPLORATION_GROUPS).filter((group) => groups.has(group));
}

/** El brief de un explorador de la inspección: su alcance, y nada fuera de él. */
export function inspectionAcceptance(group, scope) {
  const listed = scope.paths.slice(0, PATHS_LISTED);
  const rest = scope.paths.length - listed.length;
  return [
    t("Inspección diaria, no la exploración completa: revisa sólo este alcance y nada fuera de él."),
    ...(scope.paths.length ? [t`Lo que cambió desde la última inspección (${scope.baseline.head}): ${listed.join(", ")}${rest > 0 ? t` y ${rest} más (lo que cambió desde esa revisión)` : ""}.`] : []),
    ...(scope.flagged.length ? [t`Lo que marcó la capa sin modelo (nilo explore:findings): ${scope.flagged.map((finding) => `${finding.id} (${finding.title})`).join("; ")}.`] : []),
    t("Busca en ese alcance bugs, errores ocultos y fugas; lo que encuentres lo lee y lo decide el propietario, así que title y proof van en palabras de todos los días."),
    ...explorerAcceptance(group),
  ];
}

const TRIAGE_ACCEPTANCE = toAgent(() => Object.freeze([
  t("Revisa los hallazgos de esta pasada (nilo explore:findings) y corrige con nilo explore:finding --id los que no se sostengan."),
  t("Corre nilo inspect:triage con tu sesión: cierra la pasada y deja el resumen de lo que espera la decisión del propietario. No conviertas ningún hallazgo en trabajo: eso lo decide él."),
  t("Registra la entrega con nilo history:record."),
]));

/**
 * `nilo inspect:explore --session-id ID`: abre la pasada con modelo con la
 * sesión del orchestrator. Se niega en una sesión desatendida con la
 * inspección apagada (E1), con la exploración o otra inspección en el plan, y
 * sin nada que mirar no lanza ningún explorador.
 */
export async function startInspectionExplore({ project = ".", sessionId, env = process.env, now = new Date() } = {}) {
  const root = await resolveProject(project);
  await assertInspectionAllowed(root, env, t("la capa con modelo de la inspección"));
  if (await readInitiativeTree(root, INSPECTION_INITIATIVE) || await openModelInspection(root)) {
    throw new Error(t`INSPECT-OPEN: la inspección ${INSPECTION_INITIATIVE} sigue en el plan; termínala antes de abrir otra (nilo next la trabaja)`);
  }
  if (await readInitiativeTree(root, EXPLORATION_INITIATIVE)) {
    throw new Error(t`EXPLORE-OPEN: la exploración ${EXPLORATION_INITIATIVE} sigue en el plan; sus hallazgos y los de la inspección no se mezclan`);
  }
  const scope = await inspectionScope(root);
  if (scope.empty) {
    // La primera vez sin nada marcado: la línea base empieza aquí, sin gastar exploradores.
    if (!scope.baseline && scope.head) {
      await writeInspection(root, { build: (runs) => ({ id: nextInspectionId(runs), layer: "model", started_at: now.toISOString(), head: scope.head,
        baseline: null, paths: [], flagged: [], units: {}, skipped: t("primera línea base"), finished_at: now.toISOString() }) });
    }
    return { status: "skipped", baseline: scope.baseline?.head ?? scope.head,
      why: scope.baseline ? t("sin cambios desde la última inspección y la capa sin modelo limpia: no se lanza ningún explorador")
        : t("primera inspección sin nada marcado: la línea base empieza aquí y la próxima revisa lo que cambie desde ella") };
  }
  const authority = await requirePlanningAuthority(root, { sessionId, adds: INSPECTION_INITIATIVE });
  const createdBy = creatorOf(planningActor(authority));
  const units = {};
  let where = null;
  for (const group of scopeGroups(scope)) {
    const placement = where ? { phase: where.phase.id, block: where.block.id } : {
      initiativePurpose: t("Revisar cada día lo que cambió en el proyecto y lo que falló sin modelo"),
      initiativeRelease: t("Los hallazgos de la pasada y su resumen, a la espera de la decisión del propietario"),
      phaseTitle: t("Inspección"), phaseKind: "exploracion", phaseDeliverable: t("Los hallazgos del alcance de la pasada, cada uno con su evidencia"),
      phaseExitCriteria: t("Cada explorador registró sus hallazgos o dijo qué no pudo probar"), blockTitle: t("Exploradores sobre lo que cambió"), blockScope: [EXPLORATION_SCOPE] };
    const unit = await createComposedUnit(root, { goal: t`Inspeccionar ${EXPLORATION_GROUPS[group].title} en lo que cambió`, kind: "general", risk: "medium",
      deliverable: "report", assignedRole: "explorer", writeSet: [EXPLORATION_SCOPE], acceptance: inspectionAcceptance(group, scope),
      initiativeId: INSPECTION_INITIATIVE, ...placement }, { createdBy });
    units[unit.id] = group;
    where ??= locateUnitInTree((await readInitiativeTree(root, INSPECTION_INITIATIVE)).tree, unit.id);
  }
  const triage = await createComposedUnit(root, { goal: t("Cerrar la pasada de la inspección y dejar su resumen para el propietario"),
    kind: "general", risk: "medium", deliverable: "report", assignedRole: "orchestrator", writeSet: [EXPLORATION_SCOPE], acceptance: [...TRIAGE_ACCEPTANCE],
    initiativeId: INSPECTION_INITIATIVE, phaseTitle: "Triage", phaseKind: "planeacion", phaseDeliverable: t("El resumen de lo que espera la decisión del propietario"),
    phaseExitCriteria: t("Cada hallazgo abierto está en el resumen o ya estaba decidido"), blockTitle: t("Del hallazgo al resumen"), blockScope: [EXPLORATION_SCOPE] },
  { createdBy });
  const run = await writeInspection(root, { build: (runs) => ({ id: nextInspectionId(runs), layer: "model", started_at: now.toISOString(), started_by: createdBy,
    head: scope.head, baseline: scope.baseline?.head ?? null, checks: scope.checks, paths: scope.paths, flagged: scope.flagged.map((finding) => finding.id),
    units, triage_unit: triage.id, finished_at: null }) });
  return { status: "started", inspection: run.id, initiative: INSPECTION_INITIATIVE, baseline: run.baseline, head: run.head,
    scope: { paths: scope.paths.length, flagged: run.flagged }, explorers: Object.entries(units).map(([unit, group]) => ({ unit, group })),
    triage_unit: triage.id, next: "nilo next" };
}

/** Cierra la pasada con modelo en curso: la línea base pasa a su HEAD. La llama el triage (T1). */
export async function closeModelInspection(root, { now = new Date(), by = null } = {}) {
  const open = await openModelInspection(root);
  if (!open) return null;
  return writeInspection(root, { id: open.id, patch: { finished_at: now.toISOString(), ...(by ? { finished_by: by } : {}) } });
}
