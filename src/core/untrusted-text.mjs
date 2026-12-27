/**
 * Texto que escribió otro: un feedback, la salida de una herramienta. Se guarda
 * como dato, nunca como instrucción, y antes se le quitan secretos con formato
 * conocido y caracteres de control.
 */

import { t } from "#core/texts";

/** Los tokens de acceso que se reconocen sueltos, por su forma: lo que se redacta es también lo que se rechaza guardar (ME1, 1.8.2). */
const ACCESS_TOKEN = String.raw`\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|AKIA[0-9A-Z]{16}|xox[abprs]-[A-Za-z0-9-]{10,}|sk-(?:ant-)?[A-Za-z0-9_-]{20,})\b`;
const ACCESS_TOKENS = new RegExp(ACCESS_TOKEN, "g");

/** Quita del texto los secretos con formato conocido. */
export function redactUntrustedText(value) {
  return String(value)
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/gi, "[REDACTED_PRIVATE_KEY]")
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+\/-]+=*/gi, "$1[REDACTED]")
    .replace(/\b(api[_-]?key|token|secret|password|passwd|authorization|cookie|set-cookie)\s*["']?\s*[:=]\s*["']?([^\r\n,;]+)/gi, "$1=[REDACTED]")
    .replace(/\b(?:eyJ[A-Za-z0-9_-]+)\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[REDACTED_JWT]")
    // Tokens con formato conocido aunque vayan sueltos, sin "token:" delante: el
    // feedback se publica tal cual en un tracker público.
    .replace(ACCESS_TOKENS, "[REDACTED_TOKEN]")
    // El de un bot de chat va en la dirección a la que se llama: un error de red lo enseñaría.
    .replace(/(?<!\d)\d{6,12}:[A-Za-z0-9_-]{30,}/g, "[REDACTED_TOKEN]")
    .replace(/(https?:\/\/|postgres(?:ql)?:\/\/|mysql:\/\/|mongodb(?:\+srv)?:\/\/)[^\s/@]+:[^\s/@]+@/gi, "$1[REDACTED]@");
}

export const MAX_UNTRUSTED_CHARS = 16 * 1024;

/** El texto redactado, en NFC y sin caracteres de control; vacío o demasiado largo es un error. */
export function normalizeUntrustedText(value, field = t("contenido"), { max = MAX_UNTRUSTED_CHARS } = {}) {
  const text = redactUntrustedText(value).normalize("NFC").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
  if (!text.trim()) throw new Error(t`${field} vacío`);
  if (text.length > max) throw new Error(t`${field} excede ${max} caracteres`);
  return text;
}

const CREDENTIAL_WORDS = String.raw`\.env|id_rsa|id_ed25519|private[_-]?key`;
const namesWith = (words) => new RegExp(String.raw`(^|[._-])(${words})([._-]|$)`, "i");

/**
 * Ficheros de credenciales (#93, 21.1.0): entornos y claves privadas. Son
 * entorno de la máquina, no contenido del proyecto: sin git, una instantánea no
 * los mide ni los congela, como git no versiona lo que ignora. Es el núcleo de
 * `SENSITIVE_NAMES`; el resto de ese patrón nombra también código (`tokens.ts`,
 * `cookies.js`), que se versiona aunque no se cite.
 */
export const CREDENTIAL_NAMES = namesWith(CREDENTIAL_WORDS);

/**
 * Ficheros que no se leen ni se citan por su nombre: entornos, claves, credenciales,
 * secretos, cookies y tokens. Vivía en el catálogo de knowledge hasta 13.0.0; lo usan
 * el brief del developer y la memoria del proyecto.
 */
export const SENSITIVE_NAMES = namesWith(`${CREDENTIAL_WORDS}|credentials?|secrets?|cookies?|tokens?`);

const SENSITIVE_RULES = [
  ["private-key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/i],
  ["assignment", /\b(password|passwd|token|secret|api[_-]?key|private[_-]?key)\s*[:=]\s*["']?[^\s"']{8,}/i],
  ["connection-string", /\b(?:postgres(?:ql)?|mysql|mongodb):\/\/[^\s/:]+:[^\s@]+@/i],
  ["aws-key", /\bAKIA[0-9A-Z]{16}\b/],
  ["access-token", new RegExp(ACCESS_TOKEN)],
];

/** Sólo regla y ubicación: nunca se devuelve la coincidencia ni parte del secreto. */
export function sensitiveMaterial(text, path = "$") {
  const match = SENSITIVE_RULES.find(([, pattern]) => pattern.test(text));
  return match ? { rule: match[0], path } : null;
}

/** ¿El texto lleva un secreto con formato conocido? Se descarta entero, no se redacta. */
export function containsSensitiveMaterial(text) {
  return sensitiveMaterial(text) !== null;
}
