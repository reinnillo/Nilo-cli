import { randomBytes } from "node:crypto";
import { noteDeadline } from "#core/operation-inputs";
import { readdir } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths } from "#core/paths";
import { forgetScopedRead, scopedList, scopedRead, scopedText } from "#core/read-scope";
import { archivedIds, markArchived } from "#core/archive-marks";
import { closeLostAgents } from "#core/lost-agents";
import { t } from "#core/texts";
import { recordStage } from "#runtime/timing-ledger";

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
  if (typeof runId !== "string" || !RUN_ID.test(runId)) throw new Error(t`EXTERNAL-RUN-UNKNOWN: ${JSON.stringify(runId)} no es un id de run externo (ext-…)`);
  return join(externalRunsDirectory(root), runId);
}

export const externalRunPath = (root, runId) => join(externalRunDirectory(root, runId), "run.json");

export async function writeExternalRun(root, record) {
  const ending = record.status !== "RUNNING" && record.role_run?.agent_id;
  const previous = ending ? await readJson(externalRunPath(root, record.run_id)).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  }) : null;
  // Sólo la creación abre la medición; los latidos confirman el estado observado, también tras un corte por latido.
  const opening = record.status === "RUNNING" && !record.timing_started_at && !(await exists(externalRunPath(root, record.run_id)));
  if (opening) record = { ...record, timing_started_at: record.started_at ?? null };
  await writeJsonAtomic(externalRunPath(root, record.run_id), record);
  forgetRunIndex(root);
  if (ending && (!previous || previous.status === "RUNNING")) {
    const { releaseHolderClaims } = await import("#work/claims");
    await releaseHolderClaims({ project: root, owners: [record.role_run.agent_id], via: "external-run-ended" });
  }
  if (record.timing_started_at) {
    await recordStage(root, { id: `external:${record.run_id}`, kind: "provider+tool", source: "external-run",
      run_id: record.run_id, provider: record.provider, unit: record.work_item_id, initiative: record.initiative_id ?? null,
      delegation: record.role_run?.delegation_id, started_at: record.timing_started_at,
      ended_at: record.status === "RUNNING" ? null : record.finished_at ?? null, outcome: record.status,
      observed_at: record.status === "RUNNING" ? record.heartbeat_at ?? record.started_at : record.finished_at ?? null,
      end_source: record.status === "RUNNING" ? null : record.interrupted?.by === "heartbeat" ? "heartbeat-detection" : "run-finish",
      detail: t("total del run externo; modelo y herramientas sin separar") });
  }
  return record;
}

/** El run, o un error que dice que no existe. */
export async function readExternalRun(root, runId) {
  const path = externalRunPath(root, runId);
  if (!(await exists(path))) throw new Error(t`EXTERNAL-RUN-UNKNOWN: no hay run ${runId} en .Nilo/runtime/external`);
  return readJson(path);
}

/**
 * El latido de un run vivo (K2, 21.3.0): quien lo lanzó lo reescribe cada
 * `HEARTBEAT_MS` (`#core/processes`). Un `RUNNING` cuyo último latido (o su arranque, en un run de
 * 21.2.x, que no latía) tiene más de `STALE_AFTER_MS` perdió a quien lo lanzó:
 * murió por el límite de la herramienta, la sesión cerrada o un reinicio. El
 * margen es de ocho latidos para que una máquina cargada no lo dé por muerto.
 */
export const STALE_AFTER_MS = 120_000;

/**
 * Un `RUNNING` sin latido reciente, tal como se lee: cortado (V1, 22.4.1). Lo
 * deriva cada lector al leer, sin escribir; hasta 22.4.0 lo marcaba en disco el
 * primero que leía (también la vista y `wake`). `detected_by` es de quien lo
 * persiste (`markStaleRuns`); al leer es `null`.
 */
function withStaleCut(run, { detectedBy = null, staleAfterMs = STALE_AFTER_MS, now = Date.now() } = {}) {
  if (run.status !== "RUNNING") return run;
  const beat = Date.parse(run.heartbeat_at ?? run.started_at);
  // Vivo hasta que su latido caduca: lo que se decidió con él vale hasta entonces (RD3, 1.6.0).
  if (Number.isFinite(beat) && now - beat < staleAfterMs) { noteDeadline(beat + staleAfterMs); return run; }
  return { ...run, status: "INTERRUPTED", finished_at: new Date(now).toISOString(),
    interrupted: { by: "heartbeat", detected_by: detectedBy, last_heartbeat: run.heartbeat_at ?? null,
      ...(run.child_pid ? { orphan_pid: run.child_pid, host: run.runner?.host ?? null } : {}) } };
}

