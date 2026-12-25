import { sameRoot } from "#autonomy/machine";
import { projectAutonomy } from "#autonomy/activation";
import { wakeRuns } from "#autonomy/wake-records";
import { listUnattended, writeUnattended } from "#autonomy/unattended-store";
import { projectInspectionStatus } from "#autonomy/inspection-schedule";
import { budgetReport } from "#runtime/usage-budget";

/**
 * Lo que pasó sin el propietario (A1, 21.6.0): los despertares desde su última
 * presencia, lo que hizo cada sesión desatendida y el estado de la autonomía.
 * Lo lleva el parte (`nilo report`) y, una vez por sesión
 * terminada, el contexto de su primer mensaje (`next`).
 */

/** Una sesión desatendida en palabras del parte. */
export function unattendedSummary(session) {
  return Object.fromEntries(Object.entries({
    session_id: session.session_id, status: session.status, motive: session.motive ?? "work", account: session.account, started_at: session.started_at, finished_at: session.finished_at ?? null,
    branch: session.branch?.name ?? null, step: session.step?.do ?? null, initiative: session.step?.initiative ?? null,
    interrupted: session.interrupted ? `${session.interrupted.by}: ${session.interrupted.why ?? session.interrupted.signal ?? ""}`.trim() : null,
    account_paused: session.account_paused ? { reason: session.account_paused.reason, until: session.account_paused.until } : null,
    last_message: session.last_message ?? null,
  }).filter(([, value]) => value !== null));
}

/**
 * El parte de la autonomía de un proyecto desde `since` (sin él, lo último): el
 * estado de la autonomía, los despertares (los que lanzaron o fallaron, enteros; los que no
 * hicieron nada, contados por motivo) y las sesiones desatendidas.
 */
export async function autonomyReport(root, since, { env = process.env, now = new Date() } = {}) {
  const autonomy = await projectAutonomy(root, { env });
  const { wakes } = await wakeRuns({ env, ...(since ? { since } : {}) });
  const launched = [], failed = [], skipped = {};
  for (const wake of wakes) {
    const entry = wake.projects.find((project) => sameRoot(project.root, root));
    // Un tick que no llegó a los proyectos (apagado, PC ocupada) también cuenta, por su motivo.
    const outcome = entry?.outcome ?? (wake.projects.length ? null : wake.outcome);
    if (!outcome) continue;
    const reason = entry?.reason ?? wake.reason;
    if (outcome === "launched") launched.push({ at: wake.at, motive: entry.motive ?? "work", session: entry.session?.session_id ?? null, status: entry.session?.status ?? "RUNNING", why: entry.why });
    else if (outcome === "failed") failed.push({ at: wake.at, reason, why: entry?.why ?? wake.why });
    else skipped[reason] = (skipped[reason] ?? 0) + 1;
  }
  const sessions = (await listUnattended(root)).filter((session) => !since || Date.parse(session.started_at) >= Date.parse(since));
  const budget = await budgetReport(root, { now: now.getTime() });
  return { autonomy,
    inspection: await projectInspectionStatus(root, { env, now }),
    // Lo gastado en la ventana de cada presupuesto (CO2, 1.5.0).
    ...(budget.length ? { budget } : {}),
    wakes: { total: launched.length + failed.length + Object.values(skipped).reduce((sum, count) => sum + count, 0), launched, failed, skipped },
    unattended: sessions.map(unattendedSummary) };
}

/**
 * Las sesiones desatendidas terminadas que aún no se le nombraron al
 * propietario, sin marcarlas: el contexto de su sesión avisa una vez de cada
 * una, como del final de un run externo (T1, 21.5.0). Marcarlas es un efecto
 * aparte (`markUnattendedAnnounced`), tras entregarlas a una sesión que no es
 * desatendida (V1, 22.4.1).
 */
export async function unannouncedFinishedUnattended(root) {
  // Una sin nombrar no está asentada: nunca está archivada.
  return (await listUnattended(root, { includeArchived: false })).filter((session) => session.status !== "RUNNING" && !session.announced_at);
}

/** Anota como nombradas las sesiones desatendidas ya entregadas. Idempotente. */
export async function markUnattendedAnnounced(root, ids, { now = Date.now() } = {}) {
  const at = new Date(now).toISOString();
  const pending = new Set(ids);
  const fresh = (await listUnattended(root, { includeArchived: false })).filter((session) => pending.has(session.session_id) && !session.announced_at);
  return Promise.all(fresh.map((session) => writeUnattended(root, { ...session, announced_at: at })));
}
