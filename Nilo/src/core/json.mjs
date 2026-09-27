import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { createHash, randomUUID } from "node:crypto";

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
    await rename(temporary, path);
  } finally {
    if (handle) await handle.close();
    await rm(temporary, { force: true });
  }
}

export function assertObject(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} debe ser un objeto`);
  return value;
}

/**
 * Formato legible de cada patrón de identificador. Un error que sólo dice
 * "formato inválido" obliga a leer el código para saber qué se esperaba.
 */
const FORMATS = new Map();

/** Registra la descripción de un patrón y lo devuelve, para declararlo en una línea. */
export function describedPattern(pattern, description) {
  FORMATS.set(pattern, description);
  return pattern;
}

/** Identificador de units, fases, findings y contratos: el mismo en todos los módulos. */
export const UPPER_ID = describedPattern(/^[A-Z0-9][A-Z0-9._-]{2,79}$/,
  "MAYÚSCULAS, 3-80 caracteres de A-Z, 0-9, punto, guion o guion bajo");
/** Identificador de skills y conectores. */
export const LOWER_ID = describedPattern(/^[a-z0-9][a-z0-9._-]{2,79}$/,
  "minúsculas, 3-80 caracteres de a-z, 0-9, punto, guion o guion bajo");

export function assertString(value, label, { min = 1, pattern, format = FORMATS.get(pattern) } = {}) {
  const length = typeof value === "string" ? value.trim().length : 0;
  if (!length) throw new Error(`${label} debe ser texto no vacío${min > 1 ? ` (mínimo ${min} caracteres)` : ""}`);
  if (length < min) throw new Error(`${label} necesita al menos ${min} caracteres (tiene ${length})`);
  if (pattern && !pattern.test(value)) {
    throw new Error(`${label} tiene formato inválido: ${value} (esperado: ${format ?? `el patrón ${pattern.source}`})`);
  }
  return value;
}

export function assertStringArray(value, label) {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || !entry.trim())) {
    throw new Error(`${label} debe ser una lista de textos no vacios`);
  }
  return value;
}
