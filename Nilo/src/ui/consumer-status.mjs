import { INITIATIVE_ID, NODE_SEQ_ID, REQUEST_REF, UNIT_REF } from "#core/json";
import { readHarnessConfig } from "#install/install";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { readWorkPlan } from "#work/work-plan";
import { listWorkItems } from "#work/work-items";
import { archivedUnitLocations } from "#work/unit-storage";
import { CURRENT_PRIORITY, isCompleted, isPlanned, PLANNED_STATUSES, TREE_STATUSES } from "#work/unit-states";

const CONSUMER_STATUS_SCHEMA_VERSION = "2.0.0";

class ConsumerStatusError extends Error {
  constructor(code) { super(`${code}: ${CONSUMER_STATUS_MESSAGES[code]}`); this.name = "ConsumerStatusError"; this.code = code; }
}
const CONSUMER_STATUS_MESSAGES = Object.freeze({
  HARNESS_NOT_INSTALLED: "Harness no instalado",
  STATUS_SOURCE_INVALID: "Fuente de estado inválida",
  STATUS_SOURCE_INCONSISTENT: "Fuente de estado inconsistente",
});

function ordered(values, compare = (left, right) => String(left).localeCompare(String(right))) { return [...values].sort(compare); }
function statusCounts(items) { return Object.fromEntries(PLANNED_STATUSES.map((status) => [status, items.filter((item) => item.status === status).length])); }
// El estado público es el grafo de units del proyecto: esperar una petición de otro servicio (E1, 10.1.0) no es una arista suya.
function publicUnit(item) { return { id: item.id, status: item.status, depends_on: ordered((item.depends_on ?? []).filter((ref) => !REQUEST_REF.test(ref))) }; }
function invalid() { throw new ConsumerStatusError("STATUS_SOURCE_INVALID"); }
function inconsistent() { throw new ConsumerStatusError("STATUS_SOURCE_INCONSISTENT"); }

