import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { usageError } from "#core/error-class";
import { forgetScopedText } from "#core/read-scope";
import { t } from "#core/texts";

export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function sha256(value) {
  const bytes = typeof value === "string" || Buffer.isBuffer(value) ? value : canonicalJson(value);
  return createHash("sha256").update(bytes).digest("hex");
}

export async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

export async function writeJsonAtomic(path, value) {
  await writeTextAtomic(path, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * Reemplazar un fichero en Windows falla con EPERM, EACCES o EBUSY mientras
 * otro proceso lo tiene abierto, aunque sólo lo esté leyendo: MoveFileEx no
 * reemplaza un destino con handles abiertos. Es la plataforma, no un fallo de
 * la escritura: la lectura dura milisegundos. Se reintenta con un tope
 * (`REPLACE_ATTEMPTS`, unos 2 s en total) y, pasado, el error sale. En POSIX el
 * rename reemplaza aunque haya lectores y no se reintenta nada. `UNKNOWN` es un
 * código de Windows que Node no traduce: sale también en el rename (1.8.0).
 */
export const WINDOWS_BUSY = new Set(["EPERM", "EACCES", "EBUSY", "UNKNOWN"]);
const REPLACE_ATTEMPTS = 20;

async function replaceFile(from, to) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      if (process.platform !== "win32" || !WINDOWS_BUSY.has(error.code) || attempt >= REPLACE_ATTEMPTS) throw error;
      await new Promise((done) => setTimeout(done, 10 * attempt));
    }
  }
}

export async function writeTextAtomic(path, text) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.nilo-${randomUUID()}.tmp`;
  let handle;
  try {
    handle = await open(temporary, "wx");
    await handle.writeFile(text, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    await replaceFile(temporary, path);
    forgetScopedText(path);
  } finally {
    if (handle) await handle.close();
    await rm(temporary, { force: true });
  }
}

export function assertObject(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw usageError(t`${label} debe ser un objeto`);
  return value;
}

/**
 * Formato legible de cada patrón de identificador. Un error que sólo dice
 * "formato inválido" obliga a leer el código para saber qué se esperaba.
 */
const FORMATS = new Map();

/** La descripción legible de un patrón registrado. */
export function describePattern(pattern) {
  return FORMATS.get(pattern) ?? t`el patrón ${pattern.source}`;
}

/** Registra la descripción de un patrón y lo devuelve, para declararlo en una línea. */
export function describedPattern(pattern, description) {
  FORMATS.set(pattern, description);
  return pattern;
}

/**
 * Identificador de findings, contratos y demás registros, y el id legado de
 * units, initiatives y nodos del árbol anteriores a 7.0.0: el mismo en todos los
 * módulos. Los ids legados siguen siendo válidos para leer porque están dentro
 * de evidencia firmada; ninguno nuevo nace con esta forma.
 */
export const UPPER_ID = describedPattern(/^[A-Z0-9][A-Z0-9._-]{2,79}$/,
  t("MAYÚSCULAS, 3-80 caracteres de A-Z, 0-9, punto, guion o guion bajo"));

const body = (pattern) => pattern.source.replace(/^\^|\$$/g, "");

/**
 * Nombre de una initiative desde 7.0.0: un slug que dice qué es. Empieza en
 * minúscula (así nunca se confunde con un id legado) y separa palabras con un
 * solo guion: `--` queda libre como separador de la clave de fichero de una unit.
 */
export const INITIATIVE_SLUG = describedPattern(/^(?=[a-zA-Z0-9-]{3,80}(?![a-zA-Z0-9-]))[a-z][a-zA-Z0-9]*(?:-[a-zA-Z0-9]+)*$/,
  t("slug de 3-80 caracteres que empieza en minúscula, con letras y dígitos separados por un solo guion (creacion-componente-btnSubmint)"));

/** Id de una initiative: su slug, o el id legado en MAYÚSCULAS de una anterior a 7.0.0. */
export const INITIATIVE_ID = describedPattern(new RegExp(`^(?:${body(INITIATIVE_SLUG)}|${body(UPPER_ID)})$`),
  t("slug de initiative (creacion-componente-btnSubmint) o id legado en MAYÚSCULAS"));

/** Número de una nota del proyecto (1.4.0): lo asigna `note:add`, el siguiente al mayor. */
export const NOTE_ID = describedPattern(/^N-(\d{3,})$/, t("N- y un número de al menos tres dígitos (N-001) que asigna note:add"));

/** Número de un nodo del árbol: el nivel y su secuencia dentro de la initiative. */
export const NODE_SEQ_ID = describedPattern(/^[PBU]-\d{3,}$/,
  t("P-000, B-000 o U-000: el nivel y un número de al menos tres dígitos que asigna Nilo"));

/**
 * Referencia de una unit: `<initiative>/U-000` —la initiative es su slug, o el id
 * legado de una anterior a 7.0.0 que sigue recibiendo units—, o el id legado en
 * MAYÚSCULAS de una unit anterior a 7.0.0.
 */
export const UNIT_REF = describedPattern(new RegExp(`^(?:(?:${body(INITIATIVE_SLUG)}|${body(UPPER_ID)})/U-\\d{3,}|${body(UPPER_ID)})$`),
  t("referencia de unit <initiative>/U-000 (creacion-componente-btnSubmint/U-000) o id legado en MAYÚSCULAS"));
/**
 * Id de una máquina o de un proyecto (`#autonomy/identity`, 22.0.0): un nombre
 * legible y un sufijo aleatorio. Es también el id con que un proyecto firma sus
 * contratos en el hub.
 */
export const IDENTITY_ID = describedPattern(/^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?-[0-9a-f]{6}$/,
  t("nombre-xxxxxx: minúsculas, dígitos y guiones, y un sufijo de 6 hexadecimales (itresolve-3fa2c1)"));
/** Identificador de skills y conectores. */
export const LOWER_ID = describedPattern(/^[a-z0-9][a-z0-9._-]{2,79}$/,
  t("minúsculas, 3-80 caracteres de a-z, 0-9, punto, guion o guion bajo"));

/** Clave de fichero de una referencia de unit (`#work/unit-ref`): la barra pasa a `--`. */
export const UNIT_KEY = describedPattern(new RegExp(UNIT_REF.source.replace("\\/", "--")),
  t("clave de unit <initiative>--U-000 o id legado en MAYÚSCULAS"));

export function assertString(value, label, { min = 1, pattern, format = FORMATS.get(pattern) } = {}) {
  const length = typeof value === "string" ? value.trim().length : 0;
  if (!length) throw usageError(t`${label} debe ser texto no vacío${min > 1 ? t` (mínimo ${min} caracteres)` : ""}`);
  if (length < min) throw usageError(t`${label} necesita al menos ${min} caracteres (tiene ${length})`);
  if (pattern && !pattern.test(value)) {
    throw usageError(t`${label} tiene formato inválido: ${value} (esperado: ${format ?? t`el patrón ${pattern.source}`})`);
  }
  return value;
}

export function assertStringArray(value, label) {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || !entry.trim())) {
    throw usageError(t`${label} debe ser una lista de textos no vacios`);
  }
  return value;
}