/** Los runs que se leen cortados por falta de latido, sin escribir nada: la decisión de `next` los nombra. */
export async function staleRuns(root, { now = Date.now() } = {}) {
  // Un run archivado nunca está RUNNING: sólo los vivos pueden quedarse sin latido.
  return (await recordedRuns(root, {}, { includeArchived: false })).map((run) => [run, withStaleCut(run, { now })]).filter(([run, cut]) => cut !== run).map(([, cut]) => cut);
}

/**
 * Persiste el corte de cada `RUNNING` sin latido reciente y los devuelve. Lo
 * llaman los comandos que actúan sobre runs (`external:list`, `external:run`,
 * `external:status`) y los efectos de `next` (`applyNextEffects`), con su
 * nombre en `detected_by`. Cierra a su agente si quien lo llevaba ya no existe y
 * es el mismo proceso (AG1, 1.8.0): `interrupted.agent` dice qué fue de él. Sin
 * poder probarlo no se mata nada, y su número queda en `orphan_pid`. Si el run seguía vivo, su próximo
 * latido o su final lo vuelven a escribir.
 */
export async function markStaleRuns(root, { detectedBy, staleAfterMs = STALE_AFTER_MS, now = Date.now() } = {}) {
  const marked = [];
  for (const run of await recordedRuns(root, {}, { includeArchived: false })) {
    const cut = withStaleCut(run, { detectedBy: detectedBy ?? null, staleAfterMs, now });
    if (cut === run) continue;
    if (run.child_pid) {
      const [lost] = await closeLostAgents({ run: run.run_id });
      cut.interrupted.agent = lost?.outcome ?? "unknown";
      if (["closed", "gone"].includes(cut.interrupted.agent)) delete cut.interrupted.orphan_pid;
    }
    await writeExternalRun(root, cut);
    marked.push(cut);
  }
  return marked;
}

/**
 * Los runs, del más antiguo al más reciente, filtrados por unit, proveedor o
 * initiative, como se leen: un `RUNNING` sin latido sale cortado. Un directorio
 * sin `run.json` legible no es un run. Una decisión pasa `includeArchived: false`
 * y no abre los que el archivado marcó (N1, 1.0.25): asentados y de una unit o
 * initiative que ya no está viva, así que ninguna decisión pregunta por ellos.
 */
export async function listExternalRuns(root, filters = {}, { now = Date.now(), includeArchived = true } = {}) {
  return (await recordedRuns(root, filters, { includeArchived })).map((run) => withStaleCut(run, { now }));
}

/** Los registros tal como están en disco: sólo para quien los reescribe. */
async function recordedRuns(root, { unit, provider, initiative } = {}, { includeArchived = true } = {}) {
  const index = await scopedRead(runIndexKey(root, includeArchived), () => runIndex(root, includeArchived));
  const filters = [["work_item_id", unit], ["provider", provider], ["initiative_id", initiative]].filter(([, value]) => value !== undefined);
  const candidates = filters.map(([field, value]) => index.by[field].get(value) ?? []).sort((left, right) => left.length - right.length)[0] ?? index.all;
  // El índice guarda textos: cada lector recibe objetos propios y sólo parsea sus resultados.
  return candidates.map((text) => JSON.parse(text)).filter((run) => filters.every(([field, value]) => run[field] === value));
}

const runIndexKey = (root, includeArchived) => `external-runs:${externalRunsDirectory(root)}:${includeArchived}`;

function forgetRunIndex(root) {
  for (const archived of [true, false]) forgetScopedRead(runIndexKey(root, archived));
  forgetScopedRead(`list:${externalRunsDirectory(root)}`);
}

