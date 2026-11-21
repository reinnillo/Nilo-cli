import { randomBytes } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths } from "#core/paths";

/**
 * El almacén de los runs de agentes externos (R1, 21.3.0): el único que sabe
 * dónde vive un run y cómo se lee y se escribe su `run.json`.
 *
 * En 21.2.0 `runExternalAgent` lo escribía en línea. Lo leen también `next`, el
 * brief del rol, `external:list` y la detección de runs huérfanos: cada uno con
 * su propia lectura sería la misma regla repetida.
 */

/** Donde viven los runs de agentes externos: los escribe la CLI, salvo el `out/` de cada uno (`HARNESS_AREAS`). */
export const externalRunsDirectory = (root) => join(harnessPaths(root).runtime, "external");

/** Un id de run: `ext-<tiempo>-<azar>`. Nada más en el directorio empieza así. */
export const newExternalRunId = () => `ext-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;

const RUN_ID = /^ext-[a-z0-9]+-[a-f0-9]+$/;

export function externalRunDirectory(root, runId) {
  if (typeof runId !== "string" || !RUN_ID.test(runId)) throw new Error(`EXTERNAL-RUN-UNKNOWN: ${JSON.stringify(runId)} no es un id de run externo (ext-…)`);
  return join(externalRunsDirectory(root), runId);
}

export const externalRunPath = (root, runId) => join(externalRunDirectory(root, runId), "run.json");

export async function writeExternalRun(root, record) {
  await writeJsonAtomic(externalRunPath(root, record.run_id), record);
  return record;
}

/** El run, o un error que dice que no existe. */
export async function readExternalRun(root, runId) {
  const path = externalRunPath(root, runId);
  if (!(await exists(path))) throw new Error(`EXTERNAL-RUN-UNKNOWN: no hay run ${runId} en .Nilo/runtime/external`);
  return readJson(path);
}

/**
 * El latido de un run vivo (K2, 21.3.0): quien lo lanzó lo reescribe cada
 * `HEARTBEAT_MS`. Un `RUNNING` cuyo último latido (o su arranque, en un run de
 * 21.2.x, que no latía) tiene más de `STALE_AFTER_MS` perdió a quien lo lanzó:
 * murió por el límite de la herramienta, la sesión cerrada o un reinicio. El
 * margen es de ocho latidos para que una máquina cargada no lo dé por muerto.
 */
export const HEARTBEAT_MS = 15_000;
export const STALE_AFTER_MS = 120_000;

/**
 * Marca `INTERRUPTED` cada `RUNNING` sin latido reciente y los devuelve. Lo
 * llama el primer lector (`next`, `external:list`, `external:run`), con su
 * nombre en `detected_by`. No mata nada: un pid se reutiliza y podría ser de
 * otro proceso; el de la CLI que quedó huérfana se informa (`orphan_pid`) para
 * que lo mire quien administra la máquina. Si el run seguía vivo, su próximo
 * latido o su final lo vuelven a escribir.
 */
export async function markStaleRuns(root, { detectedBy, staleAfterMs = STALE_AFTER_MS, now = Date.now() } = {}) {
  const marked = [];
  for (const run of await listExternalRuns(root)) {
    if (run.status !== "RUNNING") continue;
    const beat = Date.parse(run.heartbeat_at ?? run.started_at);
    if (Number.isFinite(beat) && now - beat < staleAfterMs) continue;
    const interrupted = { ...run, status: "INTERRUPTED", finished_at: new Date(now).toISOString(),
      interrupted: { by: "heartbeat", detected_by: detectedBy ?? null, last_heartbeat: run.heartbeat_at ?? null,
        ...(run.child_pid ? { orphan_pid: run.child_pid, host: run.runner?.host ?? null } : {}) } };
    await writeExternalRun(root, interrupted);
    marked.push(interrupted);
  }
  return marked;
}

/**
 * Los runs, del más antiguo al más reciente, filtrados por unit, proveedor o
 * initiative. Un directorio sin `run.json` legible no es un run.
 */
export async function listExternalRuns(root, { unit, provider, initiative } = {}) {
  const directory = externalRunsDirectory(root);
  if (!(await exists(directory))) return [];
  const runs = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || !RUN_ID.test(entry.name)) continue;
    const record = await readJson(join(directory, entry.name, "run.json")).catch(() => null);
    if (!record) continue;
    if (unit !== undefined && record.work_item_id !== unit) continue;
    if (provider !== undefined && record.provider !== provider) continue;
    if (initiative !== undefined && record.initiative_id !== initiative) continue;
    runs.push(record);
  }
  return runs.sort((left, right) => String(left.started_at).localeCompare(String(right.started_at)) || left.run_id.localeCompare(right.run_id));
}

/** Los ficheros bajo `out` (relativo a la raíz), relativos a la raíz y con `/`: lo que produjo un run. */
export async function producedFiles(root, out) {
  const base = join(root, out);
  const walk = async (directory) => {
    if (!(await exists(directory))) return [];
    const files = [];
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) files.push(...await walk(path));
      else files.push(relative(root, path).split(sep).join("/"));
    }
    return files;
  };
  return (await walk(base)).sort();
}

/**
 * ¿Terminó sin que su informe llegara a la sesión? (B1, 21.5.0). Un run nace
 * con `delivered_at: null` y lo fija la respuesta que lleva su informe
 * (`external:run` al esperar, `external:status --run`). Un run anterior a
 * 21.5.0 no tiene el campo: su informe viajó por el stdout de quien lo lanzó.
 */
export const undelivered = (run) => run.status !== "RUNNING" && run.delivered_at === null;

/**
 * Los runs terminados sin entregar que todavía no se nombraron a la sesión
 * (T1, 21.5.0), anotados como nombrados (`announced_at`): el contexto de la
 * sesión avisa una vez de cada uno. Sigue sin entregar hasta que alguien lea su
 * informe; el aviso sólo no se repite.
 */
export async function announceFinishedRuns(root, { now = Date.now() } = {}) {
  const fresh = (await listExternalRuns(root)).filter((run) => undelivered(run) && !run.announced_at);
  const at = new Date(now).toISOString();
  return Promise.all(fresh.map((run) => writeExternalRun(root, { ...run, announced_at: at })));
}

const seconds = (from, to) => (Number.isFinite(Date.parse(from)) ? Math.max(0, Math.round((to - Date.parse(from)) / 1000)) : null);

/**
 * Un run como lo leen `external:status`, `next`, los hooks y la vista
 * (21.5.0): su estado, su latido, cuánto lleva, su límite, lo producido (en
 * uno vivo, lo que hay ya en su `out/`) y si falta entregarlo. Una sola
 * lectura para que ninguno guarde el estado aparte.
 */
export async function externalRunSummary(root, run, { now = Date.now() } = {}) {
  const live = run.status === "RUNNING";
  return Object.fromEntries(Object.entries({
    run: run.run_id, unit: run.work_item_id ?? null, initiative: run.initiative_id ?? null, provider: run.provider, status: run.status,
    started_at: run.started_at ?? null, finished_at: run.finished_at ?? null,
    heartbeat_age_s: live ? seconds(run.heartbeat_at ?? run.started_at, now) : null,
    elapsed_s: seconds(run.started_at, live ? now : Date.parse(run.finished_at ?? "") || now),
    timeout_minutes: run.timeout_minutes ?? null,
    produced: live && run.out ? await producedFiles(root, run.out) : run.produced ?? [],
    delivered: run.delivered_at === undefined ? null : run.delivered_at !== null,
  }).filter(([, value]) => value !== null));
}
