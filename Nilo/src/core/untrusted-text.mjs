/**
 * Texto que escribió otro: una señal, un feedback, una petición de otro servicio.
 * Se guarda como dato, nunca como instrucción, y antes se le quitan secretos con
 * formato conocido y caracteres de control. Hasta 10.1.0 vivía dentro de
 * `storage`; las peticiones entre servicios (P1) necesitan la misma frontera.
 */

/** Quita del texto los secretos con formato conocido. */
export function redactUntrustedText(value) {
  return String(value)
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/gi, "[REDACTED_PRIVATE_KEY]")
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+\/-]+=*/gi, "$1[REDACTED]")
    .replace(/\b(api[_-]?key|token|secret|password|passwd|authorization|cookie|set-cookie)\s*["']?\s*[:=]\s*["']?([^\r\n,;]+)/gi, "$1=[REDACTED]")
    .replace(/\b(?:eyJ[A-Za-z0-9_-]+)\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[REDACTED_JWT]")
    // Tokens con formato conocido aunque vayan sueltos, sin "token:" delante: el
    // feedback se publica tal cual en un tracker público.
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|AKIA[0-9A-Z]{16}|xox[abprs]-[A-Za-z0-9-]{10,}|sk-(?:ant-)?[A-Za-z0-9_-]{20,})\b/g, "[REDACTED_TOKEN]")
    .replace(/(https?:\/\/|postgres(?:ql)?:\/\/|mysql:\/\/|mongodb(?:\+srv)?:\/\/)[^\s/@]+:[^\s/@]+@/gi, "$1[REDACTED]@");
}

export const MAX_UNTRUSTED_CHARS = 16 * 1024;

/** El texto redactado, en NFC y sin caracteres de control; vacío o demasiado largo es un error. */
export function normalizeUntrustedText(value, field = "contenido", { max = MAX_UNTRUSTED_CHARS } = {}) {
  const text = redactUntrustedText(value).normalize("NFC").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
  if (!text.trim()) throw new Error(`${field} vacío`);
  if (text.length > max) throw new Error(`${field} excede ${max} caracteres`);
  return text;
}
