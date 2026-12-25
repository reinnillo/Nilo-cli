import { readHarnessConfig } from "#install/install";
import { listFindings } from "#governance/findings";
import { unreviewedFailures } from "#execution/failed-candidates";
import { awaitingDiagnosis, readBlockRecord, recordedBlocks } from "#work/block-record";

/**
 * Los seguimientos abiertos de los bloques (H2, 9.0.0). Se abren en el registro
 * del bloque y se cierran de forma derivada, sin que nadie los marque:
 *
 * - el de una categoría que faltaba, cuando el proyecto registra una validación
 *   de esa categoría;
 * - cualquiera, cuando una de sus units tiene un finding `RELATED-FOLLOW-UP` con
 *   su id, hacia la unit que creó el planner;
 * - el de fallos que se repiten (RF2, 1.6.1), cuando todos los que nombra están
 *   revisados (convertidos en una comprobación o descartados con su motivo) o ya
 *   no se guardan.
 *
 * Cada seguimiento guarda sus units: el bloque puede haber salido del árbol al
 * cerrarse, y sus findings siguen en su sitio.
 */
export async function openBlockFollowUps(root) {
  const refs = await recordedBlocks(root);
  if (!refs.length) return [];
  const categories = new Set(((await readHarnessConfig(root))?.quality?.validations ?? []).map((entry) => entry.category));
  const linked = new Map();
  const linksOf = async (unit) => {
    if (!linked.has(unit)) {
      linked.set(unit, new Set((await listFindings(root, unit))
        .filter(({ finding }) => finding?.body?.classification === "RELATED-FOLLOW-UP").map(({ finding }) => finding.body.finding_id)));
    }
    return linked.get(unit);
  };
  let unreviewed;
  const open = [];
  for (const ref of refs) {
    for (const followUp of (await readBlockRecord(root, ref)).follow_ups) {
      if (followUp.kind === "missing-validation" && categories.has(followUp.category)) continue;
      if (followUp.kind === "repeated-failures") {
        unreviewed ??= new Set((await unreviewedFailures(root)).map((entry) => entry.failure));
        if (!followUp.failures.some((failure) => unreviewed.has(failure))) continue;
      }
      let closed = false;
      for (const unit of followUp.units ?? []) if ((await linksOf(unit)).has(followUp.id)) closed = true;
      if (!closed) open.push({ block: ref, ...followUp });
    }
  }
  return open;
}

/** El final de la salida de una validación que falló: lo que se compara a ojo. */
function outputTail(entry) {
  return (entry?.stderr || entry?.stdout || "").trim().split("\n").slice(-6).join("\n").slice(-800);
}

/** Las validaciones que fallaron en la última auditoría BLOCKED del registro, con su salida. */
function blockedFailures(record) {
  const audit = awaitingDiagnosis(record) ?? [...record.entries].reverse().find((entry) => entry.kind === "audit" && entry.verdict === "BLOCKED");
  return (audit?.suite ?? []).filter((entry) => entry.exit_code !== 0).map((entry) => ({ id: entry.id, command: entry.command, output: outputTail(entry) }));
}

/**
 * Lo que un bloque BLOCKED por la suite puede citar (S2, 20.1.0). Un diagnóstico
 * `preexisting` es un hecho del proyecto —la suite falla sin el bloque—, y su
 * seguimiento abierto es su registro: vale para cualquier bloque mientras siga
 * abierto. Se puede citar el bloque cuyos seguimientos `preexisting-failure`
 * abiertos cubren cada validación que falló en `ref`. Cada candidato trae la
 * causa que dio su debugger y su salida, junto a la de `ref`: quien cita compara
 * las dos y decide si es la misma falla. Hasta 20.0.0 el diagnóstico vivía en el
 * registro de un bloque y el siguiente con la misma falla pedía otro debugger.
 */
export async function preexistingCitations(root, ref) {
  const failures = blockedFailures(await readBlockRecord(root, ref));
  if (!failures.length) return { failures, candidates: [] };
  const byBlock = new Map();
  for (const followUp of await openBlockFollowUps(root)) {
    if (followUp.kind !== "preexisting-failure" || followUp.block === ref) continue;
    byBlock.set(followUp.block, [...(byBlock.get(followUp.block) ?? []), followUp]);
  }
  const candidates = [];
  for (const [block, followUps] of byBlock) {
    const covered = new Set(followUps.map((entry) => entry.validation));
    if (!failures.every((failure) => covered.has(failure.id))) continue;
    const record = await readBlockRecord(root, block);
    const diagnosis = [...record.entries].reverse().find((entry) => entry.kind === "diagnosis" && entry.culprit === "preexisting");
    const cited = new Set(failures.map((failure) => failure.id));
    candidates.push({ block, follow_ups: followUps.filter((entry) => cited.has(entry.validation)).map((entry) => entry.id),
      diagnosis: diagnosis?.diagnosis ?? null, failures: blockedFailures(record).filter((failure) => cited.has(failure.id)) });
  }
  return { failures, candidates: candidates.sort((left, right) => left.block.localeCompare(right.block)) };
}
