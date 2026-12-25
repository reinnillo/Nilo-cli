import test from "node:test";
import assert from "node:assert/strict";
import jsQR from "jsqr";
import { qrLines } from "#core/qr";
import { terminal, visible } from "#core/terminal";

/** QR1 (1.8.0): lo que se dibuja en la terminal, leído por un decodificador ajeno. */
const screen = (columns = 80, env = {}) => terminal({ columns }, { platform: "linux", env: { TERM: "xterm-256color", ...env } });

/** La pantalla como la ve una cámara: cada letra son dos cuadros, uno encima de otro. */
function photograph(lines, scale = 4) {
  const rows = lines.map((line) => [...line.replace(/\x1b\[[0-9;]*m/g, "")]);
  const [width, height] = [rows[0].length * scale, rows.length * 2 * scale];
  const pixels = new Uint8ClampedArray(width * height * 4).fill(255);
  for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) {
    const letter = rows[Math.floor(y / scale / 2)][Math.floor(x / scale)];
    const upper = Math.floor(y / scale) % 2 === 0;
    if (letter === "█" || letter === (upper ? "▀" : "▄")) pixels.fill(0, (y * width + x) * 4, (y * width + x) * 4 + 3);
  }
  return { pixels, width, height };
}

test("el QR dibujado da el enlace exacto, también con el nombre de bot más largo", async () => {
  for (const link of ["https://t.me/nilo_bot?start=ABCD2345", `https://t.me/${"n".repeat(32)}?start=ABCD2345`]) {
    const lines = await qrLines(link, screen());
    assert.ok(visible(lines[0]) <= 41 && lines.length <= 21, `${visible(lines[0])}x${lines.length}`);
    const { pixels, width, height } = photograph(lines);
    assert.equal(jsQR(pixels, width, height)?.data, link);
    // Sus colores no dependen del tema de la terminal, y no se escapan a lo que sigue.
    assert.ok(lines.every((line) => line.startsWith("\x1b[38;5;16;48;5;231m") && line.endsWith("\x1b[0m")));
  }
});

test("donde no se podría leer no se enseña: estrecha, sin color o sin símbolos", async () => {
  const link = `https://t.me/${"n".repeat(32)}?start=ABCD2345`;
  assert.ok(await qrLines(link, screen(41)));
  for (const ui of [screen(40), screen(80, { NO_COLOR: "1" }), screen(80, { TERM: "linux" }), terminal({ columns: 80 }, { platform: "win32", env: {} }), undefined]) assert.equal(await qrLines(link, ui), null);
});
