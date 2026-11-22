import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { h, loadScripts } from "./support/browser.mjs";

/**
 * La profundidad (M5, 22.3.0): inclinación y paralaje sólo con puntero fino, y
 * vidrio, grano y brillo como tokens que no bajan ningún texto del contraste AA,
 * en claro y en oscuro.
 */

const tokensCss = await readFile(new URL("../assets/view/styles/tokens.css", import.meta.url), "utf8");

/** Las variables de la primera regla cuyo selector es exactamente `selector`. */
function block(selector) {
  const start = tokensCss.indexOf(`${selector} {`);
  assert.ok(start >= 0, selector);
  const body = tokensCss.slice(start, tokensCss.indexOf("\n}", start));
  return Object.fromEntries([...body.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map(([, name, value]) => [name, value.trim()]));
}

const light = block(":root");
const dark = { ...light, ...block(':root[data-theme="dark"]') };

const rgb = (hex) => [1, 3, 5].map((index) => Number.parseInt(hex.slice(index, index + 2), 16));
const mix = (top, bottom, alpha) => top.map((channel, index) => channel * alpha + bottom[index] * (1 - alpha));
const luminance = (color) => {
  const [r, g, b] = color.map((channel) => { const value = channel / 255; return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => { const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };

for (const [name, theme, speck] of [["claro", light, [0, 0, 0]], ["oscuro", dark, [255, 255, 255]]]) {
  test(`en ${name}, cada texto sobre el vidrio y bajo el grano conserva el contraste AA`, () => {
    const glass = Number.parseFloat(theme["--glass-opacity"]) / 100;
    const grain = Number(theme["--grain-opacity"]);
    assert.ok(glass > 0 && glass < 1 && grain > 0 && grain < 0.1, "los tokens existen y son sutiles");
    // Lo peor detrás del vidrio es el texto más contrastado de la página; encima de todo, el grano en su tono más fuerte.
    const surfaces = {
      vidrio: mix(rgb(theme["--surface"]), rgb(theme["--text"]), glass),
      tarjeta: rgb(theme["--surface"]),
      fondo: rgb(theme["--bg"]),
    };
    for (const [where, surface] of Object.entries(surfaces)) {
      const background = mix(speck, surface, grain);
      for (const ink of ["--text", "--text-2", "--text-3"]) {
        const ratio = contrast(mix(speck, rgb(theme[ink]), grain), background);
        assert.ok(ratio >= 4.5, `${ink} sobre ${where} en ${name}: ${ratio.toFixed(2)}`);
      }
    }
  });
}

test("el grano, el vidrio, el brillo y la inclinación son tokens que usa la hoja, no valores sueltos", async () => {
  const base = await readFile(new URL("../assets/view/styles/base.css", import.meta.url), "utf8");
  for (const token of ["--glass-opacity", "--glass-blur", "--grain", "--grain-opacity", "--glow"]) assert.ok(base.includes(`var(${token})`), token);
  assert.ok(light["--tilt-max"] && dark["--grain"] !== light["--grain"], "el grano de oscuro es claro y el de claro, oscuro");
});

async function tilting(pointer) {
  const calls = [];
  const motion = { follow: (node, vars) => calls.push({ node, vars }) };
  const { depth } = await loadScripts(["depth.js"], ["depth"], {
    motion,
    matchMedia: (query) => ({ matches: query === `(pointer: ${pointer})` }),
    getComputedStyle: () => ({ getPropertyValue: (name) => (name === "--tilt-max" ? "5" : "") }),
    document: { documentElement: {} },
  });
  const card = h("section", { "data-tilt": "" }, h("div", { "data-depth": "14" }), h("div", { "data-depth": "5" }));
  card.getBoundingClientRect = () => ({ left: 0, top: 0, width: 200, height: 100 });
  return { depth, card, calls };
}

test("con un puntero fino la tarjeta se inclina hacia el cursor y sus capas se desplazan con paralaje", async () => {
  const { depth, card, calls } = await tilting("fine");
  depth.move({ target: card.children[0], clientX: 200, clientY: 0 });
  assert.equal(calls.length, 3, "la tarjeta y sus dos capas");
  assert.equal(calls[0].node, card);
  assert.deepEqual([calls[0].vars.rotateY, calls[0].vars.rotateX], [2.5, 2.5], "esquina superior derecha: la mitad del máximo en cada eje");
  assert.deepEqual([calls[1].vars.x, calls[2].vars.x], [7, 2.5], "la capa más honda se mueve más");
  depth.leave({ target: card, relatedTarget: null });
  assert.deepEqual(calls.slice(3).map((call) => call.vars.x ?? call.vars.rotateY), [0, 0, 0], "al salir, vuelve al reposo");
});

test("sin puntero fino no hay inclinación", async () => {
  const { depth, card, calls } = await tilting("coarse");
  depth.move({ target: card, clientX: 10, clientY: 10 });
  assert.deepEqual(calls, []);
});
