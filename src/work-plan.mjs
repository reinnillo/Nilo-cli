import { readFile } from "node:fs/promises";
import { assertObject, assertString, writeJsonAtomic } from "./json.mjs";
import { exists, harnessPaths, resolveProject } from "./paths.mjs";
import { listWorkItems, updateWorkItem } from "./work-items.mjs";

const ID = /^[A-Z0-9][A-Z0-9._-]{2,79}$/;
const NODE_STATUSES = new Set(["READY", "ACTIVE", "BLOCKED", "DONE"]);
const UNIT_TO_NODE = new Map([["BLOCKED", "BLOCKED"], ["DONE", "DONE"], ["READY", "READY"]]);

function nodeStatus(status) { return UNIT_TO_NODE.get(status) ?? "ACTIVE"; }
function derive(children) {
  const states = children.map((child) => child.status);
  if (states.includes("BLOCKED")) return "BLOCKED";
  if (states.includes("ACTIVE")) return "ACTIVE";
  if (states.includes("READY")) return "READY";
  return "DONE";
}

function validateNode(value, kind, unitIds) {
  const node = assertObject(value, `work-plan.${kind}`);
  assertString(node.id, `work-plan.${kind}.id`, { pattern: ID });
  assertString(node.title, `work-plan.${kind}.title`, { min: 3 });
  if (!NODE_STATUSES.has(node.status)) throw new Error(`work-plan.${kind}.status desconocido: ${node.status}`);
  if (kind === "unit") {
    assertString(node.work_item_id, "work-plan.unit.work_item_id", { pattern: ID });
    if (!unitIds.has(node.work_item_id)) throw new Error(`work-plan.unit referencia una unit inexistente: ${node.work_item_id}`);
    return { ...node, status: nodeStatus(unitIds.get(node.work_item_id).status) };
  }
  const childKind = kind === "phase" ? "session" : kind === "session" ? "block" : "unit";
  const plural = `${childKind}s`;
  if (!Array.isArray(node[plural]) || !node[plural].length) throw new Error(`work-plan.${kind}.${plural} debe tener hijos`);
  const children = node[plural].map((child) => validateNode(child, childKind, unitIds));
  const unique = new Set(children.map((child) => child.id));
  if (unique.size !== children.length) throw new Error(`work-plan.${kind}.${plural} contiene ids duplicados`);
  return { ...node, status: derive(children), [plural]: children };
}

export function validateWorkPlan(value, workItems = []) {
  const plan = assertObject(value, "work-plan");
  if (plan.schema_version !== "1.0.0") throw new Error(`work-plan.schema_version desconocido: ${plan.schema_version}`);
  if (plan.$schema !== "./schema/work-plan.schema.json") throw new Error("work-plan.$schema inválido");
  const unitIds = new Map(workItems.map((item) => [item.id, item]));
  if (!Array.isArray(plan.phases)) throw new Error("work-plan.phases debe ser una lista");
  const phases = plan.phases.map((phase) => validateNode(phase, "phase", unitIds));
  if (new Set(phases.map((phase) => phase.id)).size !== phases.length) throw new Error("work-plan.phases contiene ids duplicados");
  return { ...plan, phases };
}

function unassigned(items) {
  if (!items.length) return [];
  const units = items.map((item) => ({ id: `UNIT-${item.id}`, title: item.goal, status: nodeStatus(item.status), work_item_id: item.id }));
  const block = { id: "LEGACY-UNITS", title: "Units existentes sin jerarquía", status: derive(units), units };
  const session = { id: "LEGACY-SESSION", title: "Trabajo existente", status: derive([block]), blocks: [block] };
  return [{ id: "LEGACY-PHASE", title: "Units existentes", status: derive([session]), sessions: [session] }];
}

export async function readWorkPlan(project = ".") {
  const root = await resolveProject(project);
  const paths = harnessPaths(root);
  const items = await listWorkItems(root);
  if (!(await exists(paths.workPlan))) return validateWorkPlan({ $schema: "./schema/work-plan.schema.json", schema_version: "1.0.0", phases: unassigned(items) }, items);
  const plan = validateWorkPlan(JSON.parse(await readFile(paths.workPlan, "utf8")), items);
  const attached = new Set();
  for (const phase of plan.phases) for (const session of phase.sessions) for (const block of session.blocks) for (const unit of block.units) attached.add(unit.work_item_id);
  const missing = items.filter((item) => !attached.has(item.id));
  return validateWorkPlan({ ...plan, phases: [...plan.phases, ...unassigned(missing)] }, items);
}

export async function writeWorkPlan({ project = ".", plan }) {
  const root = await resolveProject(project);
  const items = await listWorkItems(root);
  const normalized = validateWorkPlan(plan, items);
  await writeJsonAtomic(harnessPaths(root).workPlan, normalized);
  return normalized;
}

export async function setHierarchicalStatus({ project = ".", id, status }) {
  if (!NODE_STATUSES.has(status)) throw new Error(`status jerárquico desconocido: ${status}`);
  const root = await resolveProject(project);
  const plan = await readWorkPlan(root);
  let matched = null;
  for (const phase of plan.phases) for (const session of phase.sessions) for (const block of session.blocks) for (const unit of block.units) {
    if (unit.id === id || unit.work_item_id === id) matched = unit;
  }
  if (!matched) throw new Error(`Sólo se puede actualizar una unit existente: ${id}`);
  const itemStatus = status === "ACTIVE" ? "IN_PROGRESS" : status;
  await updateWorkItem(root, matched.work_item_id, { status: itemStatus });
  return readWorkPlan(root);
}
