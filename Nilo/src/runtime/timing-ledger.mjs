import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { withLock } from "#core/lock";
import { harnessPaths } from "#core/paths";

/** Etapas observadas por sus dueños. Una revisión sustituye a la anterior por id.
 * Los intervalos pueden solaparse: ciclo, claim y herramienta no se suman.
 * null significa desconocido; nunca se reparte un total ni se reconstruye historia.
 */
export const STAGE_KINDS = Object.freeze(["model", "tool", "test", "coordination", "claim", "cycle",
  "wait-owner", "wait-capacity", "wait-provider", "exploration", "provider+tool"]);
export const timingLedgerPath = (root) => join(harnessPaths(root).runtime, "metrics", "stages.jsonl");

export async function recordStages(root, stages) {
  if (!stages.length) return [];
  const lines = stages.map((stage) => {
    if (!STAGE_KINDS.includes(stage?.kind) || typeof stage.id !== "string" || !stage.id
      || typeof stage.source !== "string" || !stage.source) throw new Error("TIMING-STAGE-INVALID: faltan id, kind o source válidos");
    const started = stage.started_at ?? null;
    const ended = stage.ended_at ?? null;
    for (const value of [started, ended]) {
      if (value !== null && (typeof value !== "string" || !Number.isFinite(Date.parse(value)))) throw new Error("TIMING-DATE-INVALID");
    }
    const duration = started && ended ? Date.parse(ended) - Date.parse(started) : null;
    // El reloj de pared y los extremos informados no garantizan orden. Es evidencia desconocida,
    // no una regla de autorización: medir nunca convierte una recuperación válida en un rechazo.
    return { ...stage, unit: stage.unit ?? null, delegation: stage.delegation ?? null,
      started_at: started, ended_at: ended, duration_ms: duration !== null && duration >= 0 ? duration : null,
      ...(duration !== null && duration < 0 ? { unmeasured: "el final informado precede al inicio" } : {}) };
  });
  await mkdir(join(harnessPaths(root).runtime, "metrics"), { recursive: true });
  await withLock(harnessPaths(root).locks, "timing-ledger", () => appendFile(timingLedgerPath(root), `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`, "utf8"));
  return lines;
}

export const recordStage = async (root, stage) => (await recordStages(root, [stage]))[0];

/** Sólo lee etapas ya registradas. No abre delegaciones, runs ni transcripts. */
export async function readStages(root, filters = {}) {
  const text = await readFile(timingLedgerPath(root), "utf8").catch((error) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  const stages = new Map();
  // Un append en curso puede dejar la última línea incompleta; aún no es un evento.
  for (const line of text.slice(0, text.lastIndexOf("\n") + 1).split("\n").filter(Boolean)) {
    const stage = JSON.parse(line);
    stages.set(stage.id, stage);
  }
  return [...stages.values()].filter((stage) => Object.entries(filters).every(([key, value]) => value === undefined || stage[key] === value));
}
