import { readFile, readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { readJson } from "#core/json";
import { exists, harnessPaths } from "#core/paths";
import { GUIDE_TOPICS } from "#agents/guides";
import { ISOLATION_MODES, DEFAULT_ISOLATION } from "#execution/isolation";
import { finishBlockers } from "#work/history";
import { readHistory } from "#work/history-store";
import { producedCandidate, readUnitCodeRun } from "#work/candidate";
import { unitFile } from "#work/unit-ref";
import { isClosed } from "#work/unit-states";

/**
 * Migración a 9.0.0 (G1): lo que un proyecto 8.x guarda del modelo que 9.0.0
 * retira pasa al modelo nuevo, y lo que ya no lee nadie se archiva sin borrar
 * evidencia.
 *
 * Cada punto de 9.0.0 que cambió un formato migró el suyo (A1 y A2 el árbol, P1
 * el rol). Lo que retiraron la certificación, las propuestas, las exenciones, el
 * runner obligatorio, la auditoría declarada y la unit de revisión del flash
 * quedaba en disco sin dueño: una sola unit en `AWAITING_ORCHESTRATOR` deja
 * `next`, `metrics` y `validate` sin poder leer el proyecto.
 *
 * Todo es puro respecto al disco: devuelve contenido, retiradas e informe para
 * que `upgrade` los escriba con su backup y su rollback. Es idempotente porque lo
 * que convierte deja de estar en su forma de 8.x y lo que archiva sale de su
 * sitio.
 */

const EVENT = "upgrade-9.0.0";
/** Donde queda lo retirado, con su ruta bajo `.Nilo/`. */
export const LEGACY_ARCHIVE = ".Nilo/runtime/legacy-9";
/** La initiative que 8.x reservaba para las units de revisión del flash (F1). */
export const RETIRED_INITIATIVES = Object.freeze(["revisiones-flash"]);
/** El estado de 8.x tras el PASS del auditor, o tras una entrega sin auditoría, a la espera del cierre. */
const AWAITING_CLOSE = "AWAITING_ORCHESTRATOR";

/**
 * Directorios cuyo contenido entero se archiva: nadie en 9.0.0 los lee.
 * `quality/waivers` incluye las exenciones firmadas de 7.x: todas las exenciones
 * tienen una sola vía.
 */
const RETIRED_DIRECTORIES = Object.freeze([
  ".Nilo/runtime/execution/proposals",
  ".Nilo/runtime/execution/approvals",
  ".Nilo/runtime/audits",
  ".Nilo/runtime/proposals",
  ".Nilo/runtime/quality/waivers",
  ".Nilo/runtime/test-services",
]);

/** Los recibos de `close`, encadenados: lo único que 8.x escribía en `.Nilo/sessions`. */
const CLOSE_RECEIPT = /^close-.+\.json$/;

const normalized = (path) => path.replaceAll("\\", "/");

/**
 * `code_unit.acceptance` sin lo que 9.0.0 retira (H1): `host_reason`, y
 * `runner: isolated`, que es lo que ya da `isolation: docker`. `runner: host`
 * se queda: con Docker sigue diciendo que esa prueba necesita el host.
 */
function currentAcceptance(item) {
  const acceptance = item?.code_unit?.acceptance;
  if (!acceptance || typeof acceptance !== "object") return item;
  if (!Object.hasOwn(acceptance, "host_reason") && acceptance.runner !== "isolated") return item;
  const { host_reason: _reason, runner, ...rest } = acceptance;
  return { ...item, code_unit: { ...item.code_unit, acceptance: runner === "host" ? { ...rest, runner } : rest } };
}

/**
 * A dónde lleva 9.0.0 una unit que 8.x dejó esperando el cierre, con la misma
 * regla de DONE que cualquier otra vía (`finishBlockers`).
 */
async function settledStatus(root, item) {
  const history = await readHistory(root, item.id);
  const run = await readUnitCodeRun(root, item.id);
  // #62: hasta 5.20.1 el descubrimiento L5 dejaba la unit en AWAITING_AUDIT sin
  // candidato; 8.x la reconciliaba a AWAITING_ORCHESTRATOR al reclamarla.
  const waiting = item.status === AWAITING_CLOSE || (item.status === "AWAITING_AUDIT" && !producedCandidate(history, run));
  if (!waiting) return null;
  const blockers = await finishBlockers(root, item, history, null);
  if (!blockers.length) return { to: "DONE", reason: "8.x la dejó esperando el cierre, que 9.0.0 retira", run };
  // Lo que resuelve una auditoría (el hallazgo directo, el auditor que falta) va
  // a ella; cualquier otro rol que falte lo decide el planner.
  const audit = blockers.every((blocker) => blocker.code === "DONE-OPEN-FINDING"
    || blocker.roles?.every((role) => role === "auditor"));
  return { to: audit ? "AWAITING_AUDIT" : "BLOCKED", reason: blockers.map((blocker) => blocker.message).join(" "), run };
}

/** El run de código con la unit donde la deja la migración; `null` si no cambia. */
function settledRun(root, run, to, reason) {
  const state = { AWAITING_AUDIT: "AUDITING", BLOCKED: "FAILED" }[to];
  if (!state || run?.state !== "COMPLETED") return null;
  const at = new Date().toISOString();
  const document = { ...run, state, updated_at: at,
    transitions: [...(run.transitions ?? []), { from: run.state, to: state, event: EVENT, actor: "nilo", reason, at }] };
  return { relative_path: normalized(relative(root, unitFile(harnessPaths(root).codeRuns, run.unit_id))),
    content: `${JSON.stringify(document, null, 2)}\n` };
}

/**
 * Una unit en la forma de 9.0.0. Devuelve la unit, el run que cambia con ella y
 * el cambio de estado que informa el plan. Una unit archivada sólo pierde lo que
 * le impediría leerse: su estado es DONE.
 */
export async function convertUnitTo9(root, item, { archived = false } = {}) {
  const next = currentAcceptance(item);
  if (archived || isClosed(next.status)) return { item: next, run: null, change: null };
  const settled = await settledStatus(root, next);
  if (!settled) return { item: next, run: null, change: null };
  return { item: { ...next, status: settled.to }, run: settledRun(root, settled.run, settled.to, settled.reason),
    change: { id: item.id, from: item.status, to: settled.to, reason: settled.reason } };
}

/**
 * `execution` en la forma de 9.0.0 (H1): el modo es `execution.isolation`, el
 * que ya tenga el proyecto o el host. `runners.docker.enabled` sale; la imagen y
 * el resto del runner se quedan para `nilo isolation docker --apply`.
 */
export function currentExecution(execution = {}) {
  const isolation = ISOLATION_MODES.includes(execution.isolation) ? execution.isolation : DEFAULT_ISOLATION;
  const { enabled: _enabled, ...docker } = execution.runners?.docker ?? {};
  return { ...execution, isolation, runners: { ...(execution.runners ?? {}), docker } };
}

async function filesUnder(root, relativeDirectory) {
  const base = join(root, relativeDirectory);
  if (!(await exists(base))) return [];
  const found = [];
  const walk = async (directory) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path);
      else found.push(path);
    }
  };
  await walk(base);
  return found.sort();
}

