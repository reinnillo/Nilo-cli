import { p, t } from "#core/texts";
import { getWorkItem } from "#work/work-items";
import { awaitingDiagnosis, awaitingInstall, awaitingSave, commitsApart, readBlockRecord } from "#work/block-record";
import { dependencyDrift } from "#execution/dependency-drift";
import { unstableAudit } from "#execution/code-run-status";
import { parseBlockRef, readBlock } from "#work/blocks";
import { dependencyRefs } from "#work/dependency-refs";
import { changedInterfaces, interfacesOfUnit } from "#work/interface-state";
import { liveBlockRuns } from "#work/block-runs";
import { codeRunDeliveries, readUnitCodeRun } from "#work/candidate";
import { stillUnsaved } from "#work/unowned-changes";
import { unsavedNotice } from "#execution/unsaved-files";
import { candidateWritePaths, reservationOverlaps, unitReservation } from "#work/reservations";
import { auditedByAgent } from "#work/unit-states";

/**
 * El estado de un bloque frente a su auditoría, sin la auditoría.
 *
 * Lo leen quien admite un claim del bloque (`claims`), quien lo delega
 * (`agents`), `next` y la propia auditoría (`block-audit`). La auditoría
 * orquesta claims, runs y commits, así que si este estado viviera en ella,
 * `claims` dependería de quien depende de `claims`: un ciclo de importación
 * (9.0.0, H2).
 */

export const BLOCK_AUDIT_SCHEMA_VERSION = "3.0.0";

/** Un bloque cuya suite falló espera al debugger: ni se audita ni lo toma un auditor hasta el diagnóstico. */
export function blockAwaitsDiagnosis(ref) {
  return new Error(t(p`BLOCK-AWAITS-DIAGNOSIS: la suite del proyecto falló con el bloque ${ref} entero; antes de otra auditoría `,
    p`el debugger nombra al culpable con nilo code:block:diagnose --block ${ref}`));
}

/**
 * Dónde está cada unit de código sin cerrar del bloque frente a su juicio:
 *
 *   - `awaiting`: su run espera el juicio (una entrega sin juzgar o un PASS
 *     retenido por lo que le falta).
 *   - `working`: sin run, o con su run en otro estado (desarrollo, escalado,
 *     depuración o terminado sin PASS).
 *
 * Lo que ya se juzgó (`judged`: DONE, o una L5 que sólo espera el retest del
 * hack) deja de contarse. Una unit general no entrega un candidato que juzgar:
 * sigue su vía y no retiene a sus hermanas de código.
 */
function phaseOf(run) {
  return run?.state === "AUDITING" ? "awaiting" : "working";
}

const alreadyJudged = (item, run) => item.status === "DONE" || (item.status === "AWAITING_SECURITY_RETEST" && run?.state === "COMPLETED");

/** ¿Tiene la unit algo suyo en el árbol de trabajo? Una entrega, o quien la está escribiendo. */
const started = ({ item, run }) => item.status !== "READY" || codeRunDeliveries(run).length > 0;

/**
 * Las units abiertas cuyo trabajo está en los mismos ficheros, cada una con las
 * que comparte. Lo de una no se puede montar ni commitear sin lo de la otra. Una
 * unit nueva no llega aquí (`retainingReservation` la hace esperar); sí un
 * almacén anterior a 1.7.0 o una reserva que se amplió.
 */
async function sharedWrites(root, members) {
  const shared = new Map(members.map(({ item }) => [item.id, new Set()]));
  const written = members.filter(started);
  if (written.length < 2) return shared;
  const patterns = new Map();
  for (const { item, run } of written) {
    patterns.set(item.id, (await unitReservation(root, item.id, run ? candidateWritePaths(run) : item.write_set ?? [])).patterns);
  }
  for (const [index, { item: left }] of written.entries()) {
    for (const { item: right } of written.slice(index + 1)) {
      if (!reservationOverlaps({ patterns: patterns.get(left.id) }, patterns.get(right.id))) continue;
      shared.get(left.id).add(right.id);
      shared.get(right.id).add(left.id);
    }
  }
  return shared;
}

/** Todo lo que arrastra `id` por compartir ficheros, con ella. */
function sharedGroup(shared, id) {
  const group = new Set([id]);
  for (const member of group) for (const other of shared.get(member) ?? []) group.add(other);
  return group;
}

