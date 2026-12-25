import { join } from "node:path";
import { readJson } from "#core/json";
import { harnessPaths } from "#core/paths";
import { t } from "#core/texts";
import { memoryEntries } from "#knowledge/memory";
import { memoryReviewDue } from "#knowledge/memory-review";

export const maintenanceDir = (root) => join(harnessPaths(root).runtime, "memory-maintenance");

export const statePath = (root) => join(maintenanceDir(root), "state.json");

export const reviewPath = (root, id) => {
  if (typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id)) throw new Error(t("MEMORY-REVIEW-ID: identificador de revisión inválido"));
  return join(maintenanceDir(root), "reviews", `${id}.json`);
};

export async function readOptional(path) {
  try { return await readJson(path); } catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

export async function pendingMemoryReview(root) {
  const state = await readOptional(statePath(root));
  if (!state?.pending) return null;
  const review = await readOptional(reviewPath(root, state.pending));
  if (!review) throw new Error(t("MEMORY-REVIEW-MISSING: falta la revisión pendiente; no se inició otra"));
  if (!["awaiting_review", "applying", "completed", "restored", "cancelled"].includes(review.status)) {
    throw new Error(t("MEMORY-REVIEW-INVALID: el estado de la revisión pendiente no se reconoce"));
  }
  return ["awaiting_review", "applying"].includes(review.status) ? review : null;
}

/** Es una propuesta de baja prioridad: consultar el estado no lanza agentes ni escribe. */
export async function memoryMaintenanceStatus(root, { now = Date.now(), readOnly = false } = {}) {
  const pending = await pendingMemoryReview(root);
  if (pending) return { due: true, review: pending.id, last_dispatched_at: pending.last_dispatched_at ?? null, step: { do: t("Terminar la revisión de memoria"), maintenance: "memory",
    command: "nilo memory:review:finish --response .Nilo/runtime/planning/memory-review-response.json",
    why: t("lee nilo memory:review, contrasta cada par y sus fuentes, escribe el juicio JSON indicado por la guía knowledge-placement y aplica el resultado") } };
  let previous = await readOptional(statePath(root));
  if (previous?.pending) {
    const completed = await readOptional(reviewPath(root, previous.pending));
    if (completed?.completed_at) previous = { ...previous, reviewed_at: completed.completed_at, fingerprint: completed.fingerprint_after ?? completed.fingerprint, source_pending: false };
    else if (completed?.status === "cancelled") previous = { ...previous, source_pending: true };
  }
  const entries = await memoryEntries(root, { readOnly });
  const due = memoryReviewDue(entries, previous, now);
  if (!due.due && previous?.source_pending) return { due: true, reason: "sources_changed", step: { do: t("Revisar la memoria del proyecto"), maintenance: "memory",
    command: "nilo memory:review", why: t("una fuente citada cambió desde la revisión anterior") } };
  const checkedAt = Date.parse(previous?.checked_at ?? "");
  if (!due.due && entries.some((entry) => entry.sources.some((source) => source.sha256)) && Number.isFinite(checkedAt) && now - checkedAt >= 3_600_000) {
    return { due: true, reason: "source_check", step: { do: t("Comprobar fuentes de la memoria"), maintenance: "memory", command: "nilo memory:review:check",
      why: t("venció la comprobación acotada de fuentes, sin llamar a un agente") } };
  }
  if (!due.due) return null;
  return { due: true, reason: due.reason, step: { do: t("Revisar la memoria del proyecto"), maintenance: "memory", command: "nilo memory:review",
    why: t`la revisión de memoria está pendiente (${due.reason}); prepara candidatos y deja las dudas sin fusionar` } };
}