/** Guías que el manifest dice que instaló Nilo y cuyo tema ya no existe. Una sin entrada es del propietario. */
async function retiredGuides(root) {
  const manifest = await readJson(join(root, ".Nilo", "manifest.json")).catch(() => null);
  const topics = new Set(GUIDE_TOPICS);
  return (manifest?.managed ?? []).map((entry) => entry.path)
    .filter((path) => /^\.Nilo\/guides\/[^/]+\.md$/.test(path) && !topics.has(path.slice(".Nilo/guides/".length, -3)))
    .map((path) => join(root, path));
}

/**
 * Lo que 9.0.0 ya no lee, archivado en `LEGACY_ARCHIVE` con sus bytes tal cual,
 * y los directorios que la migración vacía.
 */
export async function legacyArchive(root) {
  const targets = []; const retirements = []; const archived = [];
  const archive = async (path) => {
    const original = normalized(relative(root, path));
    targets.push({ relative_path: `${LEGACY_ARCHIVE}/${original.replace(/^\.Nilo\//, "")}`, content: await readFile(path) });
    retirements.push({ relative_path: original, path });
    archived.push(original);
  };
  const directories = [...RETIRED_DIRECTORIES,
    ...RETIRED_INITIATIVES.flatMap((id) => [`.Nilo/work/queue/${id}`, `.Nilo/work/history/${id}`])];
  for (const directory of directories) for (const path of await filesUnder(root, directory)) await archive(path);
  const sessions = join(root, ".Nilo", "sessions");
  if (await exists(sessions)) {
    for (const name of (await readdir(sessions)).filter((entry) => CLOSE_RECEIPT.test(entry)).sort()) await archive(join(sessions, name));
  }
  for (const path of await retiredGuides(root)) if (await exists(path)) await archive(path);
  return { targets, retirements, archived, directories };
}
