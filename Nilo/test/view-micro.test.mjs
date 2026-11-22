import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { h, loadScripts } from "./support/browser.mjs";

/**
 * Las microanimaciones (M3, 22.3.0): lo que entra al repintar se anima desde
 * el valor que tenía antes con la misma clave; las vistas sólo lo declaran.
 */

async function layer() {
  const calls = [];
  const motion = {
    count: (node, from, to) => calls.push({ kind: "count", key: node.dataset.countKey, from, to }),
    grow: (node, from, to) => calls.push({ kind: "grow", key: node.dataset.barKey, from, to }),
    pop: (node) => calls.push({ kind: "pop", key: node.dataset.stateKey }),
  };
  const { micro } = await loadScripts(["dom.js", "micro.js"], ["micro"], { motion, compact: String });
  return { micro, calls };
}

const tile = (value) => h("section", {}, h("span", { "data-count-key": "now:bloqueos", "data-count": value }, String(value)));

test("un contador que pasa de 10 a 12 anima desde 10, no desde 0", async () => {
  const { micro, calls } = await layer();
  micro.settle([tile(10)]);
  micro.settle([tile(12)]);
  assert.deepEqual(calls.map(({ from, to }) => [from, to]), [[undefined, 10], [10, 12]], "la primera vez no hay anterior: se escribe sin animar");
});

test("una barra crece desde su anchura anterior y un chip rebota sólo cuando cambia de estado", async () => {
  const { micro, calls } = await layer();
  const paint = (width, state) => h("div", {}, h("span", { "data-w": width, "data-bar-key": "delegation:D-1" }),
    h("span", { class: "chip", "data-state-key": "unit:U-1", "data-state": state }));
  micro.settle([paint(20, "READY")]);
  micro.settle([paint(35, "READY")]);
  micro.settle([paint(50, "IN_PROGRESS")]);
  assert.deepEqual(calls.filter((call) => call.kind === "grow").map(({ from, to }) => [from, to]), [[undefined, 20], [20, 35], [35, 50]]);
  assert.deepEqual(calls.filter((call) => call.kind === "pop").map((call) => call.key), ["unit:U-1"], "sólo al pasar de READY a IN_PROGRESS");
});

test("las claves son por cosa: dos contadores no se pisan", async () => {
  const { micro, calls } = await layer();
  const pair = (a, b) => h("div", {}, h("b", { "data-count-key": "a", "data-count": a }), h("b", { "data-count-key": "b", "data-count": b }));
  micro.settle([pair(1, 100)]);
  micro.settle([pair(2, 90)]);
  assert.deepEqual(calls.slice(2).map(({ key, from, to }) => [key, from, to]), [["a", 1, 2], ["b", 100, 90]]);
});

test("las vistas declaran contadores, barras y chips con clave, y Agentes se repinta sola mientras hay delegaciones abiertas", async () => {
  const read = (name) => readFile(new URL(`../assets/view/js/${name}`, import.meta.url), "utf8");
  const [now, agents, work, main] = await Promise.all(["views/now.js", "views/agents.js", "views/work.js", "main.js"].map(read));
  assert.match(now, /data-count-key="now:percent"/);
  assert.match(now, /key: "now:overall"/);
  assert.match(agents, /data-bar-key="delegation:/);
  assert.match(agents, /ticking: \(ctx\) => ctx\.view\.agents\.delegations\.some\(\(delegation\) => delegation\.status === "DISPATCHED"\)/);
  assert.match(work, /stateKey: `run:\$\{unit\.ref\}`/);
  assert.match(main, /micro\.settle\(fresh\)/);
  assert.match(main, /route\(\)\.view\(\)\.ticking\?\.\(context\(\)\)/);
});
