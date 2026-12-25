import { t } from "#core/texts";
import { redactUntrustedText } from "#core/untrusted-text";

/**
 * Lo que se enseña para decidir es lo que se ejecuta (PV1, 1.8.0). Todo lo que sale por
 * un canal pasa por la redacción de secretos, que borra trozos: un permiso no puede
 * llevar un hueco donde había una opción. Así que una orden que no se puede enseñar
 * entera no llega a pedirse, y su autor lee cómo escribirla.
 */

/** El juntador de los emojis compuestos y su selector de color no esconden nada donde les toca. */
const EMOJI = /[\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F](?:\uFE0F|\u200D(?=\p{Extended_Pictographic}))|[0-9#*]\uFE0F/gu;
/** De control, sin nombre, que no se ven o que cambian el orden de lo que se lee. */
const UNSEEN = /[\p{C}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}\u2800]/u;
/** Lo que en una pantalla de celular deja fuera lo que viene detrás. */
const GAP = /[^\S\n]{40}|\n(?:[^\S\n]*\n){4}|`{20}/;

/**
 * Por qué esa orden, o un fichero que nombra (`what`), no se puede enseñar entera, para
 * quien la pidió, o null. `clean` es la redacción por la que pasará al enviarse.
 */
export function unreadable(text, clean = redactUntrustedText, what = t("Esa orden")) {
  const shown = codeBlock(text);
  if (clean(shown) !== shown) return t`${what} lleva algo con forma de clave («token: …», «password=…»), y el propietario no la leería entera. Nunca pongas una clave en una orden; si es sólo texto que se le parece, escríbelo de otra forma o ponlo en un fichero (\`--body-file\`).`;
  if (UNSEEN.test(text.replace(EMOJI, "").replace(/[\n\t]/g, ""))) return t`${what} lleva caracteres que no se ven, y el propietario no leería lo que se ejecuta. Quítalos.`;
  if (GAP.test(text)) return t`${what} lleva un hueco muy largo, que esconde lo que viene detrás. Quítalo.`;
  return null;
}

/** El texto en un bloque de código que él no puede cerrar: su marca es más larga que cualquiera suya. */
export function codeBlock(text) {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map(([marks]) => marks.length));
  const fence = "`".repeat(longest + 1);
  return `${fence}\n${text}\n${fence}`;
}
