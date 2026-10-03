import { INITIATIVE_ID } from "#core/json";
import { unitLocations } from "#work/unit-storage";
import { locateUnitInTree, readInitiativeTree } from "#work/unit-placement";
import { resolveExecutionRoute } from "#work/execution-profile";

/**
 * Lo que el planner recibe al delegarle una initiative: una proyección de sólo
 * lectura de `.Nilo/work/`, no un permiso.
 *
 * El prompt del planner exige Initiative → Phase → Session → Block → Unit, pero
 * la delegación por `planning_context` no le entregaba el árbol ni las
 * dependencias en las que apoyar esa ubicación, así que la elegía a ciegas.
 * Aquí se le entregan, junto con las reglas que el arnés aplicará al persistir.
 *
 * `index.json` y `snapshot.json` van marcados como vistas derivadas: se
 * regeneran desde el árbol y las units, así que escribirlos a mano no cambia el
 * plan y sí lo desincroniza. La proyección no concede escritura alguna.
 */

const MAX_PROJECTED_UNITS = 200;

const RULES = Object.freeze([
  "Toda unit nueva declara initiative, phase, session y block; sin los cuatro no se persiste.",
  "Cada depends_on debe nombrar una unit que ya existe.",
  "Una unit kind=code declara deterministic, ambiguity, architecture_dependency y justification; el arnés deriva archivos, módulos, comando y ruta.",
  "index.json y snapshot.json son vistas derivadas: léelas, no las edites.",
]);

function hierarchy(tree) {
  if (!tree) return null;
  return (tree.phases ?? []).map((phase) => ({
    id: phase.id, title: phase.title,
    sessions: (phase.sessions ?? []).map((session) => ({
      id: session.id, title: session.title,
      blocks: (session.blocks ?? []).map((block) => ({
        id: block.id, title: block.title, ...(block.audit === "block" ? { audit: "block" } : {}),
        units: (block.units ?? []).map((entry) => entry.work_item_id) })),
    })),
  }));
}

export async function buildPlanningProjection(root, planningContext) {
  const valid = INITIATIVE_ID.test(planningContext);
  const found = valid ? await readInitiativeTree(root, planningContext) : null;
  const tree = found?.tree ?? null;
  const entries = [...(await unitLocations(root)).values()]
    .filter((entry) => entry.initiative_id === planningContext)
    .sort((left, right) => left.item.id.localeCompare(right.item.id));
  const units = entries.slice(0, MAX_PROJECTED_UNITS).map(({ item }) => {
    const placement = tree ? locateUnitInTree(tree, item.id) : null;
    return { id: item.id, status: item.status, kind: item.kind ?? null, depends_on: item.depends_on ?? [],
      route: resolveExecutionRoute(item)?.route ?? null,
      placement: placement ? { phase: placement.phase.id, session: placement.session.id, block: placement.block.id } : null };
  });
  return {
    schema_version: "1.0.0",
    read_only: true,
    initiative_id: planningContext,
    sources: [
      { path: ".Nilo/work/work-plan.json", role: "plan" },
      { path: `.Nilo/work/queue/${planningContext}/initiative.json`, role: "tree", present: Boolean(tree) },
      { path: `.Nilo/work/queue/${planningContext}/units/`, role: "units", count: entries.length },
    ],
    derived_views: [
      { path: ".Nilo/work/index.json", editable: false },
      { path: ".Nilo/work/snapshot.json", editable: false },
    ],
    tree: hierarchy(tree),
    units,
    ...(entries.length > MAX_PROJECTED_UNITS ? { truncated: entries.length - MAX_PROJECTED_UNITS } : {}),
    rules: [...RULES],
  };
}
