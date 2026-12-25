import { either, p, t } from "#core/texts";
import { buildWorkspaceGraph } from "#execution/workspace-graph";
import { commandNames } from "#execution/operation-cwd";
import { isWholeProjectPattern, patternsIntersect } from "#execution/code-unit";
import { dependencyRefs } from "#work/dependency-refs";
import { isOpenStatus } from "#work/unit-states";
import { unitLocations } from "#work/unit-storage";
import { resolveProject } from "#core/paths";

/**
 * La revisión del plan (PL1, 1.5.0): lo que una unit sola no deja ver y el plan
 * entero sí. El lote decidía qué units van juntas sólo por el solape de sus
 * write-sets, y la revisión de la definición miraba cada unit por separado; la
 * aceptación lee mucho más que el write-set, así que dos units con la misma
 * suite se daban por independientes y una fallaba por lo que la otra cambiaba.
 *
 * Señales, todas de una unit de código abierta frente a las demás abiertas de su
 * initiative:
 * - `acceptance-broad`: su aceptación corre desde la raíz (como corre siempre la
 *   aceptación) sin nombrar el paquete de su write-set, que es más estrecho.
 * - `acceptance-collision`: otra unit no ordenada con ella, con write-set
 *   disjunto, se juzga con el mismo comando: cada una puede fallar por lo que la
 *   otra cambia a la vez.
 * - `acceptance-template`: el mismo comando en más de `TEMPLATE_LIMIT` units.
 * - `missing-dependency`: lee lo que escribe otra con la que no está ordenada.
 *
 * Avisan en riesgo bajo y medio. En `high`, `critical` y `l5` las de
 * `PLAN_LINT_BLOCKING` rechazan el registro salvo justificación en el
 * `execution_profile`: `acceptance.isolated` (la aceptación no lee lo de las
 * demás) o `independent_of` (no depende de lo que escribe esa unit).
 */

export const PLAN_LINT_BLOCKING = Object.freeze(["acceptance-broad", "acceptance-collision", "missing-dependency"]);
/** Todas las señales: las que bloquean en riesgo alto y la que sólo avisa. Una unit guarda las de su registro (`plan_signals`). */
export const PLAN_LINT_SIGNALS = Object.freeze([...PLAN_LINT_BLOCKING, "acceptance-template"]);
export const PLAN_LINT_STRICT_RISKS = Object.freeze(["high", "critical", "l5"]);
export const TEMPLATE_LIMIT = 3;

/** El comando de aceptación de una unit de código, o null. */
export function acceptanceCommand(item) {
  return item?.kind === "code" ? item.code_unit?.acceptance?.test_command ?? null : null;
}

/** Por qué la aceptación de la unit no lee lo de las demás, o null si no lo declaró. */
export function isolationOf(item) {
  return item?.execution_profile?.acceptance?.isolated?.reason ?? null;
}

const independence = (item, other) => (item?.execution_profile?.independent_of ?? []).find((entry) => entry.unit === other)?.reason ?? null;

/**
 * ¿Comparten aceptación dos units? El mismo comando y ninguna declaró que su
 * aceptación está aislada. Lo usan esta revisión y el lote (`acceptance-overlap`).
 */
export function sharesAcceptance(left, right) {
  const command = acceptanceCommand(left);
  return Boolean(command) && command === acceptanceCommand(right) && !isolationOf(left) && !isolationOf(right);
}

const writesOf = (item) => item?.write_set ?? [];
const readsOf = (item) => [...new Set([...(item?.read_set ?? []), ...(item?.code_unit?.scope?.read_paths ?? [])])]
  // Un patrón del proyecto entero no dice qué lee: cruzaría con todo.
  .filter((pattern) => !isWholeProjectPattern(pattern));
const overlaps = (left, right) => left.some((a) => right.some((b) => patternsIntersect(a, b)));

