import { join } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { withLock } from "#core/lock";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { p, t } from "#core/texts";
import { readHarnessConfig } from "#install/install";
import { completeDelegation, listDelegations } from "#agents/delegation-store";
import { PLAN_LINT_STRICT_RISKS } from "#work/plan-lint";
import { isOpenStatus } from "#work/unit-states";
import { unitLocations } from "#work/unit-storage";

/**
 * La auditoría del plan (AU1, 1.5.0). El plan lo escribe y lo valida la misma
 * sesión, el orchestrator, que no puede auditarse; lo mecánico lo revisan la
 * definición y PL1, y lo semántico (si las units cumplen la guía de
 * planificación) no tenía juez: el error se veía al ejecutar, que es lo caro.
 *
 * Una initiative con alguna unit abierta de riesgo `high`, `critical` o `l5`, o
 * con más de `agent_runtime.plan_audit.min_units` units abiertas (8 por
 * defecto), no lanza ninguna unit que no haya empezado hasta que un auditor
 * delegado con `delegation:add --plan` deja PASS con `nilo plan:audit`. Un FAIL
 * devuelve los hallazgos al orchestrator, que corrige el plan y pide otra. El
 * veredicto guarda el riesgo de cada unit auditada: una unit de riesgo alto que
 * no estaba (nueva, o que lo era menos) lo deja sin valor. Las pequeñas y de
 * riesgo bajo no cambian.
 *
 * El registro vive en `.Nilo/runtime/plan-audits/<initiative>.json`, como el de
 * los bloques, y sólo crece.
 */

export const PLAN_AUDIT_MIN_UNITS = 8;
export const PLAN_VERDICTS = Object.freeze(["PASS", "FAIL"]);
const SCHEMA_VERSION = "1.0.0";
const strict = (risk) => PLAN_LINT_STRICT_RISKS.includes(risk);

function planAuditError(code, detail) {
  return Object.assign(new Error(`${code}: ${detail}`), { code });
}

const recordPath = (root, initiative) => join(harnessPaths(root).runtime, "plan-audits", `${initiative}.json`);

/** El registro de auditorías del plan de una initiative (vacío si nunca se auditó). */
export async function readPlanAudits(root, initiative) {
  const path = recordPath(root, initiative);
  if (!(await exists(path))) return { schema_version: SCHEMA_VERSION, initiative, entries: [] };
  return readJson(path);
}

/** El umbral de tamaño del proyecto: `agent_runtime.plan_audit.min_units`, o 8. */
export async function planAuditMinUnits(root) {
  const value = (await readHarnessConfig(root))?.agent_runtime?.plan_audit?.min_units;
  return Number.isInteger(value) && value >= 1 ? value : PLAN_AUDIT_MIN_UNITS;
}

/** Por qué unas units abiertas de una initiative piden auditar su plan; vacío si no lo piden. */
export function planAuditReasons(units, min = PLAN_AUDIT_MIN_UNITS) {
  const risky = units.filter((unit) => strict(unit.risk));
  return [...(risky.length ? [t`riesgo alto en ${risky.map((unit) => `${unit.id} (${unit.risk})`).join(", ")}`] : []),
    ...(units.length > min ? [t`${units.length} units abiertas, más de ${min}`] : [])];
}

/** El último veredicto vale si es PASS y cada unit de riesgo alto estaba auditada con ese riesgo. */
function verdictHolds(entry, units) {
  return entry?.verdict === "PASS" && units.every((unit) => !strict(unit.risk) || strict(entry.units?.[unit.id]));
}

/**
 * Las initiatives de `units` (las abiertas que la decisión mira) que esperan la
 * auditoría de su plan: initiative → `{ state, reasons, findings? }`, con
 * `state` `required` (nunca auditado), `failed` (el último dijo FAIL) o `stale`
 * (un PASS que una unit de riesgo alto dejó sin valor).
 */
