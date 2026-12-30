/**
 * Texto que escribió otro: un feedback, la salida de una herramienta. Se guarda
 * como dato, nunca como instrucción, y antes se le quitan secretos con formato
 * conocido y caracteres de control.
 */

import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { t } from "#core/texts";

/** Donde empieza una palabra, también tras un salto escrito como `\n`: en una línea de JSON la `n` no es parte de ella (SE2, 1.8.5). */
const WORD_START = String.raw`(?:(?<=\\[nrt])|(?<![A-Za-z0-9_]))`;

/** Los tokens de acceso que se reconocen sueltos, por su forma: lo que se redacta es también lo que se rechaza guardar (ME1, 1.8.2). */
const ACCESS_TOKEN = String.raw`${WORD_START}(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|AKIA[0-9A-Z]{16}|xox[abprs]-[A-Za-z0-9-]{10,}|sk-(?:ant-)?[A-Za-z0-9_-]{20,})\b`;
const ACCESS_TOKENS = new RegExp(ACCESS_TOKEN, "g");
/** «Bearer» y su credencial. En minúsculas y seguido de una palabra corriente («bearer of the news») es prosa: sólo lo tapa `redactUntrustedText`. */
const BEARER = new RegExp(String.raw`${WORD_START}((?:Bearer|BEARER|bearer(?!\s+[a-z]+(?![A-Za-z0-9._~+/-])))\s+)[A-Za-z0-9._~+/-]+=*`, "g");
const JWT = new RegExp(String.raw`${WORD_START}eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b`, "g");

/** Quita del texto los secretos que se reconocen por su forma, vayan donde vayan: una llave privada, un token suelto, una dirección con contraseña. */
export function redactTokens(text) {
  return text
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/gi, "[REDACTED_PRIVATE_KEY]")
    .replace(BEARER, "$1[REDACTED]")
    .replace(JWT, "[REDACTED_JWT]")
    // Tokens con formato conocido aunque vayan sueltos, sin "token:" delante: el
    // feedback se publica tal cual en un tracker público.
    .replace(ACCESS_TOKENS, "[REDACTED_TOKEN]")
    // El de un bot de chat va en la dirección a la que se llama: un error de red lo enseñaría.
    .replace(/(?<!\d)\d{6,12}:[A-Za-z0-9_-]{30,}/g, "[REDACTED_TOKEN]")
    .replace(/(https?:\/\/|postgres(?:ql)?:\/\/|mysql:\/\/|mongodb(?:\+srv)?:\/\/)[^\s/@]+:[^\s/@]+@/gi, "$1[REDACTED]@");
}