/**
 * Qué entregas se pueden juzgar ya y quién las juzga (VF2, 1.7.0). La unidad de
 * juicio es la entrega: basta con que esté lo que ella usa, no el bloque entero.
 * Una entrega espera (`waits_for`) mientras:
 *
 *   - depende de una hermana del bloque que no se cerró ni se juzga con ella;
 *   - comparte ficheros con una hermana que aún los está escribiendo.
 *
 * La juzga un auditor sólo si es de riesgo alto (`auditedByAgent`) o si no se
 * puede separar de una que lo es; las demás, su aceptación. Una hecha contra una
 * interfaz que cambió después (CT1, 1.8.0) no tiene nada que juzgar: vuelve a
 * desarrollo por la aceptación, sin gastar un auditor.
 */
async function judgements(root, members, refs) {
  const shared = await sharedWrites(root, members);
  const byId = new Map(members.map((member) => [member.item.id, member]));
  const closer = new Map(members.map(({ item, outdated }) => [item.id,
    !outdated?.length && [...sharedGroup(shared, item.id)].some((id) => auditedByAgent(byId.get(id).item)) ? "auditor" : "acceptance"]));
  // Las hermanas abiertas sin las que no se juzga: de las que depende y con las que comparte ficheros.
  const needs = new Map(members.map(({ item }) => [item.id,
    [...new Set([...refs(item).filter((ref) => byId.has(ref)), ...shared.get(item.id)])]]));
  const ready = new Set(members.filter((member) => member.phase === "awaiting").map(({ item }) => item.id));
  const waits = settle(ready, (id) => needs.get(id).filter((ref) => !ready.has(ref) || closer.get(ref) !== closer.get(id)));
  return { closer, needs, ready, waits };
}

/** Quita de `units` cada una a la que le falta algo (`missingOf`), hasta que no falte nada. Devuelve qué le faltó a cada una. */
function settle(units, missingOf) {
  const waits = new Map();
  for (let changed = true; changed;) {
    changed = false;
    for (const id of units) {
      const missing = missingOf(id);
      if (!missing.length) continue;
      waits.set(id, missing);
      units.delete(id);
      changed = true;
    }
  }
  return waits;
}

/** Las de `units` que se pueden juzgar sin ninguna otra hermana abierta: las que necesitan a una que no está se quedan fuera. */
export function separableUnits(state, units) {
  const chosen = new Set(units);
  const needs = new Map(state.units.map((entry) => [entry.unit, entry.needs ?? []]));
  settle(chosen, (id) => (needs.get(id) ?? []).filter((ref) => !chosen.has(ref)));
  return units.filter((unit) => chosen.has(unit));
}

/** De las que se pueden juzgar, las que su última auditoría dejó sin atribuir porque el mismo candidato dio resultados distintos. */
const unstableUnits = (members, units) => members.filter((member) => units.includes(member.item.id))
  .map(({ item, run }) => ({ unit: item.id, unstable: unstableAudit(run) })).filter((entry) => entry.unstable)
  .map(({ unit, unstable }) => ({ unit, class: "INESTABLE", stabilizations_left: unstable.left,
    results: unstable.audit.commands.filter((command) => command.against !== "base").map((command) => command.exit_code) }));

/**
 * Las units que toma quien juzga con `role`: la sesión, las que cierra su
 * aceptación; el auditor, las que lo exigen y, si no hay ninguna, las que
 * esperan (la sesión puede pedir un auditor donde no hace falta); el debugger,
 * todas las entregadas del bloque cuya suite falló.
 */
export function unitsJudgedBy(state, role) {
  if (role === "debugger") return state.ready === "debug" ? state.awaiting : [];
  if (role === "orchestrator") return state.judgeable.acceptance;
  return state.judgeable.auditor.length ? state.judgeable.auditor : state.judgeable.acceptance;
}

