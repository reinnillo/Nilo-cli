import { sha256 } from "#core/json";
import { UNIT_SCHEMA_VERSION } from "#work/unit-fields";

/**
 * Migración a 10.0.0 (G1): una unit pasa al schema vigente (`UNIT_SCHEMA_VERSION`), viva o
 * archivada. 10.1.0 (E1) sube a 1.5.0 sin campos nuevos que rellenar: el mismo paso lleva
 * una unit de 1.4.0 a la vigente.
 *
 * Hasta 10.0.0 cada comando que cambiaba una unit dejaba su propia constancia:
 * `work:amend` en `contract_amendments` y `work:risk` en `risk_corrections`.
 * `work:update` las sustituye por una sola, `changes[]`, y quien la lee (`next`
 * para saber si el contrato ya cambió para un run, `work:show`) no mira las
 * viejas. Cada entrada vieja pasa a `changes[]` con la forma de `work:update`
 * y, en `migrated_from`, su registro tal cual: no se pierde nada de lo que
 * decía. `created_by` es null: la unit no guardaba quién la creó.
 *
 * Una archivada también se convierte. Su contenido no cambia, pero el lector
 * sólo admite el vigente, y dejarla en su versión obligaría a leer dos formas.
 *
 * Es pura e idempotente: una unit en el schema vigente sale tal cual.
 */

/** Una enmienda de `work:amend`: `changed` nombraba secciones del code_unit; `fields` son campos de la unit. */
function fromAmendment(entry) {
  const fields = [...new Set((entry.changed ?? []).map((name) => String(name).split(".")[0]))].sort();
  return { fields, previous: entry.previous, from_sha256: entry.from_sha256, to_sha256: entry.to_sha256, reason: entry.reason,
    agent_id: entry.amended_by, delegation_id: entry.delegation_id ?? null, changed_at: entry.amended_at,
    status_when_changed: entry.status_when_amended, run: entry.run ?? null, migrated_from: { record: "contract_amendments", entry } };
}

/** Una corrección de `work:risk`, con los hashes que `work:update` calcula para el mismo cambio. */
function fromRiskCorrection(entry) {
  const previous = { risk: entry.from };
  return { fields: ["risk"], previous, from_sha256: sha256(previous), to_sha256: sha256({ risk: entry.to }), reason: entry.reason,
    agent_id: entry.corrected_by, delegation_id: null, changed_at: entry.corrected_at, status_when_changed: entry.status_when_corrected,
    run: null, migrated_from: { record: "risk_corrections", entry } };
}

const chronological = (left, right) => String(left.changed_at ?? "").localeCompare(String(right.changed_at ?? ""));

export function convertUnitTo10(item) {
  if (item.schema_version === UNIT_SCHEMA_VERSION) return item;
  const { contract_amendments: amendments = [], risk_corrections: corrections = [], ...rest } = item;
  const changes = [...(item.changes ?? []), ...amendments.map(fromAmendment), ...corrections.map(fromRiskCorrection)].sort(chronological);
  return { ...rest, schema_version: UNIT_SCHEMA_VERSION, relations: item.relations ?? [], depends_on: item.depends_on ?? [],
    security: item.security ?? null, created_by: item.created_by ?? null, changes };
}
