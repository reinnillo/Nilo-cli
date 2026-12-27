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
const CREDENTIAL_NAMES = namesWith(CREDENTIAL_WORDS);
const EXAMPLE_NAMES = /[._-](?:example|sample|template|dist)$/i;

/**
 * ¿Es `path` (con `/`) un fichero de credenciales por su nombre (#93, 21.1.0): un entorno o una clave privada? Es entorno de
 * la máquina, no contenido del proyecto: sin git, una instantánea no lo mide ni lo congela, como git no versiona lo que
 * ignora. Un ejemplo (`.env.example`) sí es contenido: sólo dice qué hay que rellenar (AM2, 1.8.2). Es la única respuesta a
 * esta pregunta; hasta 1.8.1 la excepción de los ejemplos la conocía sólo `nilo inspect`.
 */
export const credentialPath = (path) => path.split("/").some((name) => CREDENTIAL_NAMES.test(name) && !EXAMPLE_NAMES.test(name));

/** ¿Es `path` el ejemplo de un fichero de credenciales? Lo que lleva dentro decide si se guarda (`exampleWithKey`). */
export const credentialExample = (path) => {
  const name = path.split("/").at(-1);
  return CREDENTIAL_NAMES.test(name) && EXAMPLE_NAMES.test(name);
};

/** Lo que un ejemplo pone donde iría el valor: `<tu-clave>`, `${VAR}`, `xxxx`, `your-api-key`, `changeme`, `user:password@`. */
const SAMPLE_VALUE = new RegExp(String.raw`([:=]\s*["']?)(?:<[^>]*>|\$\{[^}]*\}|x{4,}|\*{3,}|your|`
  + String.raw`(?:tu|example|ejemplo|sample|change|cambia|replace|dummy|placeholder)(?:me)?(?=[-_\s@"']|$)|(?:password|passwd|contraseña|secret|token|pass)(?=[\s@"']|$))[^\s@"']*`, "gi");

/**
 * El ejemplo `path` lleva en `text` lo que parece una clave de verdad: qué regla lo dice, o null. Ése no se guarda (AM2, 1.8.2).
 * Se mira línea a línea y sin sus valores de relleno: un ejemplo es una lista de nombres sin valor, y leído de corrido el nombre
 * de la línea siguiente parecería el valor de la anterior.
 */
export function exampleWithKey(path, text) {
  if (!credentialExample(path)) return null;
  for (const line of text.split(/\r?\n/)) {
    const found = sensitiveMaterial(line.replace(SAMPLE_VALUE, "$1"));
    if (found) return found.rule;
  }
  return null;
}

/**
 * Ficheros que no se leen ni se citan por su nombre: entornos y sus ejemplos, claves,
 * credenciales, secretos, cookies y tokens. Es otra pregunta que `credentialPath`, y más
 * amplia: nombra también código (`tokens.ts`, `cookies.js`), que se versiona aunque no se
 * cite. Lo usan el brief del developer, la memoria del proyecto y la vista.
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
