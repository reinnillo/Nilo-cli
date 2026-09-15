import { verify } from "node:crypto";
import { canonicalJson } from "./json.mjs";

// Public key and revocation state MUST be supplied by the host/broker, never
// selected by an untrusted grant or the writable project configuration.
export function verifyAuthorityGrant(envelope, { publicKey, revokedIds = [], now = Date.now() } = {}) {
  if (!publicKey) throw new Error("EXTERNAL-AUTHORITY-REQUIRED");
  const { grant, signature } = envelope ?? {};
  if (!grant || typeof signature !== "string" || !verify(null, Buffer.from(canonicalJson(grant)), publicKey, Buffer.from(signature, "base64"))) throw new Error("GRANT-SIGNATURE-INVALID");
  if (!grant.id || revokedIds.includes(grant.id)) throw new Error("GRANT-REVOKED");
  if (!Number.isFinite(Date.parse(grant.expires_at)) || Date.parse(grant.expires_at) <= now || !Number.isFinite(Date.parse(grant.not_before)) || Date.parse(grant.not_before) > now) throw new Error("GRANT-EXPIRED-OR-NOT-YET-VALID");
  return grant;
}
