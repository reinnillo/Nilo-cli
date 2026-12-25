import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { readJson, writeJsonAtomic, writeTextAtomic } from "#core/json";
import { withLock } from "#core/lock";
import { harnessPaths } from "#core/paths";
import { t } from "#core/texts";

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
      || typeof stage.source !== "string" || !stage.source) throw new Error(t("TIMING-STAGE-INVALID: faltan id, kind o source válidos"));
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
      ...(duration !== null && duration < 0 ? { unmeasured: t("el final informado precede al inicio") } : {}) };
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

export const stageSummaryPath = (root) => join(harnessPaths(root).runtime, "metrics", "stages-by-month.json");

/**
 * Los tiempos anteriores a `before`, resumidos por mes y etapa, y el registro sin
 * ellos ni lo que otra línea sustituyó (RT2, 1.8.0). El resumen dice hasta cuándo
 * llega (`through`): si se corta entre los dos ficheros, repetirlo no cuenta dos veces.
 * Sin `apply` sólo dice cuánto sobra.
 */
export async function summarizeStages(root, { before, apply = false }) {
  const path = timingLedgerPath(root);
  const work = async () => {
    const text = await readFile(path, "utf8").catch((error) => { if (error.code === "ENOENT") return ""; throw error; });
    const time = (stage) => Date.parse(stage.ended_at ?? stage.started_at ?? "");
    const stages = await readStages(root);
    const old = stages.filter((stage) => time(stage) < before);
    const kept = stages.filter((stage) => !(time(stage) < before)).map((stage) => `${JSON.stringify(stage)}\n`).join("");
    const result = { lines: text.split("\n").filter(Boolean).length - (stages.length - old.length), bytes: Buffer.byteLength(text) - Buffer.byteLength(kept) };
    if (!apply || !result.lines) return result;
    const summary = await readStageSummary(root);
    const rows = new Map(summary.stages.map((row) => [JSON.stringify([row.month, row.kind, row.source, row.stage, row.outcome]), row]));
    for (const stage of old) {
      if (summary.through && time(stage) < Date.parse(summary.through)) continue;
      const identity = { month: new Date(time(stage)).toISOString().slice(0, 7), kind: stage.kind, source: stage.source, stage: stage.stage ?? null, outcome: stage.outcome ?? null };
      const key = JSON.stringify(Object.values(identity));
      const row = rows.get(key) ?? { ...identity, count: 0, measured: 0, duration_ms: 0, bytes: 0 };
      row.count += 1;
      if (Number.isFinite(stage.duration_ms)) { row.measured += 1; row.duration_ms += stage.duration_ms; }
      if (Number.isFinite(stage.bytes)) row.bytes += stage.bytes;
      rows.set(key, row);
    }
    if (old.length) await writeJsonAtomic(stageSummaryPath(root), { schema_version: "1.0.0", through: new Date(before).toISOString(), stages: [...rows.values()] });
    await writeTextAtomic(path, kept);
    return result;
  };
  return apply ? withLock(harnessPaths(root).locks, "timing-ledger", work) : work();
}

/** El resumen de lo que ya no está en el registro: `through` es hasta cuándo, null si no hay. */
export async function readStageSummary(root) {
  return readJson(stageSummaryPath(root)).catch((error) => { if (error.code === "ENOENT") return { through: null, stages: [] }; throw error; });
}
