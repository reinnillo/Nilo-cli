import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { loadScripts } from "./support/browser.mjs";

/**
 * La capa de movimiento (M1, 22.3.0): la única que llama a GSAP, con las
 * duraciones de los tokens; con «reducir movimiento» o la pestaña oculta no crea
 * ninguna animación y deja el estado final.
 */

const TOKENS = { "--motion-base": "320ms", "--motion-slow": "0.64s", "--motion-fast": "160ms", "--motion-stagger": "40ms",
  "--motion-ease": "power3.out", "--motion-ease-spring": "back.out(1.4)", "--motion-flash": "#e8edfc" };

/** Un GSAP falso que apunta cada animación que se le pide. */
function fakeGsap() {
  const calls = [];
  const tween = (kind) => (...args) => { calls.push({ kind, args }); return { kill() {}, progress() { return this; } }; };
  const timeline = { paused: false, pause() { this.paused = true; }, resume() { this.paused = false; }, getChildren: () => [] };
  return {
    calls,
    gsap: { from: tween("from"), to: tween("to"), fromTo: tween("fromTo"), set: (...args) => calls.push({ kind: "set", args }),
      registerPlugin: (...plugins) => calls.push({ kind: "register", args: plugins }), globalTimeline: timeline },
    Flip: { getState: (targets) => ({ targets }), from: tween("flip") },
    ScrollTrigger: { batch: tween("batch"), getAll: () => [] },
  };
}

async function layer({ reduce = false, hidden = false } = {}) {
  const fake = fakeGsap();
  const listeners = {};
  const document = { hidden, documentElement: {}, addEventListener: (name, handler) => { listeners[name] = handler; } };
  const { motion } = await loadScripts(["motion.js"], ["motion"], {
    ...fake, document, innerHeight: 800,
    matchMedia: (query) => ({ matches: reduce && query.includes("reduce"), addEventListener() {} }),
    getComputedStyle: () => ({ getPropertyValue: (name) => TOKENS[name] ?? "" }),
  });
  return { motion, fake, document, listeners };
}

const node = (top = 0) => ({ textContent: "", style: {}, getBoundingClientRect: () => ({ top }) });

/** Todo lo que ofrece la capa, una vez cada cosa. */
function exercise(motion) {
  const counter = node();
  const bar = node();
  motion.enter([node(), node()], { stagger: true });
  motion.reveal([node(2000)]);
  motion.count(counter, 10, 12);
  motion.grow(bar, 20, 60);
  motion.flash(node());
  motion.pop(node());
  motion.pulse(node());
  motion.flip(motion.capture([node()]));
  motion.follow(node(), { rotateX: 3 });
  return { counter, bar };
}

const animations = (fake) => fake.calls.filter((call) => ["from", "to", "fromTo", "flip", "batch"].includes(call.kind));

for (const [label, options] of [["con «reducir movimiento»", { reduce: true }], ["con la pestaña oculta", { hidden: true }]]) {
  test(`${label} la capa no crea ninguna animación y deja el estado final`, async () => {
    const { motion, fake } = await layer(options);
    assert.equal(motion.active(), false);
    const { counter, bar } = exercise(motion);
    assert.deepEqual(animations(fake), []);
    assert.equal(counter.textContent, "12");
    assert.equal(bar.style.width, "60%");
  });
}

test("sin GSAP cargado la vista funciona igual, sin animar", async () => {
  const { motion } = await loadScripts(["motion.js"], ["motion"], { document: { hidden: false, documentElement: {}, addEventListener() {} },
    matchMedia: () => ({ matches: false }), getComputedStyle: () => ({ getPropertyValue: () => "" }) });
  assert.equal(motion.active(), false);
  const counter = node();
  motion.count(counter, 1, 4);
  assert.equal(counter.textContent, "4");
});

test("con movimiento, cada animación toma su duración y su curva de los tokens y registra los plugins una vez", async () => {
  const { motion, fake } = await layer();
  exercise(motion);
  assert.equal(fake.calls.filter((call) => call.kind === "register").length, 1);
  const enter = fake.calls.find((call) => call.kind === "from");
  assert.equal(enter.args[1].duration, 0.32);
  assert.equal(enter.args[1].ease, "power3.out");
  assert.equal(enter.args[1].stagger, 0.04);
  const count = fake.calls.find((call) => call.kind === "to" && call.args[0].current === 10);
  assert.equal(count.args[1].current, 12, "el contador sube desde 10, no desde 0");
  assert.equal(count.args[1].duration, 0.64);
  assert.ok(animations(fake).length >= 8);
});

test("latir dos veces el mismo nodo no duplica el latido, y parar lo quita", async () => {
  const { motion, fake } = await layer();
  const target = node();
  motion.pulse(target);
  motion.pulse(target);
  assert.equal(animations(fake).length, 1);
  motion.stop(target);
  motion.pulse(target);
  assert.equal(animations(fake).length, 2);
});

test("ocultar la pestaña pausa lo que corre y volver la reanuda", async () => {
  const { fake, document, listeners } = await layer();
  document.hidden = true;
  listeners.visibilitychange();
  assert.equal(fake.gsap.globalTimeline.paused, true);
  document.hidden = false;
  listeners.visibilitychange();
  assert.equal(fake.gsap.globalTimeline.paused, false);
});

test("ninguna vista importa ni llama a GSAP fuera de motion.js", async () => {
  const directory = new URL("../assets/view/js/", import.meta.url);
  const files = (await readdir(directory, { recursive: true })).filter((name) => name.endsWith(".js") && !name.endsWith("motion.js"));
  for (const name of files) {
    assert.doesNotMatch(await readFile(new URL(name.replaceAll("\\", "/"), directory), "utf8"), /\bgsap\b|\bFlip\.|\bScrollTrigger\b/i, name);
  }
});