async function archivedInitiatives(root) {
  const history = join(harnessPaths(root).work, "history");
  if (!(await exists(history))) return [];
  const result = [];
  for (const entry of await readdir(history, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    try { result.push(JSON.parse(await readFile(join(history, entry.name, "initiative.json"), "utf8"))); }
    catch { invalid(); }
  }
  return result;
}

/**
 * Una initiative con units vivas y archivadas (una terminó o se retiró y sus
 * hermanas siguen) tiene dos árboles, el de `queue/` y el del historial, y es una
 * sola initiative: sus fases se unen por id, y el estado lo da el árbol vivo.
 */
function mergedPlans(live, archived) {
  const byId = new Map();
  for (const initiative of [...live, ...archived]) {
    const known = byId.get(initiative.id);
    if (!known) { byId.set(initiative.id, { ...initiative, phases: [...initiative.phases] }); continue; }
    for (const phase of initiative.phases) {
      const index = known.phases.findIndex((entry) => entry.id === phase.id);
      if (index < 0) known.phases.push(phase);
      else known.phases[index] = { ...known.phases[index], blocks: [...known.phases[index].blocks, ...phase.blocks] };
    }
  }
  return [...byId.values()];
}

function deriveInitiatives(plan, unitById) {
  const consumed = new Set();
  const initiatives = ordered(plan.initiatives, (left, right) => left.id.localeCompare(right.id)).map((initiative) => ({
    id: initiative.id,
    status: initiative.status,
    phases: ordered(initiative.phases, (left, right) => left.id.localeCompare(right.id)).map((phase) => {
      if (!TREE_STATUSES.includes(phase.status)) invalid();
      const units = [];
      for (const node of phase.blocks.flatMap((block) => block.units)) {
        if (!unitById.has(node.work_item_id)) inconsistent();
        if (consumed.has(node.work_item_id)) inconsistent();
        consumed.add(node.work_item_id); units.push(publicUnit(unitById.get(node.work_item_id)));
      }
      return { id: phase.id, status: phase.status, units: ordered(units, (left, right) => left.id.localeCompare(right.id)) };
    }),
  }));
  return initiatives;
}

/** Read-only local projection; it never reads or regenerates derived indexes. */
export async function buildConsumerStatus(project = ".") {
  let root;
  try { root = await resolveProject(project); }
  catch { throw new ConsumerStatusError("HARNESS_NOT_INSTALLED"); }
  if (!(await exists(harnessPaths(root).config))) throw new ConsumerStatusError("HARNESS_NOT_INSTALLED");
  let config; let plan; let rawItems; let archived; let archivedPlans;
  try { [config, plan, rawItems, archived, archivedPlans] = await Promise.all([readHarnessConfig(root), readWorkPlan(root), listWorkItems(root), archivedUnitLocations(root), archivedInitiatives(root)]); }
  catch (error) { if (error instanceof ConsumerStatusError) throw error; invalid(); }
  // Una unit retirada (work:remove) salió del árbol: no es parte del plan que se proyecta.
  const allItems = [...rawItems, ...[...archived.values()].map((location) => location.item)].filter((item) => isPlanned(item.status));
  const units = ordered(allItems.map(publicUnit), (left, right) => left.id.localeCompare(right.id));
  if (new Set(units.map((unit) => unit.id)).size !== units.length) inconsistent();
  if (units.some((unit) => !PLANNED_STATUSES.includes(unit.status))) invalid();
  const unitById = new Map(allItems.map((item) => [item.id, item]));
  const initiatives = deriveInitiatives({ initiatives: mergedPlans(plan.initiatives, archivedPlans) }, unitById);
  const planned = new Set(initiatives.flatMap((initiative) => initiative.phases.flatMap((phase) => phase.units.map((unit) => unit.id))));
  for (const id of unitById.keys()) if (!planned.has(id)) inconsistent();
  const dependencies = ordered(units.flatMap((unit) => unit.depends_on.map((to) => {
    const dependency = unitById.get(to); if (!dependency) inconsistent();
    return { from: unit.id, to, type: "DEPENDS_ON" };
  })), (left, right) => left.from.localeCompare(right.from) || left.to.localeCompare(right.to));
  const by_status = statusCounts(units); const done = by_status.DONE;
  const active = ordered(units.filter((unit) => CURRENT_PRIORITY.includes(unit.status)), (left, right) => CURRENT_PRIORITY.indexOf(left.status) - CURRENT_PRIORITY.indexOf(right.status) || left.id.localeCompare(right.id))[0] ?? null;
  return validateConsumerStatus({
    $schema: "./schema/consumer-status.schema.json", schema_version: CONSUMER_STATUS_SCHEMA_VERSION, generated_at: new Date().toISOString(),
    project: { name: config.project.name, adoption_mode: config.adoption.mode },
    current: active ? { work_item_id: active.id, status: active.status } : { work_item_id: null, status: "IDLE" },
    summary: { units_total: units.length, units_done: done, units_remaining: units.length - done, completion: { numerator: done, denominator: units.length }, by_status, blocked_units: by_status.BLOCKED },
    initiatives, dependencies,
  });
}

function validateConsumerStatus(value) {
  const bad = () => { throw new ConsumerStatusError("STATUS_SOURCE_INVALID"); };
  const object = (entry, keys) => { if (!entry || typeof entry !== "object" || Array.isArray(entry) || Object.keys(entry).length !== keys.length || keys.some((key) => !Object.hasOwn(entry, key))) bad(); };
  const sortedIds = (entries, field = "id") => entries.every((entry, index) => index === 0 || entries[index - 1][field].localeCompare(entry[field]) < 0);
  const id = (entry) => typeof entry === "string" && UNIT_REF.test(entry);
  const phaseId = (entry) => typeof entry === "string" && NODE_SEQ_ID.test(entry) && entry.startsWith("P-");
  const initiativeId = (entry) => typeof entry === "string" && INITIATIVE_ID.test(entry);
  const unit = (entry) => { object(entry, ["id", "status", "depends_on"]); if (!id(entry.id) || !PLANNED_STATUSES.includes(entry.status) || !Array.isArray(entry.depends_on) || !entry.depends_on.every(id) || !sortedIds(entry.depends_on.map((value) => ({ id: value })))) bad(); };
  const phase = (entry) => { object(entry, ["id", "status", "units"]); if (!phaseId(entry.id) || !TREE_STATUSES.includes(entry.status) || !Array.isArray(entry.units) || !sortedIds(entry.units)) bad(); entry.units.forEach(unit); };
  const initiative = (entry) => { object(entry, ["id", "status", "phases"]); if (!initiativeId(entry.id) || !TREE_STATUSES.includes(entry.status) || !Array.isArray(entry.phases) || !sortedIds(entry.phases)) bad(); entry.phases.forEach(phase); };
  object(value, ["$schema", "schema_version", "generated_at", "project", "current", "summary", "initiatives", "dependencies"]);
  if (value.$schema !== "./schema/consumer-status.schema.json" || value.schema_version !== CONSUMER_STATUS_SCHEMA_VERSION || typeof value.generated_at !== "string" || Number.isNaN(Date.parse(value.generated_at))) bad();
  object(value.project, ["name", "adoption_mode"]); if (typeof value.project.name !== "string" || typeof value.project.adoption_mode !== "string") bad();
  object(value.current, ["work_item_id", "status"]); if (!(value.current.work_item_id === null || id(value.current.work_item_id)) || ![...CURRENT_PRIORITY, "IDLE"].includes(value.current.status) || (value.current.status === "IDLE") !== (value.current.work_item_id === null)) bad();
  object(value.summary, ["units_total", "units_done", "units_remaining", "completion", "by_status", "blocked_units"]); object(value.summary.completion, ["numerator", "denominator"]); object(value.summary.by_status, PLANNED_STATUSES);
  if (![value.summary.units_total, value.summary.units_done, value.summary.units_remaining, value.summary.completion.numerator, value.summary.completion.denominator, value.summary.blocked_units, ...Object.values(value.summary.by_status)].every((entry) => Number.isInteger(entry) && entry >= 0)) bad();
  if (!Array.isArray(value.initiatives) || !Array.isArray(value.dependencies) || !sortedIds(value.initiatives)) bad(); value.initiatives.forEach(initiative);
  const units = value.initiatives.flatMap((entry) => entry.phases.flatMap((phaseEntry) => phaseEntry.units));
  if (new Set(units.map((entry) => entry.id)).size !== units.length || value.summary.units_total !== units.length || value.summary.units_done !== units.filter((entry) => isCompleted(entry.status)).length || value.summary.units_remaining !== units.length - value.summary.units_done || value.summary.completion.numerator !== value.summary.units_done || value.summary.completion.denominator !== units.length || value.summary.blocked_units !== units.filter((entry) => entry.status === "BLOCKED").length || PLANNED_STATUSES.some((status) => value.summary.by_status[status] !== units.filter((entry) => entry.status === status).length)) bad();
  const unitIds = new Set(units.map((entry) => entry.id));
  if (units.some((entry) => entry.depends_on.some((dependency) => !unitIds.has(dependency)))) bad();
  const expectedCurrent = ordered(units.filter((entry) => CURRENT_PRIORITY.includes(entry.status)), (left, right) => CURRENT_PRIORITY.indexOf(left.status) - CURRENT_PRIORITY.indexOf(right.status) || left.id.localeCompare(right.id))[0] ?? null;
  if ((expectedCurrent === null && value.current.status !== "IDLE") || (expectedCurrent && (value.current.work_item_id !== expectedCurrent.id || value.current.status !== expectedCurrent.status))) bad();
  if (!value.dependencies.every((entry, index) => { object(entry, ["from", "to", "type"]); return id(entry.from) && id(entry.to) && unitIds.has(entry.from) && unitIds.has(entry.to) && entry.type === "DEPENDS_ON" && (index === 0 || value.dependencies[index - 1].from.localeCompare(entry.from) < 0 || (value.dependencies[index - 1].from === entry.from && value.dependencies[index - 1].to.localeCompare(entry.to) < 0)); })) bad();
  const expectedDependencies = ordered(units.flatMap((entry) => entry.depends_on.map((to) => `${entry.id}\u0000${to}`)));
  if (expectedDependencies.length !== value.dependencies.length || expectedDependencies.some((entry, index) => entry !== `${value.dependencies[index].from}\u0000${value.dependencies[index].to}`)) bad();
  return value;
}
