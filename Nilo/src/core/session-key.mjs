import { createHash } from "node:crypto";

/** El nombre nunca deriva de un saneamiento que pueda unir dos sesiones distintas. */
export function safeSessionName(sessionId) {
  if (typeof sessionId !== "string" || !sessionId.length) return null;
  return `s-${createHash("sha256").update(sessionId, "utf8").digest("hex")}`;
}

// Sólo para detectar o migrar registros antiguos; nunca identifica una sesión.
export function legacySessionName(sessionId) {
  const safe = String(sessionId ?? "").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 100);
  return safe && !/^\.+$/.test(safe) ? safe : null;
}
