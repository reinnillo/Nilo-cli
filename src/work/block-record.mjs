import { mkdir, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths } from "#core/paths";
import { withLock } from "#core/lock";
import { parseBlockRef } from "#work/blocks";

/**
 * El registro de un bloque (8.1.0; H2 de 9.0.0): su única fuente de lo que le
 * pasó. En orden, cada auditoría con su veredicto y cada diagnóstico del
 * debugger (`entries`), y los seguimientos que el bloque abrió (`follow_ups`).
 *
 * Una entrada sin `kind` es una auditoría escrita antes de 9.0.0.
 */

export const BLOCK_RECORD_SCHEMA_VERSION = "2.2.0";

export function blockRecordPath(root, ref) {
  const { initiative_id: initiative, block_id: block } = parseBlockRef(ref);
  return join(harnessPaths(root).runtime, "block-audits", initiative, `${block}.json`);
}

function relative(root, path) {
  return path.slice(root.length + 1).replaceAll("\\", "/");
}

function normalized(record, ref) {
  const entries = (record?.entries ?? record?.audits ?? []).map((entry) => ({ kind: "audit", ...entry }));
  return { schema_version: BLOCK_RECORD_SCHEMA_VERSION, block: ref, entries, follow_ups: record?.follow_ups ?? [] };
}

export async function readBlockRecord(root, ref) {
  const path = blockRecordPath(root, ref);
  return normalized((await exists(path)) ? await readJson(path) : null, ref);
}

async function mutateRecord(root, ref, mutate) {
  const path = blockRecordPath(root, ref);
  return withLock(harnessPaths(root).locks, "block-audit", async () => {
    const record = normalized((await exists(path)) ? await readJson(path) : null, ref);
    const result = mutate(record);
    await mkdir(dirname(path), { recursive: true });
    await writeJsonAtomic(path, record);
    return { path: relative(root, path), result };
  });
}

/** Añade una entrada (`audit` o `diagnosis`) al final del registro. */
export async function appendBlockEntry(root, ref, entry) {
  return (await mutateRecord(root, ref, (record) => { record.entries.push(entry); })).path;
}

/** La última auditoría del bloque, si la hay. */
function lastAudit(record) {
  return record.entries.filter((entry) => entry.kind === "audit").at(-1) ?? null;
}

/**
 * El diagnóstico que vale para la siguiente auditoría: el último, si llegó
 * después de la última auditoría. Un diagnóstico vale para una sola auditoría.
 */
export function pendingDiagnosis(record) {
  const last = lastJudging(record);
  return last?.kind === "diagnosis" ? last : null;
}

/** ¿Espera el bloque el diagnóstico del debugger? Su última entrada es una auditoría BLOCKED por la suite. */
export function awaitingDiagnosis(record) {
  const last = lastJudging(record);
  return last?.kind === "audit" && last.verdict === "BLOCKED" && last.blocked_by !== "instability" ? last : null;
}

/**
 * Una auditoría que paró porque lo instalado no era lo del lockfile (H3, 9.0.0) o
 * porque a la copia le faltaba algo sin guardar (JU1, 1.8.4) no juzgó el bloque:
 * ni gasta el diagnóstico pendiente ni espera al debugger.
 */
const stoppedBy = (entry, ...causes) => entry.kind === "audit" && causes.includes(entry.blocked_by);

/**
 * Un juicio de parte del bloque (VF2, 1.7.0): alguna hermana seguía abierta, así
 * que no corrió la comprobación conjunta. Tampoco dice nada de ella: ni gasta su
 * diagnóstico ni levanta el que se espera.
 */
const apartFromBlock = (entry) => entry.kind === "audit" && entry.joint === false;

function lastJudging(record) {
  return record.entries.filter((entry) => !stoppedBy(entry, "dependencies", "unsaved") && !apartFromBlock(entry)).at(-1) ?? null;
}

/** Los commits de las units que se cerraron después de la última comprobación conjunta en PASS: se despliegan con la siguiente, no antes. */
export function commitsApart(record) {
  const audits = record.entries.filter((entry) => entry.kind === "audit");
  const joint = audits.findLastIndex((entry) => entry.verdict === "PASS" && !apartFromBlock(entry));
  return audits.slice(joint + 1).flatMap((entry) => Object.values(entry.commits ?? {}));
}

/** La auditoría que paró por la deriva de dependencias, si es la última entrada: el bloque espera la instalación. */
export function awaitingInstall(record) {
  const last = record.entries.at(-1);
  return last && stoppedBy(last, "dependencies") ? last : null;
}

/** La que paró porque la prueba necesita ficheros sin guardar, si es la última entrada: el bloque espera a que se guarden. */
export function awaitingSave(record) {
  const last = record.entries.at(-1);
  return last && stoppedBy(last, "unsaved") ? last : null;
}

const followUpKey = (entry) => `${entry.kind}:${entry.category ?? ""}:${entry.validation ?? ""}:${entry.finding ?? ""}:${entry.failures?.[0] ?? ""}`;

/**
 * Abre los seguimientos que aún no están abiertos (misma clase, categoría y
 * validación), cada uno con su id estable en el bloque. Devuelve los del registro
 * que corresponden a `entries`, nuevos o ya abiertos.
 */
export async function openFollowUps(root, ref, entries) {
  if (!entries.length) return [];
  const { block_id: block } = parseBlockRef(ref);
  return (await mutateRecord(root, ref, (record) => entries.map((entry) => {
    const existing = record.follow_ups.find((value) => followUpKey(value) === followUpKey(entry));
    if (existing) return existing;
    const opened = { id: `FU-${block}-${record.follow_ups.length + 1}`, ...entry, opened_at: new Date().toISOString() };
    record.follow_ups.push(opened);
    return opened;
  }))).result;
}

/** Las referencias de los bloques que tienen registro. */
export async function recordedBlocks(root) {
  const base = join(harnessPaths(root).runtime, "block-audits");
  if (!(await exists(base))) return [];
  const refs = [];
  for (const initiative of await readdir(base, { withFileTypes: true })) {
    if (!initiative.isDirectory()) continue;
    for (const file of await readdir(join(base, initiative.name))) {
      if (file.endsWith(".json")) refs.push(`${initiative.name}/${file.slice(0, -".json".length)}`);
    }
  }
  return refs.sort();
}

export { lastAudit };
