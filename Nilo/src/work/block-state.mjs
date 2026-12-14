import { getWorkItem } from "#work/work-items";
import { awaitingDiagnosis, awaitingInstall, readBlockRecord } from "#work/block-record";
import { dependencyDrift } from "#execution/dependency-drift";
import { readBlock } from "#work/blocks";
import { liveBlockRun } from "#work/block-runs";
import { readUnitCodeRun } from "#work/candidate";
import { auditedByAgent, isClosed } from "#work/unit-states";

/**
 * El estado de un bloque frente a su auditoría, sin la auditoría.
 *
 * Lo leen quien admite un claim del bloque (`claims`), quien lo delega
 * (`agents`), `next` y la propia auditoría (`block-audit`). La auditoría
 * orquesta claims, runs y commits, así que si este estado viviera en ella,
 * `claims` dependería de quien depende de `claims`: un ciclo de importación
 * (9.0.0, H2).
 */

export const BLOCK_AUDIT_SCHEMA_VERSION = "2.1.0";

/** Un bloque cuya suite falló espera al debugger: ni se audita ni lo toma un auditor hasta el diagnóstico. */
export function blockAwaitsDiagnosis(ref) {
  return new Error(`BLOCK-AWAITS-DIAGNOSIS: la suite del proyecto falló con el bloque ${ref} entero; antes de otra auditoría `
    + `el debugger nombra al culpable con nilo code:block:diagnose --block ${ref}`);
}

/**
 * Dónde está cada unit de código sin cerrar del bloque frente a su auditoría:
 *
 *   - `awaiting`: su run espera auditoría (una entrega sin juzgar o un PASS
 *     retenido por el bloque).
 *   - `working`: sin run, o con su run en otro estado (desarrollo, escalado,
 *     depuración o terminado sin PASS).
 *
 * Con el PASS del bloque cada unit llega a DONE y deja de contarse. Una unit
 * general no entrega un candidato que juzgar: sigue su vía y no retiene la
 * auditoría de sus hermanas de código.
 */
function phaseOf(run) {
  return run?.state === "AUDITING" ? "awaiting" : "working";
}

export async function blockAuditState(root, ref) {
  const block = await readBlock(root, ref);
  const units = [];
  for (const id of block.units) {
    const { item } = await getWorkItem(root, id);
    if (item.kind !== "code" || isClosed(item.status)) continue;
    const run = await readUnitCodeRun(root, id);
    units.push({ unit: id, status: item.status, risk: item.risk, run_state: run?.state ?? null, phase: phaseOf(run) });
  }
  // Quién cierra el bloque (A1, 20.0.0): un auditor si alguna unit es de riesgo alto; si no, su aceptación con la sesión.
  const closer = units.some((entry) => auditedByAgent(entry)) ? "auditor" : "acceptance";
  const of = (phase) => units.filter((entry) => entry.phase === phase).map((entry) => entry.unit);
  const working = of("working");
  const record = await readBlockRecord(root, block.ref);
  const complete = !working.length && of("awaiting").length > 0;
  // Una suite que falló con el bloque entero espera al debugger antes de otra auditoría (H2, 9.0.0).
  const blocked = complete ? awaitingDiagnosis(record) : null;
  // Una auditoría que paró por la deriva de dependencias espera la instalación: se
  // vuelve a medir, así que instalar basta para auditar de nuevo (H3, 9.0.0).
  const drift = complete && !blocked ? await remainingDrift(root, awaitingInstall(record)) : [];
  const ready = complete ? (blocked ? "debug" : (drift.length ? "install" : "audit")) : null;
  // Un run vivo lo está juzgando (BL2, 1.3.0): se espera su veredicto, no se lanza otro.
  const run = await liveBlockRun(root, block.ref);
  return { schema_version: BLOCK_AUDIT_SCHEMA_VERSION, block: block.ref, title: block.title, units,
    awaiting: of("awaiting"), working, ready, closer,
    ...(complete && record.entries.at(-1)?.blocked_by === "instability" ? { instability: record.entries.at(-1).units
      .filter((entry) => entry.class === "INESTABLE") } : {}),
    ...(run ? { run: { run_id: run.run_id, kind: run.kind, started_at: run.started_at, heartbeat_at: run.heartbeat_at } } : {}),
    ...(blocked ? { suite_failures: blocked.suite.filter((entry) => entry.exit_code !== 0).map(({ id, category, command, exit_code }) => ({ id, category, command, exit_code })) } : {}),
    ...(drift.length ? { dependency_drift: drift } : {}) };
}

/** La deriva que paró la última auditoría, medida de nuevo en cada lockfile que la tenía. */
async function remainingDrift(root, entry) {
  const drift = [];
  for (const directory of new Set((entry?.dependency_drift ?? []).map((value) => value.directory))) drift.push(...await dependencyDrift(root, directory));
  return drift;
}
