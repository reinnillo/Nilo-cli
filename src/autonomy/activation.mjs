import { join } from "node:path";
import { exists, resolveProject } from "#core/paths";
import { readJson, writeJsonAtomic } from "#core/json";
import { withLock } from "#core/lock";
import { UNATTENDED_ENV, assertAttended, machinePaths, projectInspection, readMachine, sameRoot } from "#autonomy/machine";
import { readUnattended } from "#autonomy/unattended-store";
import { t } from "#core/texts";
import { INSPECTION_INITIATIVE } from "#knowledge/inspection-runs";
import { INSPECT_MOTIVE } from "#autonomy/inspection-schedule";
import { unitLocations } from "#work/unit-storage";
import { resumeEnabled } from "#autonomy/resume-store";
import { isOpenStatus } from "#work/unit-states";
import { declaredBudget } from "#runtime/usage-budget";
import { parseAccount } from "#autonomy/machine";

/** El motivo de la sesión que sigue una conversación cortada por el cupo (MC7, 1.7.3). */
export const QUOTA_MOTIVE = "quota-reset";

async function registry(env) {
  const path = machinePaths(env).autonomy;
  if (!await exists(path)) return { schema_version: "1.0.0", projects: [] };
  const value = await readJson(path);
  if (value.schema_version !== "1.0.0" || !Array.isArray(value.projects)
    || value.projects.some((entry) => !entry || typeof entry.root !== "string" || !entry.root || typeof entry.active !== "boolean"
      || !Array.isArray(entry.initiatives) || !entry.initiatives.length
      || entry.initiatives.some((id) => typeof id !== "string" || !id.trim()) || new Set(entry.initiatives).size !== entry.initiatives.length)
    || value.projects.some((entry, index) => value.projects.slice(0, index).some((other) => sameRoot(entry.root, other.root)))) {
    throw new Error(t("AUTONOMY-INVALID: registro de autonomía inválido"));
  }
  return value;
}

export async function projectAutonomy(root, { env = process.env } = {}) {
  const entry = (await registry(env)).projects.find((item) => sameRoot(item.root, root));
  const legacy = await exists(join(machinePaths(env).home, "autonomy-window.json"));
  if (!entry) return { state: "off", active: false, initiatives: [], legacy_schedule: legacy,
    why: t("autonomía apagada: enciéndela con nilo autonomy:on --initiatives ID[,ID…]") };
  const locations = await exists(join(root, ".Nilo")) ? [...(await unitLocations(root)).values()] : [];
  const progress = entry.initiatives.map((id) => ({ initiative: id,
    open_units: locations.filter((item) => item.initiative_id === id && isOpenStatus(item.item.status)).length }));
  return { ...entry, state: entry.active ? "active" : entry.completed_at ? "completed" : "off", legacy_schedule: legacy,
    progress,
    why: entry.active ? t`autonomía activa para ${entry.initiatives.join(", ")}` : entry.completed_at ? t("lista terminada: autonomía apagada") : t("autonomía apagada") };
}

/**
 * Lo que una sesión desatendida puede trabajar, y si debe seguir. La de
 * trabajo, la lista que autorizó el propietario mientras la autonomía siga
 * encendida (AU1); la de inspección, sólo su pasada (`inspeccion-proyecto`)
 * mientras la inspección del proyecto siga encendida, con la autonomía
 * encendida o no (AU2, 1.3.0); la que sigue una conversación cortada por el cupo,
 * sólo la initiative que se cortó mientras `resume:on` siga puesto (MC7, 1.7.3). Una sola respuesta: la leen `next`, el Stop de
 * la sesión y su supervisor. Sin sesión desatendida, null.
 */
export async function unattendedAuthority(root, { env = process.env, session = null } = {}) {
  const id = session?.session_id ?? env[UNATTENDED_ENV];
  if (!id) return null;
  const record = session ?? await readUnattended(root, id).catch(() => null);
  if (record?.motive === INSPECT_MOTIVE) {
    const inspection = await projectInspection(root, env);
    return { motive: INSPECT_MOTIVE, active: inspection.enabled, scope: [INSPECTION_INITIATIVE],
      why: inspection.enabled ? t("inspección encendida") : t("el propietario apagó la inspección de este proyecto") };
  }
  if (record?.motive === QUOTA_MOTIVE) {
    const enabled = await resumeEnabled(root, env);
    return { motive: QUOTA_MOTIVE, active: enabled, scope: [record.step.initiative], why: enabled ? t("el propietario pidió seguir al volver el cupo") : t("el propietario apagó la reanudación en este proyecto") };
  }
  const autonomy = await projectAutonomy(root, { env });
  return { motive: "work", active: autonomy.active, scope: autonomy.active ? autonomy.initiatives : [], why: autonomy.why };
}

