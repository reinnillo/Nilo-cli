import { randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths } from "#core/paths";
import { verifyOwnerSignature } from "#governance/approval-authority";
import { ownerAuthority, signOwnerGrant, ttyPassphrase } from "#governance/owner-signature";
import { loadOwnerProfile } from "#governance/owner-profile";
import { unitDirectory } from "#work/unit-ref";

/**
 * Atestación de evidencia perdida (#66): el registro firmado con el que el
 * propietario declara que el contenido que fijó un finding ya no existe.
 *
 * Lo fijado antes de 5.20.1 no tiene copia, y si su ruta se reescribió nada
 * puede volver a verificarlo: el finding bloqueaba su unit para siempre. La
 * atestación no lo verifica ni pone otro contenido en su lugar. Deja dicho quién
 * decidió seguir sin él, cuándo y por qué, ligado a esas refs exactas del
 * finding. Es un registro, no un permiso: no vence, se revoca con `owner:revoke`.
 * Qué refs de un finding se perdieron lo decide `findings.mjs`; este módulo sólo
 * firma, guarda y lee el registro.
 */

export const EVIDENCE_ATTESTATION_ISSUER = "nilo-owner-evidence-attestation";

function attestationsDirectory(root, id) {
  return join(unitDirectory(harnessPaths(root).findings, id), "attestations");
}

const refKey = (ref) => `${ref.path}\u0000${ref.sha256}`;

/** Firma y guarda la atestación. La passphrase se pide por terminal tras decir qué se firma. */
export async function signEvidenceAttestation({ root, id, finding, lost, reason, askPassphrase = ttyPassphrase }) {
  const profile = await loadOwnerProfile(root);
  const attestation = {
    id: randomUUID(), issuer: EVIDENCE_ATTESTATION_ISSUER, authentication: "passphrase", signed_by: profile.effective.id ?? null,
    work_item_id: id, finding_id: finding.body.finding_id, finding_body_sha256: finding.body_sha256, lost, reason,
    not_before: new Date().toISOString(),
  };
  const listed = lost.map((entry) => `${entry.field} ${entry.path} (${entry.sha256.slice(0, 12)})`).join(", ");
  const summary = `Atestar que se perdió la evidencia fijada de ${attestation.finding_id} en ${id}: ${listed}. `
    + "Su contenido original no se podrá verificar; el finding seguirá valiendo sin él.";
  const envelope = await signOwnerGrant({ project: root, grant: attestation, askPassphrase: (prompt) => askPassphrase(`${summary}\n${prompt}`) });
  verifyOwnerSignature(envelope, await ownerAuthority(root));
  const path = join(attestationsDirectory(root, id), `${attestation.finding_id}.${attestation.id}.json`);
  await writeJsonAtomic(path, envelope);
  return { attestation, path: relative(root, path).replaceAll("\\", "/") };
}

/**
 * Las atestaciones que valen para este finding: firmadas con la clave del perfil
 * de usuario, no revocadas, del mismo finding y del mismo cuerpo. `attested`
 * responde por una ref fijada; las que no valen se devuelven con su motivo, para
 * no callar por qué una firma no se aplicó.
 */
export async function evidenceAttestations(root, id, finding) {
  const attested = new Map();
  const rejected = [];
  const directory = attestationsDirectory(root, id);
  const findingId = finding.body?.finding_id;
  if (!(await exists(directory))) return { attested: () => null, rejected };
  const names = (await readdir(directory)).filter((name) => name.startsWith(`${findingId}.`) && name.endsWith(".json")).sort();
  if (!names.length) return { attested: () => null, rejected };
  const authority = await ownerAuthority(root);
  for (const name of names) {
    const envelope = await readJson(join(directory, name)).catch(() => null);
    const grant = envelope?.grant;
    let reason = null;
    try { verifyOwnerSignature(envelope, authority ?? {}); } catch (error) { reason = error.message; }
    if (!reason && (grant.issuer !== EVIDENCE_ATTESTATION_ISSUER || grant.work_item_id !== id || grant.finding_id !== findingId)) {
      reason = "ATTESTATION-FINDING-MISMATCH";
    }
    if (!reason && grant.finding_body_sha256 !== finding.body_sha256) reason = "ATTESTATION-BODY-MISMATCH";
    if (reason) { rejected.push({ attestation_id: grant?.id ?? name, reason }); continue; }
    for (const entry of grant.lost ?? []) {
      if (!attested.has(refKey(entry))) attested.set(refKey(entry), { id: grant.id, signed_by: grant.signed_by, signed_at: grant.not_before, reason: grant.reason });
    }
  }
  return { attested: (ref) => attested.get(refKey(ref)) ?? null, rejected };
}
