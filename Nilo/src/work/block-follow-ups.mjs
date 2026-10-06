import { readHarnessConfig } from "#install/install";
import { listFindings } from "#governance/findings";
import { readBlockRecord, recordedBlocks } from "#work/block-record";

/**
 * Los seguimientos abiertos de los bloques (H2, 9.0.0). Se abren en el registro
 * del bloque y se cierran de forma derivada, sin que nadie los marque:
 *
 * - el de una categoría que faltaba, cuando el proyecto registra una validación
 *   de esa categoría;
 * - cualquiera, cuando una de sus units tiene un finding `RELATED-FOLLOW-UP` con
 *   su id, hacia la unit que creó el planner.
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
  const open = [];
  for (const ref of refs) {
    for (const followUp of (await readBlockRecord(root, ref)).follow_ups) {
      if (followUp.kind === "missing-validation" && categories.has(followUp.category)) continue;
      let closed = false;
      for (const unit of followUp.units ?? []) if ((await linksOf(unit)).has(followUp.id)) closed = true;
      if (!closed) open.push({ block: ref, ...followUp });
    }
  }
  return open;
}
