/**
 * El formato de lo que envía quien acepta ayudar a mejorar Nilo (TL2, 1.8.0): una lista
 * cerrada de campos con valores conocidos. Lo comparten quien envía y quien recibe, que
 * lo copia tal cual: por eso no importa nada. Sólo se amplía, y con otro `format`.
 *
 * Ningún campo admite texto libre: ni mensajes, ni argumentos, ni rutas, ni nombres.
 * Que un código o una orden sean de Nilo lo comprueba quien envía (`#runtime/improve`);
 * aquí sólo cabe lo que tiene su forma.
 */
export const IMPROVE_FORMAT = 1;
export const IMPROVE_MAX_BYTES = 16_384;
export const IMPROVE_MAX_ROWS = 100;
/** Lo que no es de Nilo va con este nombre, y no se dice cuál era. */
export const IMPROVE_OTHER = "otro";
export const IMPROVE_SYSTEMS = Object.freeze(["win32", "linux", "darwin", IMPROVE_OTHER]);
export const IMPROVE_ARCHITECTURES = Object.freeze(["x64", "arm64", IMPROVE_OTHER]);
export const IMPROVE_PROVIDERS = Object.freeze(["claude", "codex"]);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const VERSION = /^\d{1,3}\.\d{1,3}\.\d{1,3}$/;
const whole = (from, to) => (value) => Number.isInteger(value) && value >= from && value <= to;
const matches = (pattern) => (value) => typeof value === "string" && pattern.test(value);
const isDay = (value) => matches(/^\d{4}-\d{2}-\d{2}$/)(value) && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().startsWith(value);
const count = whole(1, 100_000);

const ERROR_ROW = Object.freeze({ nilo: matches(VERSION), command: matches(/^[a-z][a-z0-9:-]{0,47}$/), code: (value) => value === IMPROVE_OTHER || (matches(/^[A-Z][A-Z0-9]*(?:[-_][A-Z0-9]+)*$/)(value) && value.length <= 64), count });
const CAUSE_ROW = Object.freeze({ nilo: matches(VERSION), cause: matches(/^[a-z][a-z-]{0,39}$/), count });
const rows = (shape) => (value) => Array.isArray(value) && value.length <= IMPROVE_MAX_ROWS && value.every((row) => wrongFields(row, shape).length === 0);

/** Cada campo y lo que admite. `rows` son los errores contados; `causes`, por qué se devolvió un trabajo. */
const SHIPMENT = Object.freeze({
  format: (value) => value === IMPROVE_FORMAT,
  id: matches(UUID),
  install: matches(UUID),
  day: isDay,
  nilo: matches(VERSION),
  node: whole(18, 99),
  system: (value) => IMPROVE_SYSTEMS.includes(value),
  arch: (value) => IMPROVE_ARCHITECTURES.includes(value),
  providers: (value) => Array.isArray(value) && new Set(value).size === value.length && value.every((entry) => IMPROVE_PROVIDERS.includes(entry)),
  rows: rows(ERROR_ROW),
  causes: rows(CAUSE_ROW),
});

function wrongFields(value, shape) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return ["(todo)"];
  return [...Object.keys(value).filter((name) => !Object.hasOwn(shape, name)).map(() => "(uno que sobra)"), ...Object.entries(shape).filter(([name, accepts]) => !Object.hasOwn(value, name) || !accepts(value[name])).map(([name]) => name)];
}

/** Los campos que no valen, por su nombre y sin repetir lo que traían; vacío si el envío es válido. */
export const shipmentProblems = (value) => wrongFields(value, SHIPMENT);