/** El prefijo literal de un patrón: el directorio o fichero que nombra antes de su primer comodín. */
const literalOf = (pattern) => String(pattern).replaceAll("\\", "/").replace(/^\.\//, "").split(/[*?]/)[0].replace(/\/+$/, "");
const under = (path, directory) => directory === "." || path === directory || path.startsWith(`${directory}/`);

/** El paquete que contiene todo el write-set (el más interior), o null si es la raíz o abarca varios. */
function writePackage(graph, item) {
  const owners = new Set();
  for (const pattern of writesOf(item)) {
    const path = literalOf(pattern);
    const owner = (graph?.packages ?? []).filter((entry) => path && under(path, entry.path))
      .sort((left, right) => right.path.length - left.path.length)[0];
    owners.add(owner?.path ?? ".");
  }
  if (owners.size !== 1) return null;
  const [path] = owners;
  return path === "." ? null : graph.packages.find((entry) => entry.path === path) ?? null;
}

/** ¿Ordena el plan las dos units? Una depende de la otra, directa o transitivamente. */
function ordering(items, refs) {
  const byId = new Map(items.map((item) => [item.id, item]));
  const reach = new Map();
  const reachable = (id, seen = new Set()) => {
    if (reach.has(id)) return reach.get(id);
    const found = new Set();
    for (const ref of byId.has(id) ? refs(byId.get(id)) : []) {
      if (seen.has(ref)) continue;
      found.add(ref);
      for (const next of reachable(ref, new Set([...seen, id]))) found.add(next);
    }
    reach.set(id, found);
    return found;
  };
  return (left, right) => reachable(left).has(right) || reachable(right).has(left);
}

/**
 * Las señales del plan para `units` (las que se revisan) entre `items`, las
 * units abiertas de su initiative con ellas dentro. Devuelve
 * `[{ unit, signal, blocking, detail, justified? }]`.
 */
export async function planSignals(root, { units, items, graph = null }) {
  const open = items.filter((item) => isOpenStatus(item.status));
  const ordered = ordering(open, await dependencyRefs(root));
  const workspace = graph ?? await buildWorkspaceGraph(root);
  const signals = [];
  const strict = (item) => PLAN_LINT_STRICT_RISKS.includes(item.risk);
  const add = (item, signal, detail, justified = null) => signals.push({ unit: item.id, signal,
    blocking: PLAN_LINT_BLOCKING.includes(signal) && strict(item) && !justified, detail, ...(justified ? { justified } : {}) });
  for (const item of units.filter((entry) => isOpenStatus(entry.status))) {
    const command = acceptanceCommand(item);
    const others = open.filter((other) => other.id !== item.id);
    if (command) {
      const pkg = writePackage(workspace, item);
      if (pkg && !commandNames(command, pkg.path) && !commandNames(command, pkg.name)) {
        add(item, "acceptance-broad", t(p`${command} corre desde la raíz y no nombra ${pkg.path}, el paquete de su write-set: `,
          "lee lo que cambian las demás units del proyecto. Acota el comando a ese paquete o declara acceptance.isolated con su motivo"), isolationOf(item));
      }
      // La misma regla que el lote (`sharesAcceptance`): si una declara su aceptación aislada, salen juntas.
      const colliding = others.filter((other) => acceptanceCommand(other) === command && !ordered(item.id, other.id)
        && !overlaps(writesOf(item), writesOf(other)));
      if (colliding.length) {
        const justified = isolationOf(item) ?? (colliding.every((other) => isolationOf(other))
          ? colliding.map((other) => `${other.id}: ${isolationOf(other)}`).join("; ") : null);
        add(item, "acceptance-collision", t(p`${colliding.map((other) => other.id).join(", ")} se juzga${either(colliding.length > 1, "n", "")} con el mismo ${command} `,
          "y escribe otra cosa: cada una puede fallar por lo que la otra cambia a la vez. No salen en el mismo lote; ",
          "acota cada aceptación a lo suyo, ordénalas con depends_on o declara acceptance.isolated"), justified);
      }
      const same = open.filter((other) => acceptanceCommand(other) === command).length;
      if (same > TEMPLATE_LIMIT) {
        add(item, "acceptance-template", t`${same} units de la initiative usan ${command}: una aceptación copiada no dice qué comprueba cada una`);
      }
    }
    if (item.kind === "code") {
      const reads = readsOf(item);
      for (const other of others) {
        if (ordered(item.id, other.id) || !overlaps(reads, writesOf(other))) continue;
        add(item, "missing-dependency", t(p`lee lo que escribe ${other.id} y no está ordenada con ella: según quién termine antes, `,
          p`trabaja sobre una versión u otra. Declara depends_on ${other.id} o independent_of con su motivo`), independence(item, other.id));
      }
    }
  }
  return signals;
}

/** Rechaza el registro si alguna señal bloquea: `PLAN-LINT-<señal>`, con todas en el mensaje. */
export function assertPlanSignals(signals) {
  const blocking = signals.filter((entry) => entry.blocking);
  if (!blocking.length) return;
  const error = new Error(t(p`PLAN-LINT-${blocking[0].signal.toUpperCase()}: el plan no se registra en riesgo alto hasta corregirlo o justificarlo `,
    "en el execution_profile (acceptance.isolated o independent_of, con su motivo); no se escribió nada:\n")
    + blocking.map((entry) => `  - ${entry.unit} ${entry.signal}: ${entry.detail}`).join("\n"));
  error.signals = blocking;
  throw error;
}

/** Lo que se dice al planner de cada señal que no bloquea: el aviso de work:add y work:update. */
export const signalAdvisories = (signals) => signals.filter((entry) => !entry.blocking)
  .map((entry) => `${entry.signal}: ${entry.detail}${entry.justified ? t` (justificado: ${entry.justified})` : ""}`);

/**
 * Las señales de `unit` en su initiative, con ella dentro en lugar de la
 * versión guardada (la nueva de work:add o la cambiada de work:update).
 */
export async function unitPlanSignals(root, unit, initiativeId) {
  const items = [...(await unitLocations(root)).values()]
    .filter((entry) => entry.initiative_id === initiativeId && entry.item.id !== unit.id).map((entry) => entry.item);
  return (await planSignals(root, { units: [unit], items: [...items, unit] })).filter((entry) => entry.unit === unit.id);
}

/**
 * `nilo plan:lint` y lo que añade `work:plan:write`: la revisión de cada
 * initiative (todas, o las de `initiatives`), sin escribir nada.
 */
export async function lintPlan({ project = ".", initiatives = null } = {}) {
  const root = await resolveProject(project);
  const byInitiative = new Map();
  for (const entry of (await unitLocations(root)).values()) {
    if (initiatives && !initiatives.includes(entry.initiative_id)) continue;
    byInitiative.set(entry.initiative_id, [...(byInitiative.get(entry.initiative_id) ?? []), entry.item]);
  }
  const graph = await buildWorkspaceGraph(root);
  const result = [];
  for (const [initiative, items] of [...byInitiative].sort(([left], [right]) => left.localeCompare(right))) {
    const signals = await planSignals(root, { units: items, items, graph });
    result.push({ initiative, ok: !signals.some((entry) => entry.blocking), signals });
  }
  return { ok: result.every((entry) => entry.ok), initiatives: result };
}