export async function planAuditGate(root, units, initiativeOf) {
  const byInitiative = new Map();
  for (const unit of units) {
    const initiative = initiativeOf.get(unit.id);
    if (initiative) byInitiative.set(initiative, [...(byInitiative.get(initiative) ?? []), unit]);
  }
  const min = await planAuditMinUnits(root);
  const gate = new Map();
  for (const [initiative, list] of byInitiative) {
    const reasons = planAuditReasons(list, min);
    if (!reasons.length) continue;
    const last = (await readPlanAudits(root, initiative)).entries.at(-1) ?? null;
    if (verdictHolds(last, list)) continue;
    gate.set(initiative, { state: !last ? "required" : last.verdict === "FAIL" ? "failed" : "stale", reasons,
      ...(last?.verdict === "FAIL" ? { findings: last.findings } : {}) });
  }
  return gate;
}

/** Las units abiertas de una initiative, con su riesgo. */
async function openUnits(root, initiative) {
  return [...(await unitLocations(root)).values()].filter((entry) => entry.initiative_id === initiative && isOpenStatus(entry.item.status))
    .map((entry) => entry.item);
}

/**
 * `nilo plan:audit --initiative ID --agent-id ID --delegation-id UUID --verdict
 * PASS|FAIL [--finding TEXTO]…`: el veredicto del auditor delegado con
 * `delegation:add --plan`. Sólo lo deja esa delegación, lanzada y abierta, con su
 * agente; la cierra. Un FAIL dice qué corregir.
 */
export async function recordPlanAudit({ project = ".", initiative, agentId, delegationId, verdict, findings = [], now = new Date() } = {}) {
  for (const [name, value] of [["initiative", initiative], ["agent-id", agentId], ["delegation-id", delegationId]]) {
    if (typeof value !== "string" || !value.trim()) throw planAuditError("PLAN-AUDIT-INVALID", t`falta --${name}`);
  }
  if (!PLAN_VERDICTS.includes(verdict)) throw planAuditError("PLAN-AUDIT-INVALID", t`--verdict es ${PLAN_VERDICTS.join(t(" o "))}`);
  const listed = findings.map((finding) => String(finding ?? "").trim()).filter(Boolean);
  if (verdict === "FAIL" && !listed.length) throw planAuditError("PLAN-AUDIT-INVALID", t("un FAIL dice qué corregir: --finding TEXTO, uno por hallazgo"));
  const root = await resolveProject(project);
  const delegation = (await listDelegations(root, { includeArchived: false })).find((entry) => entry.delegation_id === delegationId);
  if (!delegation || delegation.to_role !== "auditor" || delegation.plan !== initiative || delegation.agent_id !== agentId || delegation.status !== "DISPATCHED") {
    throw planAuditError("PLAN-AUDIT-DELEGATION", t(p`el veredicto del plan de ${initiative} lo deja el auditor que el orchestrator lanzó con `,
      p`nilo delegation:add --plan ${initiative} --role auditor, con su --agent-id y su --delegation-id, mientras su delegación sigue abierta`));
  }
  const units = Object.fromEntries((await openUnits(root, initiative)).map((unit) => [unit.id, unit.risk]));
  const entry = { verdict, agent_id: agentId, delegation_id: delegationId, findings: listed, units, recorded_at: now.toISOString() };
  await withLock(harnessPaths(root).locks, "plan-audit", async () => {
    const record = await readPlanAudits(root, initiative);
    await writeJsonAtomic(recordPath(root, initiative), { ...record, entries: [...record.entries, entry] });
  });
  await completeDelegation({ project: root, delegationId, outcome: "COMPLETED", evidence: [`plan:audit ${verdict}`] });
  return { initiative, verdict, findings: listed, units: Object.keys(units).length,
    then: verdict === "PASS" ? t("next lanza sus units") : t("el orchestrator corrige el plan con los hallazgos y pide otra auditoría: next da el paso") };
}
