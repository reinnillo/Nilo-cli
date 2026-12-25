/**
 * Un texto como código QR para la cámara de un celular (QR1, 1.8.0), con medios
 * bloques: dos filas del dibujo por línea. Lleva sus propios colores, tinta negra sobre
 * blanco, porque en un tema claro saldría invertido, y su margen, sin el que
 * muchas cámaras no lo ven.
 */
const INK_ON_PAPER = "\x1b[38;5;16;48;5;231m";
const RESET = "\x1b[0m";
const MARGIN = 4;

const matrix = async (text) => (await import("uqr")).encode(text, { ecc: "L", border: MARGIN }).data;

/** El dibujo como filas de `1` y `0`, para quien lo pinta con gráficos (CV1, 1.8.0). */
export const qrRows = async (text) => (await matrix(text)).map((row) => row.map((dark) => (dark ? "1" : "0")).join(""));

/** Las líneas del dibujo, o null si esa terminal no puede enseñarlo: sin color, sin esos símbolos o sin ancho. */
export async function qrLines(text, ui) {
  if (!ui?.color || !ui.draws) return null;
  const data = await matrix(text);
  if (data[0].length > ui.columns) return null;
  const lines = [];
  for (let row = 0; row < data.length; row += 2) {
    const drawn = data[row].map((top, column) => { const bottom = data[row + 1]?.[column] === true; return top ? (bottom ? "█" : "▀") : bottom ? "▄" : " "; });
    lines.push(`${INK_ON_PAPER}${drawn.join("")}${RESET}`);
  }
  return lines;
}
