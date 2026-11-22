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
    pulse: (node) => calls.push({ kind: "pulse", node }),
    stop: (node) => calls.push({ kind: "stop", node }),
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
  assert.match(main, /micro\.settle\(fresh, main\)/);
  assert.match(main, /route\(\)\.view\(\)\.ticking\?\.\(context\(\)\)/);
});

test("la pregunta pendiente late hasta que se responde: al llegar el aviso en vivo sin ella, el latido para (M4, 22.3.0)", async () => {
  const { micro, calls } = await layer();
  const main = h("main", {});
  const question = () => h("article", {}, h("span", { class: "chip", "data-pulse-key": "question:I-1/Q-001" }, "Decisión"));
  const pending = main.appendChild(question());
  micro.settle([pending], main);
  const chip = pending.children[0];
  assert.deepEqual(calls.map((call) => [call.kind, call.node]), [["pulse", chip]]);
  // Un repintado que la conserva no la vuelve a latir ni la para.
  micro.settle([], main);
  assert.equal(calls.length, 1);
  // Se respondió: el siguiente aviso en vivo la quita de la página.
  pending.remove();
  const answered = main.appendChild(h("div", { class: "empty" }, "Nada espera tu respuesta"));
  micro.settle([answered], main);
  assert.deepEqual(calls.map((call) => [call.kind, call.node]), [["pulse", chip], ["stop", chip]]);
});

test("Actividad entra escalonada y lo de abajo aparece con el scroll; las preguntas pendientes declaran su latido (M4, 22.3.0)", async () => {
  const read = (name) => readFile(new URL(`../assets/view/js/${name}`, import.meta.url), "utf8");
  const [activity, decisions, main] = await Promise.all(["views/activity.js", "views/decisions.js", "main.js"].map(read));
  assert.match(activity, /motion\.enter\(\[/);
  assert.match(activity, /motion\.reveal\(rows\)/);
  assert.match(decisions, /data-pulse-key="\$\{esc\(`question:/);
  assert.match(main, /micro\.settle\(fresh, main\)/);
  assert.match(main, /view\.enter \? view\.enter\(main, context\(\)\)/);
});
