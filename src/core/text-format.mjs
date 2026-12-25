/**
 * Cómo se escribe un texto que se traduce (EN1, 1.8.0), sin nada de Node: lo usan el programa (`core/texts.mjs`), la
 * página (`view/bundle.mjs` lo mete tal cual en su script) y el instalador.
 *
 *   t`faltan ${n} entradas`                       → clave `faltan {0} entradas`
 *   t`falta${either(n === 1, "", "n")} ${n}`      → clave `falta{0:|n} {1}`; la traducción elige: `{0:is|are} missing`
 *   t(p`una frase larga con ${x} `, p`partida`)   → una sola clave, aunque ocupe dos líneas
 */
class Choice {
  constructor(index, options) { this.index = index; this.options = options; }
  toString() { return this.options[this.index]; }
}

/** Una de dos palabras según `condition`; la traducción pone las suyas. */
export const either = (condition, yes, no) => new Choice(condition ? 0 : 1, [yes, no]);

/** Un trozo de un texto que ocupa más de una línea. */
export const p = (strings, ...values) => ({ strings, values });

/** Los textos y los valores de una llamada a `t`, venga como venga. */
function pieces([first, ...rest]) {
  if (Array.isArray(first) && first.raw) return { strings: first, values: rest };
  const strings = [""];
  const values = [];
  for (const part of [first, ...rest]) {
    const [head, ...tail] = part?.strings ?? [String(part)];
    strings[strings.length - 1] += head;
    strings.push(...tail);
    if (part?.values) values.push(...part.values);
  }
  return { strings, values };
}

const keyOf = (strings, values) => strings.reduce((key, text, index) => {
  const value = values[index - 1];
  return `${key}{${index - 1}${value instanceof Choice ? `:${value.options.join("|")}` : ""}}${text}`;
});

/** El texto de una llamada a `t`: en español, tal como está escrito; con un catálogo, su traducción. */
export function written(args, translations = null) {
  const { strings, values } = pieces(args);
  const translated = translations?.get(keyOf(strings, values));
  if (translated === undefined || translated === null) return strings.reduce((text, part, index) => `${text}${values[index - 1]}${part}`);
  return translated.replace(/\{(\d+)(?::([^{}|]*)\|([^{}|]*))?\}/g, (_hole, index, yes, no) => {
    const value = values[Number(index)];
    return yes === undefined || !(value instanceof Choice) ? String(value) : [yes, no][value.index];
  });
}