/** Una sola clasificación por operación: antes cada unit recorría y parseaba todo el histórico (NX2). */
async function runIndex(root, includeArchived) {
  const directory = externalRunsDirectory(root);
  const runs = [];
  // En un ámbito de lectura (1.0.24) el directorio se lista una vez: una decisión pregunta por los runs de cada unit.
  const entries = await scopedList(directory);
  const archived = includeArchived ? new Set() : archivedIds(entries);
  const pending = entries.filter((entry) => entry.isDirectory() && RUN_ID.test(entry.name) && !archived.has(entry.name));
  // Lecturas independientes, acotadas para no abrir miles de handles a la vez.
  for (let offset = 0; offset < pending.length; offset += 32) {
    const batch = await Promise.all(pending.slice(offset, offset + 32).map((entry) => scopedText(join(directory, entry.name, "run.json"))
      .then((text) => ({ record: JSON.parse(text), text })).catch(() => null)));
    runs.push(...batch.filter((entry) => entry?.record));
  }
  runs.sort((left, right) => String(left.record.started_at).localeCompare(String(right.record.started_at)) || left.record.run_id.localeCompare(right.record.run_id));
  const by = Object.fromEntries(["work_item_id", "provider", "initiative_id"].map((field) => [field, new Map()]));
  for (const { record, text } of runs) for (const [field, values] of Object.entries(by)) {
    if (!values.has(record[field])) values.set(record[field], []);
    values.get(record[field]).push(text);
  }
  return { all: runs.map(({ text }) => text), by };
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
 * ¿Su informe llega a la sesión por el registro? Sólo el de un run de capacidad
 * (B1, 21.5.0). Un run de rol (`role_run`, E2 22.5.0) entrega su resultado por
 * su delegación —fichero de entrega y ciclo de código—, nunca por
 * `external:status`: hasta 1.6.0 nacía con `delivered_at: null` y nadie lo fijaba,
 * así que cada uno terminado contaba para siempre como pendiente de leer (RD1).
 * Un run anterior a 21.5.0 no tiene el campo: su informe viajó por el stdout de
 * quien lo lanzó.
 */
const reportsThroughRegistry = (run) => !run.role_run && run.delivered_at !== undefined;

/**
 * ¿Terminó sin que su informe llegara a la sesión? (B1, 21.5.0). Un run de
 * capacidad nace con `delivered_at: null` y lo fija la respuesta que lleva su
 * informe (`external:run` al esperar, `external:status --run`). Una sola regla
 * para `next`, el aviso de terminados, el archivado, la vista y la necesidad
 * externa.
 */
export const undelivered = (run) => run.status !== "RUNNING" && reportsThroughRegistry(run) && run.delivered_at === null;

/**
 * Los runs terminados sin entregar que todavía no se nombraron a la sesión
 * (T1, 21.5.0), sin marcarlos: el contexto de la sesión avisa una vez de cada
 * uno. Sigue sin entregar hasta que alguien lea su informe; el aviso sólo no se
 * repite. Marcarlos es un efecto aparte (`markRunsAnnounced`), tras entregarlos.
 */
export async function unannouncedFinishedRuns(root, { now = Date.now() } = {}) {
  // Uno sin entregar no está asentado: nunca está archivado.
  return (await listExternalRuns(root, {}, { now, includeArchived: false })).filter((run) => undelivered(run) && !run.announced_at);
}

/**
 * Marca como archivado cada run asentado —terminado y entregado, o de rol, que
 * entrega por su delegación (RD1, 1.6.0)— cuya unit, o su
 * initiative si no tiene unit, ya no está viva (N1, 1.0.25). Lo de una unit viva
 * se queda: su decisión lee sus runs terminados (lo que produjeron, si cubren su
 * necesidad). Lo llama el archivado del trabajo con lo que sigue en `queue/`.
 */
export async function archiveSettledRuns(root, { liveUnits, liveInitiatives }) {
  const directory = externalRunsDirectory(root);
  const marked = [];
  for (const run of await recordedRuns(root, {}, { includeArchived: false })) {
    if (run.status === "RUNNING" || undelivered(run)) continue;
    const live = run.work_item_id ? liveUnits.has(run.work_item_id) : Boolean(run.initiative_id) && liveInitiatives.has(run.initiative_id);
    if (live || !RUN_ID.test(String(run.run_id))) continue;
    await markArchived(directory, run.run_id);
    marked.push(run.run_id);
  }
  if (marked.length) forgetRunIndex(root);
  return marked;
}

/**
 * Anota como nombrados los runs que ya se entregaron en el contexto de una
 * sesión (V1, 22.4.1). Idempotente: uno ya anotado se deja como está. Lee el
 * registro en disco, así que un run que sólo se leía cortado queda cortado.
 */
export async function markRunsAnnounced(root, runIds, { now = Date.now(), detectedBy = null } = {}) {
  const at = new Date(now).toISOString();
  const marked = [];
  for (const runId of runIds) {
    const run = await readExternalRun(root, runId).catch(() => null);
    if (!run || run.announced_at) continue;
    marked.push(await writeExternalRun(root, { ...withStaleCut(run, { detectedBy, now }), announced_at: at }));
  }
  return marked;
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
    // Qué agente es (E3, 22.5.0): el rol que ejecuta la otra CLI y su delegación, o nada si es un run de capacidad.
    role: run.role_run?.role ?? null, agent_id: run.role_run?.agent_id ?? null, delegation: run.role_run?.delegation_id ?? null,
    started_at: run.started_at ?? null, finished_at: run.finished_at ?? null,
    heartbeat_age_s: live ? seconds(run.heartbeat_at ?? run.started_at, now) : null,
    elapsed_s: seconds(run.started_at, live ? now : Date.parse(run.finished_at ?? "") || now),
    timeout_minutes: run.timeout_minutes ?? null,
    produced: live && run.out ? await producedFiles(root, run.out) : run.produced ?? [],
    delivered: reportsThroughRegistry(run) ? run.delivered_at !== null : null,
  }).filter(([, value]) => value !== null));
}
