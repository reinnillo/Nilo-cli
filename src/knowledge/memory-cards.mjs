import { sha256 } from "#core/json";
import { t } from "#core/texts";

/**
 * La ficha de una nota de la memoria (ME7, 1.8.2): qué hacer, qué excepciones tiene y cuándo hay que abrirla, en vez de
 * sólo de qué trata. Va en el frontmatter de su nota, que sigue siendo la fuente y no cambia:
 *
 * - `card`: hasta `CARD_MAX` caracteres; `card_check` es la huella de la nota y la ficha que otro modelo comparó y dio
 *   por buena. Si cambia cualquiera de las dos deja de valer sola, y la nota llega con su título, como antes;
 * - `signals`: trozos de orden o de ruta que anuncian que la nota va a hacer falta;
 * - `learned` (ME6, 1.8.2): otras señales que el uso demostró, y `always`, que su página va siempre. Las pone Nilo;
 * - `class`: cómo se usa. Un estado (`status`) puede llevar el trabajo del que habla (`work`) y se cierra con él;
 * - `page`: la página del manual donde va si la nota no tiene un tema dado. No es su tema: una regla con página sigue
 *   llegando a todas las sesiones.
 */
export const CARD_MAX = 350;
export const SIGNALS_MAX = 4;
export const SIGNAL_LENGTH = Object.freeze({ min: 4, max: 80 });
/** Las clases, en el orden en que salen en su página. */
export const MEMORY_CLASSES = Object.freeze(["rule", "procedure", "decision", "fact", "status"]);
const WORK = /^[\w./-]{2,160}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Los campos de la ficha en el `metadata` de una nota; lo que no se entiende se deja fuera y la nota se lee igual. */
export function parseCard(metadata) {
  const text = (key) => (typeof metadata[key] === "string" && metadata[key].trim() ? { [key]: metadata[key].trim() } : {});
  const list = (key) => { const values = Array.isArray(metadata[key]) ? metadata[key].filter((value) => typeof value === "string" && value.trim()) : []; return values.length ? { [key]: values } : {}; };
  return { ...text("page"), ...(MEMORY_CLASSES.includes(metadata.class) ? { class: metadata.class } : {}), ...text("work"),
    ...(DAY.test(metadata.closed ?? "") ? { closed: metadata.closed } : {}), ...text("card"), ...text("card_check"), ...list("signals"), ...list("learned"), ...(metadata.always === "true" || metadata.always === true ? { always: true } : {}) };
}

/** Las líneas de esos campos, dentro de `metadata`. */
export function renderCard(entry, quoted) {
  return [...["page", "class", "work", "closed", "card", "card_check"].filter((key) => entry[key]).map((key) => `  ${key}: ${quoted(entry[key])}`),
    ...["signals", "learned"].flatMap((key) => (entry[key]?.length ? [`  ${key}:`, ...entry[key].map((signal) => `    - ${quoted(signal)}`)] : [])), ...(entry.always ? ["  always: true"] : [])];
}

/** Los campos de la ficha de una entrada, para conservarlos al reescribirla. */
export const cardOf = (entry) => Object.fromEntries(["page", "class", "work", "card", "card_check", "signals", "learned", "always"].filter((key) => entry?.[key] !== undefined).map((key) => [key, entry[key]]));

/** Lo que otro modelo comparó: la nota, tal como estaba, con su ficha. */
export const cardDigest = ({ description, body, card }) => sha256(JSON.stringify([description.trim(), body.trim(), card])).slice(0, 16);

/** `valid`: se entrega. `pending`: nadie la comparó con la nota de ahora. `missing`: no hay. */
export const cardState = (entry) => (!entry.card ? "missing" : entry.card_check === cardDigest(entry) ? "valid" : "pending");

/** Qué le falta a la ficha que alguien da, o `null`. */
export function cardProblem({ card, signals, class: kind, work }) {
  if (card !== undefined && (typeof card !== "string" || !card.trim() || /[\r\n]/.test(card) || card.length > CARD_MAX)) {
    return ["MEMORY-CARD-INVALID", t`--card es una línea de hasta ${CARD_MAX} caracteres: qué hacer, sus excepciones y, si no cabe, antes de qué hay que abrir la nota`];
  }
  if (signals !== undefined && (!Array.isArray(signals) || signals.length > SIGNALS_MAX
    || signals.some((signal) => typeof signal !== "string" || /[\r\n]/.test(signal) || signal.trim().length < SIGNAL_LENGTH.min || signal.trim().length > SIGNAL_LENGTH.max))) {
    return ["MEMORY-SIGNAL-INVALID", t`--signal es un trozo de una orden o de una ruta (${SIGNAL_LENGTH.min}-${SIGNAL_LENGTH.max} caracteres), hasta ${SIGNALS_MAX} por nota`];
  }
  if (kind !== undefined && !MEMORY_CLASSES.includes(kind)) return ["MEMORY-CLASS-INVALID", t`--class debe ser ${MEMORY_CLASSES.join(", ")}`];
  if (work !== undefined && (typeof work !== "string" || !WORK.test(work))) return ["MEMORY-WORK-INVALID", t`--work es la unit o el bloque del que habla un estado: ${work}`];
  if (work !== undefined && kind !== "status") return ["MEMORY-WORK-INVALID", t("--work va con --class status: es el trabajo cuyo estado se cuenta")];
  return null;
}
