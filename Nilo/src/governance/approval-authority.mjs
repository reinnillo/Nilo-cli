import { verify } from "node:crypto";
import { canonicalJson } from "#core/json";

// Public key and revocation state MUST be supplied by the host/broker, never
// selected by an untrusted grant or the writable project configuration.

/**
 * Firma y revocación de un sobre, sin su vigencia. Hasta 7.1.2 verificaba los
 * sobres que firmaba el propietario (grants, excepciones y atestaciones); desde
 * 8.0.0 esas decisiones son del flujo (S1, S2) y lo usan el broker externo y la
 * migración que convierte los sobres de 7.x (M1). Una atestación no vence: por
 * eso la vigencia es aparte.
 */
export function verifySignedEnvelope(envelope, { publicKey, revokedIds = [] } = {}) {
  if (!publicKey) throw new Error("EXTERNAL-AUTHORITY-REQUIRED");
  const { grant, signature } = envelope ?? {};
  if (!grant || typeof signature !== "string" || !verify(null, Buffer.from(canonicalJson(grant)), publicKey, Buffer.from(signature, "base64"))) throw new Error("GRANT-SIGNATURE-INVALID");
  if (!grant.id || revokedIds.includes(grant.id)) throw new Error("GRANT-REVOKED");
  return grant;
}

/** El grant de un broker externo, la autoridad de las clases con conector: firma, revocación y vigencia. */
export function verifyAuthorityGrant(envelope, { publicKey, revokedIds = [], now = Date.now() } = {}) {
  const grant = verifySignedEnvelope(envelope, { publicKey, revokedIds });
  if (!Number.isFinite(Date.parse(grant.expires_at)) || Date.parse(grant.expires_at) <= now || !Number.isFinite(Date.parse(grant.not_before)) || Date.parse(grant.not_before) > now) throw new Error("GRANT-EXPIRED-OR-NOT-YET-VALID");
  return grant;
}
