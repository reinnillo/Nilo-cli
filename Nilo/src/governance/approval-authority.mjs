import { verify } from "node:crypto";
import { canonicalJson } from "#core/json";

// Public key and revocation state MUST be supplied by the caller, never
// selected by an untrusted envelope or the writable project configuration.

/**
 * Firma y revocación de un sobre, sin su vigencia. Hasta 7.1.2 verificaba los
 * sobres que firmaba el propietario (grants, excepciones y atestaciones); desde
 * 8.0.0 esas decisiones son del flujo y desde 9.0.0 no hay broker de grants:
 * sólo lo usa la migración que convierte los sobres de 7.x (M1).
 */
export function verifySignedEnvelope(envelope, { publicKey, revokedIds = [] } = {}) {
  if (!publicKey) throw new Error("EXTERNAL-AUTHORITY-REQUIRED");
  const { grant, signature } = envelope ?? {};
  if (!grant || typeof signature !== "string" || !verify(null, Buffer.from(canonicalJson(grant)), publicKey, Buffer.from(signature, "base64"))) throw new Error("GRANT-SIGNATURE-INVALID");
  if (!grant.id || revokedIds.includes(grant.id)) throw new Error("GRANT-REVOKED");
  return grant;
}