/** Quita del texto los secretos con formato conocido y el valor de lo que se llama como uno. */
export function redactUntrustedText(value) {
  return redactTokens(String(value))
    .replace(/\b(bearer\s+)[A-Za-z0-9._~+\/-]+=*/g, "$1[REDACTED]")
    .replace(/\b(api[_-]?key|token|secret|password|passwd|authorization|cookie|set-cookie)\s*["']?\s*[:=]\s*["']?([^\r\n,;]+)/gi, "$1=[REDACTED]");
}

export const MAX_UNTRUSTED_CHARS = 16 * 1024;

/** El texto redactado, en NFC y sin caracteres de control; vacío o demasiado largo es un error. */
export function normalizeUntrustedText(value, field = t("contenido"), { max = MAX_UNTRUSTED_CHARS } = {}) {
  const text = redactUntrustedText(value).normalize("NFC").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
  if (!text.trim()) throw new Error(t`${field} vacío`);
  if (text.length > max) throw new Error(t`${field} excede ${max} caracteres`);
  return text;
}

/**
 * Los ficheros de claves (#93, 21.1.0; SE1, 1.8.5): ésta es la única respuesta a «¿esto es una clave?». La usan la
 * instantánea, el encierro del chat, la inspección y lo que se guarda de una entrega reprobada; hasta 1.8.4 el chat tenía
 * otra lista, y lo que estaba en una y no en la otra se guardaba como código y se veía cambiado desde el chat.
 *
 * Contesta el nombre y, donde no basta, lo de dentro: un certificado público y una clave privada comparten extensión. Si no
 * se puede leer o hay duda, es una clave. Un ejemplo (`.env.example`) es contenido, salvo que lleve una clave de verdad.
 */
const CREDENTIAL_WORDS = String.raw`\.env|id_(?:rsa|dsa|ecdsa|ed25519)|private[_-]?key`;
const KEY_EXTENSIONS = ["pem", "key", "p12", "pfx"];
/** Las llaves privadas como patrones, para las herramientas que se niegan por nombre y no pueden mirar dentro. */
export const KEY_PATTERNS = Object.freeze([...KEY_EXTENSIONS.map((extension) => `*.${extension}`), "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519"]);
const KEY_FILES = String.raw`\.(?:${KEY_EXTENSIONS.join("|")})`;
const namesWith = (words) => new RegExp(String.raw`(^|[._-])(${words})([._-]|$)`, "i");
const CREDENTIAL_NAMES = namesWith(CREDENTIAL_WORDS);
const KEY_NAMES = new RegExp(`${KEY_FILES}$`, "i");
const KEY_FILE = new RegExp(String.raw`(^|[\\/])(id_(rsa|dsa|ecdsa|ed25519)|[^\\/]+${KEY_FILES})$`, "i");
/** ¿Es `path`, con cualquier barra, el nombre de una llave privada? Sin mirar dentro: para lo que sólo ve una orden escrita. */
export const keyFileName = (path) => KEY_FILE.test(path);
const EXAMPLE_NAMES = /[._-](?:example|sample|template|dist|defaults?)$/i;
/** Lo que por su nombre es una clave sin mirar dentro: un entorno y los almacenes de claves, que no se leen como texto. */
const CERTAIN_NAMES = new RegExp(String.raw`(^|[._-])\.env([._-]|$)|\.(?:p12|pfx)$`, "i");
const CODE_NAMES = /\.(?:[cm]?[jt]sx?|py|rb|php|go|rs|java|kt|swift|cs|cc?|cpp|hh?|hpp|vue|svelte|astro|html?|s?css|mdx?|sh|sql)$/i;

const credentialName = (name) => CREDENTIAL_NAMES.test(name) && !EXAMPLE_NAMES.test(name);
const certainName = (name) => CERTAIN_NAMES.test(name) && !EXAMPLE_NAMES.test(name);

/** ¿Puede ser `path` (con `/`) un fichero de claves, por su nombre? Quien tiene el fichero delante pregunta a `credentialFile`. */
export const credentialPath = (path) => path.split("/").some(credentialName) || KEY_NAMES.test(path);

/** ¿Es `path` el ejemplo de un fichero de credenciales? Lo que lleva dentro decide si se guarda (`exampleWithKey`). */
export const credentialExample = (path) => {
  const name = path.split("/").at(-1);
  return CREDENTIAL_NAMES.test(name) && EXAMPLE_NAMES.test(name);
};

/** Lo que se ve en el sitio de un fichero de claves tapado (`#chat/wall`, `#execution/project-docker`): su única línea termina así. */
const COVER = /^# Nilo [^\n]*: nilo chat:project --secrets\n?$/;
/** ¿Es `bytes` lo que Nilo enseña en lugar de una clave? Guardarlo cambiaría la clave por la copia falsa. */
export const coveredContent = (bytes) => bytes.length < 1024 && COVER.test(bytes.toString("utf8"));

const PEM_BLOCK = /-----BEGIN ([^-\n]+)-----[\s\S]*?-----END \1-----/g;
const PUBLIC_BLOCK = /^(?:(?:X509 |TRUSTED )?CERTIFICATE|(?:NEW )?CERTIFICATE REQUEST|X509 CRL|PKCS7|(?:RSA |DSA |EC )?PUBLIC KEY|PGP PUBLIC KEY BLOCK|(?:X9\.42 )?DH PARAMETERS|(?:EC|DSA) PARAMETERS)$/;
const PUBLIC_SSH = /^(?:ssh-(?:rsa|dss|ed25519)|ecdsa-sha2-\S+|sk-\S+) [A-Za-z0-9+/=]+(?: .*)?$/;

/** ¿Está claro que `text` no guarda ninguna llave privada? Sólo certificados y llaves públicas, o código que habla de llaves. */
function publicContent(path, text) {
  if (/PRIVATE KEY(?: BLOCK)?-----/i.test(text) || text.includes("\0")) return false;
  if (CODE_NAMES.test(path)) return true;
  const lines = text.split(/\r?\n/).filter((line) => line.trim() && !line.startsWith("#"));
  if (lines.length && lines.every((line) => PUBLIC_SSH.test(line))) return true;
  const blocks = [...text.matchAll(PEM_BLOCK)];
  // Lo que un certificado lleva alrededor es su descripción; si nombra algo privado o empieza otro bloque, hay duda.
  const around = text.replace(PEM_BLOCK, "");
  return blocks.length > 0 && blocks.every(([, label]) => PUBLIC_BLOCK.test(label)) && !/private|passphrase|-----/i.test(around) && !containsSensitiveMaterial(around);
}

/** ¿Es `path` (con `/`) un fichero de claves? `read` da su contenido (bytes), o null si no se puede leer; sólo se llama si hace falta. */
export function credentialFile(path, read) {
  const example = credentialExample(path);
  if (!example && !credentialPath(path)) return false;
  if (!example && path.split("/").some(certainName)) return true;
  const bytes = read();
  if (!bytes) return !example;
  if (coveredContent(bytes)) return true;
  return example ? exampleWithKey(path, bytes.toString("utf8")) !== null : !publicContent(path, bytes.toString("utf8"));
}

/** Más de esto no se lee para salir de dudas: ninguna llave ni certificado se acerca. */
const MAX_KEY_BYTES = 4 * 1024 * 1024;

/** El contenido de `path` bajo `root` para `credentialFile`, o null si no está, no es un fichero o no se puede leer. */
export function keyContent(root, path) {
  try {
    const file = join(root, path);
    const info = statSync(file);
    return info.isFile() && info.size <= MAX_KEY_BYTES ? readFileSync(file) : null;
  } catch { return null; }
}

/** ¿Es `path`, tal como está ahora bajo `root`, un fichero de claves? */
export const credentialIn = (root, path) => credentialFile(path, () => keyContent(root, path));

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
 * Ficheros que no se leen ni se citan por su nombre: entornos y sus ejemplos, claves y certificados,
 * credenciales, secretos, cookies y tokens. Es otra pregunta que `credentialPath`, y más
 * amplia: nombra también código (`tokens.ts`, `cookies.js`), que se versiona aunque no se
 * cite. Lo usan el brief del developer, la memoria del proyecto y la vista.
 */
export const SENSITIVE_NAMES = new RegExp(`${namesWith(`${CREDENTIAL_WORDS}|credentials?|secrets?|cookies?|tokens?`).source}|${KEY_FILES}$`, "i");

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