export async function blockAuditState(root, ref) {
  const block = await readBlock(root, ref);
  const members = [];
  const judged = [];
  for (const id of block.units) {
    const { item } = await getWorkItem(root, id);
    if (item.kind !== "code" || item.status === "REMOVED") continue;
    const run = item.status === "DONE" ? null : await readUnitCodeRun(root, id);
    if (alreadyJudged(item, run)) judged.push(id);
    else members.push({ item, run, phase: phaseOf(run) });
  }
  for (const member of members.filter((entry) => entry.phase === "awaiting")) {
    const interfaces = await interfacesOfUnit(root, parseBlockRef(block.ref).initiative_id, member.item.id);
    member.outdated = changedInterfaces(interfaces, codeRunDeliveries(member.run).at(-1)?.interfaces).map((entry) => entry.id);
  }
  const of = (phase) => members.filter((entry) => entry.phase === phase).map((entry) => entry.item.id);
  const awaiting = of("awaiting");
  const { closer, needs, ready: free, waits } = await judgements(root, members, await dependencyRefs(root, { initiatives: [parseBlockRef(ref).initiative_id] }));
  const record = await readBlockRecord(root, block.ref);
  // Una suite que falló con el bloque junto espera al debugger antes de otro juicio en ese bloque (H2, 9.0.0).
  const blocked = awaiting.length ? awaitingDiagnosis(record) : null;
  const judgeable = (by) => (blocked ? [] : awaiting.filter((id) => free.has(id) && closer.get(id) === by));
  const pending = { acceptance: judgeable("acceptance"), auditor: judgeable("auditor") };
  const any = pending.acceptance.length + pending.auditor.length > 0;
  // Una auditoría que paró por la deriva de dependencias espera la instalación: se
  // vuelve a medir, así que instalar basta para juzgar de nuevo (H3, 9.0.0).
  const drift = any ? await remainingDrift(root, awaitingInstall(record)) : [];
  // Todo se juzgó por separado y nadie lo comprobó junto: la última que faltaba se retiró (`work:remove`).
  const apart = !members.length && judged.length > 0 && commitsApart(record).length > 0;
  // Y la que paró por ficheros sin guardar, a que cambie alguno: cuáles hacían falta sólo lo dice volver a probar (JU1, 1.8.4).
  const missing = any || apart ? awaitingSave(record)?.unsaved ?? [] : [];
  const unsaved = missing.length && (await stillUnsaved(root, missing)).length === missing.length ? missing : [];
  const ready = blocked ? "debug" : drift.length ? "install" : unsaved.length ? "save" : any ? "audit" : apart ? "joint" : null;
  const instability = unstableUnits(members, [...pending.acceptance, ...pending.auditor]);
  // Lo que juzgan los runs vivos (BL2, 1.3.0): se espera su veredicto, no se lanza otro.
  const runs = (await liveBlockRuns(root)).filter((run) => run.block === block.ref);
  return { schema_version: BLOCK_AUDIT_SCHEMA_VERSION, block: block.ref, title: block.title,
    units: members.map(({ item, run, phase, outdated }) => ({ unit: item.id, status: item.status, risk: item.risk, run_state: run?.state ?? null, phase,
      closer: closer.get(item.id), ...(outdated?.length ? { interfaces_changed: outdated } : {}), ...(needs.get(item.id).length ? { needs: needs.get(item.id) } : {}), ...(waits.has(item.id) ? { waits_for: waits.get(item.id) } : {}) })),
    awaiting, working: of("working"), judged, judgeable: pending, ready,
    ...(instability.length ? { instability } : {}),
    ...(runs.length ? { runs: runs.map((run) => ({ run_id: run.run_id, kind: run.kind, units: run.units ?? [], started_at: run.started_at, heartbeat_at: run.heartbeat_at })) } : {}),
    ...(blocked ? { suite_failures: blocked.suite.filter((entry) => entry.exit_code !== 0).map(({ id, category, command, exit_code, output_file: file }) => ({ id, category, command, exit_code, ...(file ? { output_file: file } : {}) })) } : {}),
    ...(drift.length ? { dependency_drift: drift } : {}), ...(unsaved.length ? { unsaved: { paths: unsaved, ...unsavedNotice(root, unsaved) } } : {}) };
}

/** La deriva que paró la última auditoría, medida de nuevo en cada lockfile que la tenía. */
async function remainingDrift(root, entry) {
  const drift = [];
  for (const directory of new Set((entry?.dependency_drift ?? []).map((value) => value.directory))) drift.push(...await dependencyDrift(root, directory));
  return drift;
}
