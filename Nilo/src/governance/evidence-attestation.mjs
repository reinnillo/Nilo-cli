import { randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { readJson, sha256, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths } from "#core/paths";
import { unitDirectory } from "#work/unit-ref";

/**
 * Atestación de evidencia perdida (#66): el registro con el que se declara que
 * el contenido que fijó un finding ya no existe.
 *
 * Lo fijado antes de 5.20.1 no tiene copia, y si su ruta se reescribió nada
 * puede volver a verificarlo: el finding bloqueaba su unit para siempre. La
 * atestación no lo verifica ni pone otro contenido en su lugar. Deja dicho quién
 * decidió seguir sin él, cuándo y por qué, ligado a esas refs exactas del
 * finding. Hasta 7.1.2 la firmaba el propietario con su passphrase; desde 8.0.0
 * (S2) la registra el auditor independiente de la unit, con su motivo, y el
 * registro conserva su hash. Qué refs de un finding se perdieron lo decide
 * `findings.mjs`; este módulo sólo guarda y lee el registro.
 */

export const EVIDENCE_ATTESTATION_ISSUER = "nilo-auditor-evidence-attestation";
/** La atestación firmada por el propietario en 7.x: `upgrade` la convierte (M1). */
export const LEGACY_ATTESTATION_ISSUER = "nilo-owner-evidence-attestation";

function attestationsDirectory(root, id) {
  return join(unitDirectory(harnessPaths(root).findings, id), "attestations");
}

const refKey = (ref) => `${ref.path}\u0000${ref.sha256}`;

/** Guarda la atestación del auditor independiente. */
export async function recordEvidenceAttestation({ root, id, finding, lost, reason, agentId }) {
  const attestation = {
    id: randomUUID(), issuer: EVIDENCE_ATTESTATION_ISSUER, decided_by: { role: "auditor", agent_id: agentId },
    work_item_id: id, finding_id: finding.body.finding_id, finding_body_sha256: finding.body_sha256, lost, reason,
    not_before: new Date().toISOString(),
  };
  const path = join(attestationsDirectory(root, id), `${attestation.finding_id}.${attestation.id}.json`);
  await writeJsonAtomic(path, { attestation, attestation_sha256: sha256(attestation) });
  return { attestation, path: relative(root, path).replaceAll("\\", "/") };
}

/**
 * Las atestaciones que valen para este finding: íntegras, del mismo finding y
 * del mismo cuerpo. `attested` responde por una ref fijada; las que no valen se
 * devuelven con su motivo, para no callar por qué una atestación no se aplicó.
 */
export async function evidenceAttestations(root, id, finding) {
  const attested = new Map();
  const rejected = [];
  const directory = attestationsDirectory(root, id);
  const findingId = finding.body?.finding_id;
  if (!(await exists(directory))) return { attested: () => null, rejected };
  const names = (await readdir(directory)).filter((name) => name.startsWith(`${findingId}.`) && name.endsWith(".json")).sort();
  if (!names.length) return { attested: () => null, rejected };
  for (const name of names) {
    const record = await readJson(join(directory, name)).catch(() => null);
    if (record?.grant?.issuer === LEGACY_ATTESTATION_ISSUER) {
      rejected.push({ attestation_id: record.grant.id ?? name, reason: "ATTESTATION-LEGACY-SIGNED: firmada en 7.x; nilo upgrade --apply la convierte" });
      continue;
    }
    const attestation = record?.attestation;
    let reason = null;
    if (!attestation || record.attestation_sha256 !== sha256(attestation)) reason = "ATTESTATION-INTEGRITY";
    else if (attestation.issuer !== EVIDENCE_ATTESTATION_ISSUER || attestation.work_item_id !== id || attestation.finding_id !== findingId) {
      reason = "ATTESTATION-FINDING-MISMATCH";
    } else if (attestation.finding_body_sha256 !== finding.body_sha256) reason = "ATTESTATION-BODY-MISMATCH";
    if (reason) { rejected.push({ attestation_id: attestation?.id ?? name, reason }); continue; }
    for (const entry of attestation.lost ?? []) {
      if (!attested.has(refKey(entry))) {
        attested.set(refKey(entry), { id: attestation.id, decided_by: attestation.decided_by, at: attestation.not_before, reason: attestation.reason });
      }
    }
  }
  return { attested: (ref) => attested.get(refKey(ref)) ?? null, rejected };
}