export async function activateAutonomy({ project = ".", initiatives, daily, zone, positionals = [], env = process.env, now = new Date(), dryRun = false } = {}) {
  assertAttended(env, t("activar la autonomía"));
  if (daily || zone !== undefined || positionals.length) throw new Error(t("AUTONOMY-SCHEDULE-RETIRED: usa nilo autonomy:on --initiatives ID[,ID…]"));
  const ids = Array.isArray(initiatives) ? initiatives : typeof initiatives === "string" ? initiatives.split(",") : [];
  if (!ids.length || ids.some((id) => typeof id !== "string" || !id.trim() || id !== id.trim()) || new Set(ids).size !== ids.length) {
    throw new Error(t("AUTONOMY-INITIATIVES-INVALID: indica una lista de initiatives distintas con --initiatives ID[,ID…]"));
  }
  const root = await resolveProject(project);
  const machine = await readMachine(env);
  const registered = machine?.projects.find((entry) => sameRoot(entry.root, root));
  if (!registered) throw new Error(t`AUTONOMY-NOT-REGISTERED: ${root} no está registrado en esta máquina`);
  const locations = [...(await unitLocations(root)).values()];
  for (const id of ids) if (!locations.some((entry) => entry.initiative_id === id && isOpenStatus(entry.item.status))) {
    throw new Error(t`AUTONOMY-INITIATIVE-NOT-OPEN: ${id} no es una initiative viva con trabajo abierto`);
  }
  // Lo que lanzará el primer despertar (CO3, 1.5.0), antes de encenderlo; con --dry-run, sólo eso.
  const { provider } = parseAccount(registered.account);
  const { autonomyPreview } = await import("#autonomy/preview");
  const preview = await autonomyPreview(root, { initiatives: ids, provider });
  const budget = await declaredBudget(root, provider);
  const budgetAdvice = budget ? { budget } : { recommendation: t`declara un presupuesto de consumo para que el automático deje de lanzar antes de agotar la cuenta: agent_runtime.budget.${provider}.tokens_per_window en .Nilo/config.json (corta al 70 % de una ventana de 5 h)` };
  if (dryRun) return { status: "dry-run", initiatives: ids, preview, ...budgetAdvice, why: t("no se encendió nada: es lo que lanzaría el primer despertar ahora") };
  return withLock(machinePaths(env).locks, "autonomy", async () => {
    const data = await registry(env);
    const entry = { root, active: true, initiatives: ids, set_by: "owner", set_at: now.toISOString() };
    data.projects = [...data.projects.filter((item) => !sameRoot(item.root, root)), entry];
    await writeJsonAtomic(machinePaths(env).autonomy, data);
    // Sin presupuesto, el automático sólo frena al agotar la cuenta (CO2, 1.5.0): se recomienda declararlo.
    return { status: "active", autonomy: entry, preview, why: t("La autonomía trabaja la lista en orden hasta terminarla o apagarse; puede gastar el cupo disponible. Cada sesión tiene un límite de tiempo."),
      ...budgetAdvice };
  });
}

export async function deactivateAutonomy({ project = ".", env = process.env, now = new Date() } = {}) {
  assertAttended(env, t("apagar la autonomía"));
  const root = await resolveProject(project);
  return withLock(machinePaths(env).locks, "autonomy", async () => {
    const data = await registry(env);
    const entry = data.projects.find((item) => sameRoot(item.root, root));
    if (!entry?.active) return { status: "off", why: t("autonomía apagada") };
    entry.active = false; entry.stopped_at = now.toISOString();
    await writeJsonAtomic(machinePaths(env).autonomy, data);
    return { status: "off", why: t("autonomía apagada; la sesión en curso se detiene") };
  });
}

export async function completeIfFinished(root, { env = process.env, now = new Date() } = {}) {
  return withLock(machinePaths(env).locks, "autonomy", async () => {
    const data = await registry(env);
    const entry = data.projects.find((item) => sameRoot(item.root, root));
    if (!entry?.active) return { completed: false, autonomy: await projectAutonomy(root, { env }) };
    const locations = [...(await unitLocations(root)).values()];
    if (locations.some((item) => entry.initiatives.includes(item.initiative_id) && isOpenStatus(item.item.status))) {
      return { completed: false, autonomy: await projectAutonomy(root, { env }) };
    }
    entry.active = false; entry.completed_at = now.toISOString();
    await writeJsonAtomic(machinePaths(env).autonomy, data);
    return { completed: true, autonomy: await projectAutonomy(root, { env }) };
  });
}
