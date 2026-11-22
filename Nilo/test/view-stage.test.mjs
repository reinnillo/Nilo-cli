import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { readFile } from "node:fs/promises";
import { UI_SCENE, renderShell } from "#view/bundle";
import { SECURITY_HEADERS, viewHandler } from "#view/server";
import { loadScripts } from "./support/browser.mjs";

/**
 * El escenario 3D (R1, 22.4.0): crea, actualiza, presupuesta y libera con un
 * renderizador falso; la vista lo monta y lo libera según lo que queda en la
 * página, sin fugas, y lo sirve desde su origen con el CSP intacto.
 */

const { BUDGET, CONTEXT_GRACE_MS, adjustBudget, createStage, orbitPosition } = await import("../assets/view/scene/stage.js");

class FakeTarget {
  constructor() { this.handlers = new Map(); }
  addEventListener(type, handler) { (this.handlers.get(type) ?? this.handlers.set(type, new Set()).get(type)).add(handler); }
  removeEventListener(type, handler) { this.handlers.get(type)?.delete(handler); }
  fire(type, event = {}) { for (const handler of this.handlers.get(type) ?? []) handler({ preventDefault() {}, ...event }); }
  get listening() { return [...this.handlers.values()].reduce((sum, set) => sum + set.size, 0); }
}

class FakeNode extends FakeTarget {
  constructor(tag = "div") { super(); this.tag = tag; this.attributes = {}; this.children = []; this.parent = null; this.textContent = ""; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  append(...nodes) { for (const node of nodes) { node.parent = this; this.children.push(node); } }
  remove() { if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1); this.parent = null; }
  getBoundingClientRect() { return { left: 0, top: 0, width: 400, height: 200 }; }
}

/** Three falso: lo justo que usa el escenario, contando lo que se crea y se libera. */
function fakeThree() {
  const counts = { renderers: 0, disposed: 0, renders: 0, geometries: 0 };
  class WebGLRenderer {
    constructor() { counts.renderers += 1; this.domElement = new FakeNode("canvas"); this.pixelRatio = null; }
    setPixelRatio(value) { this.pixelRatio = value; }
    setSize(width, height) { this.size = [width, height]; }
    render() { counts.renders += 1; }
    dispose() { counts.disposed += 1; }
  }
  class Scene { constructor() { this.children = []; } add(node) { this.children.push(node); } remove(node) { this.children = this.children.filter((child) => child !== node); } }
  class PerspectiveCamera { constructor() { this.position = { set: (...xyz) => { this.at = xyz; } }; } lookAt() {} updateProjectionMatrix() {} }
  class Raycaster { setFromCamera(pointer) { this.pointer = pointer; } intersectObjects() { return [{ object: "nodo", instanceId: 0 }]; } }
  class Vector2 { constructor(x, y) { this.x = x; this.y = y; } }
  return { counts, THREE: { WebGLRenderer, Scene, PerspectiveCamera, Raycaster, Vector2 } };
}

/** El navegador falso: cuadros a mano, documento con visibilidad y temporizadores. */
function fakeEnv() {
  const document = Object.assign(new FakeTarget(), { hidden: false, createElement: (tag) => new FakeNode(tag) });
  const frames = new Map();
  const timers = new Map();
  let id = 0;
  return Object.assign(new FakeTarget(), {
    document, frames, timers, devicePixelRatio: 3,
    requestAnimationFrame: (callback) => { frames.set(++id, callback); return id; },
    cancelAnimationFrame: (handle) => frames.delete(handle),
    setTimeout: (callback) => { timers.set(++id, callback); return id; },
    clearTimeout: (handle) => timers.delete(handle),
    /** Corre los cuadros pendientes a `time` ms. */
    step(time) { const pending = [...frames]; frames.clear(); for (const [, callback] of pending) callback(time); },
  });
}

function fakeScene() {
  const calls = { updates: [], disposed: 0, ticks: 0 };
  const build = (_three, data) => {
    calls.built = data;
    return { group: { name: "grupo" }, update: (next) => calls.updates.push(next), tick: () => { calls.ticks += 1; }, dispose: () => { calls.disposed += 1; },
      items: () => [{ label: "U-1", href: "#/trabajo?unit=U-1" }, { label: "U-2", href: "#/trabajo?unit=U-2" }], focus() {}, pick: () => ({ href: "#/trabajo?unit=U-1" }) };
  };
  return { calls, build };
}

function stageWith(options = {}) {
  const { counts, THREE } = fakeThree();
  const env = fakeEnv();
  const host = Object.assign(new FakeNode(), { clientWidth: 400, clientHeight: 200 });
  const scene = fakeScene();
  const picks = [];
  const lost = [];
  const stage = createStage(host, { THREE, scene: scene.build, data: { view: 1 }, env, onPick: (item) => picks.push(item), onLost: (why) => lost.push(why), ...options });
  return { stage, counts, env, host, scene, picks, lost };
}

test("el escenario crea su lienzo con la densidad de píxeles del presupuesto, se actualiza por datos y lo libera todo", () => {
  const { stage, counts, env, host, scene } = stageWith();
  assert.equal(counts.renderers, 1);
  assert.equal(stage.quality().pixelRatio, BUDGET.maxPixelRatio, "un monitor de densidad 3 se pinta a 2");
  assert.equal(host.children[0], stage.canvas);
  assert.equal(stage.canvas.tabIndex, 0, "se alcanza con el teclado");
  env.step(16);
  assert.ok(counts.renders >= 1 && scene.calls.ticks >= 1, "el bucle pinta y anima");
  stage.update({ view: 2 });
  assert.deepEqual(scene.calls.updates, [{ view: 2 }]);
  stage.dispose();
  assert.equal(counts.disposed, 1);
  assert.equal(scene.calls.disposed, 1);
  assert.equal(host.children.length, 0, "el lienzo y su estado salen de la página");
  assert.equal(stage.canvas.listening, 0, "sin escuchas en el lienzo");
  assert.equal(env.document.listening, 0, "sin escuchas en el documento");
  assert.equal(env.listening, 0, "sin escuchas en la ventana");
  assert.equal(env.frames.size, 0, "sin cuadros pendientes");
});

test("la pestaña oculta pausa el bucle y al volver sigue", () => {
  const { stage, env } = stageWith();
  env.document.hidden = true;
  env.document.fire("visibilitychange");
  assert.equal(env.frames.size, 0);
  env.document.hidden = false;
  env.document.fire("visibilitychange");
  assert.equal(env.frames.size, 1);
  stage.dispose();
});

test("con «reducir movimiento» no hay bucle: un cuadro estático cuando algo cambia", () => {
  const { stage, env, counts, scene } = stageWith({ reduced: true });
  env.step(16);
  assert.equal(counts.renders, 1);
  assert.equal(env.frames.size, 0, "no pide el siguiente cuadro");
  assert.equal(scene.calls.ticks, 0, "nada se anima");
  stage.update({ view: 3 });
  env.step(32);
  assert.equal(counts.renders, 2);
  stage.dispose();
});

test("si el contexto WebGL se pierde y vuelve, sigue; si no vuelve, la vista vuelve a 2D", () => {
  const first = stageWith();
  first.stage.canvas.fire("webglcontextlost");
  assert.equal(first.env.frames.size, 0, "deja de pintar");
  first.stage.canvas.fire("webglcontextrestored");
  assert.equal(first.env.timers.size, 0);
  assert.equal(first.lost.length, 0);
  first.stage.dispose();
  const second = stageWith();
  second.stage.canvas.fire("webglcontextlost");
  for (const [, callback] of second.env.timers) callback();
  assert.deepEqual(second.lost, ["context"], `tras ${CONTEXT_GRACE_MS} ms sin contexto`);
  second.stage.dispose();
});

test("el teclado recorre los elementos y abre el elegido; un clic sin arrastre también", () => {
  const { stage, picks } = stageWith();
  stage.canvas.fire("keydown", { key: "n" });
  stage.canvas.fire("keydown", { key: "n" });
  stage.canvas.fire("keydown", { key: "Enter" });
  assert.deepEqual(picks.map((item) => item.href), ["#/trabajo?unit=U-2"]);
  stage.canvas.fire("pointerdown", { clientX: 10, clientY: 10 });
  stage.canvas.fire("pointerup", { clientX: 10, clientY: 10 });
  assert.equal(picks.length, 2);
  stage.canvas.fire("pointerdown", { clientX: 10, clientY: 10 });
  stage.canvas.fire("pointermove", { clientX: 80, clientY: 10 });
  stage.canvas.fire("pointerup", { clientX: 80, clientY: 10 });
  assert.equal(picks.length, 2, "arrastrar gira, no abre");
  stage.dispose();
});

test("el presupuesto baja primero la densidad de píxeles y sólo después los cuadros por segundo", () => {
  let quality = { pixelRatio: 2, targetFps: 60 };
  const steps = [];
  for (let sample = 0; sample < 4; sample += 1) { quality = adjustBudget(quality, 20); steps.push({ ...quality }); }
  assert.deepEqual(steps, [{ pixelRatio: 1.5, targetFps: 60 }, { pixelRatio: 1, targetFps: 60 }, { pixelRatio: 1, targetFps: 30 }, { pixelRatio: 1, targetFps: 30 }]);
  assert.deepEqual(adjustBudget({ pixelRatio: 2, targetFps: 60 }, 58), { pixelRatio: 2, targetFps: 60 }, "a buen ritmo no cambia nada");
  // Y el escenario lo aplica mientras pinta: cuadros de 50 ms bajan la densidad.
  const { stage, env } = stageWith();
  let time = 0;
  for (let frame = 0; frame <= BUDGET.sampleFrames + 1; frame += 1) env.step((time += 50));
  assert.equal(stage.quality().pixelRatio, BUDGET.maxPixelRatio - BUDGET.pixelStep);
  stage.dispose();
});

test("la órbita de la cámara gira alrededor del objetivo a su distancia", () => {
  const [x, y, z] = orbitPosition({ theta: 0, phi: Math.PI / 2, radius: 10, target: [1, 2, 3] });
  assert.deepEqual([x, y, z].map((value) => Math.round(value * 1000) / 1000), [1, 2, 13]);
});

/** La vista con el controlador cargado y un cargador de escenas falso. */
async function controller({ live = true, webgl = true, reduced = false, chosen = null } = {}) {
  const stored = new Map(chosen ? [["dimension", chosen]] : []);
  const { scene3d } = await loadScripts(["format.js", "scene3d.js"], ["scene3d"], {
    getComputedStyle: () => ({ getPropertyValue: () => "#123456" }),
    memory: { get: (key) => stored.get(key) ?? null, set: (key, value) => stored.set(key, value) },
    matchMedia: (query) => ({ matches: reduced && query.includes("reduced-motion") }),
    icon: () => "",
    esc: (text) => String(text),
    document: { documentElement: {}, createElement: () => ({ getContext: () => (webgl ? {} : null) }) },
    location: { hash: "" },
  });
  const stages = [];
  const loads = { count: 0 };
  scene3d.useLoader(async () => (loads.count += 1, {
    sections: () => ["work"],
    open: (_host, kind, data) => {
      const stage = { kind, data, updates: 0, disposed: false, update() { this.updates += 1; }, dispose() { this.disposed = true; } };
      stages.push(stage);
      return stage;
    },
  }));
  return { scene3d, stages, stored, loads, source: { live } };
}

const container = (stage = "constellation") => ({ isConnected: true, dataset: { stage }, querySelector: () => null });
const page = (...containers) => ({ querySelectorAll: () => containers });

test("sin WebGL, en la copia exportada o con «reducir movimiento» sin elegir 3D, la vista se queda en 2D", async () => {
  assert.equal((await controller({ webgl: false })).scene3d.unavailable({ live: true }), "webgl");
  assert.equal((await controller()).scene3d.unavailable({ live: false }), "copy");
  assert.equal((await controller({ reduced: true })).scene3d.enabled({ live: true }), false);
  assert.equal((await controller({ reduced: true, chosen: "3d" })).scene3d.enabled({ live: true }), true, "elegido a mano: cuadro estático");
  const { scene3d, stages, source } = await controller({ webgl: false });
  await scene3d.sync(page(container()), { source, view: { section_hash: {} }, repaint() {} });
  assert.equal(stages.length, 0, "no se carga nada");
});

test("cada escena se actualiza sólo cuando cambia la huella de sus secciones", async () => {
  const { scene3d, stages, source } = await controller();
  const node = container();
  const ctx = (work, flow) => ({ source, view: { section_hash: { work, flow } }, repaint() {} });
  await scene3d.sync(page(node), ctx("a", "x"));
  await scene3d.sync(page(node), ctx("a", "y"));
  assert.equal(stages[0].updates, 0, "cambió una sección que la escena no usa");
  await scene3d.sync(page(node), ctx("b", "y"));
  assert.equal(stages[0].updates, 1);
});

test("50 cambios de ruta no dejan ningún escenario vivo", async () => {
  const { scene3d, stages, source } = await controller();
  const ctx = { source, view: { section_hash: { work: "a" } }, repaint() {} };
  let previous = null;
  for (let change = 0; change < 50; change += 1) {
    if (previous) previous.isConnected = false;
    previous = container(change % 2 ? "orbits" : "constellation");
    await scene3d.sync(page(previous), ctx);
    assert.equal(scene3d.size, 1, `cambio ${change}`);
  }
  previous.isConnected = false;
  await scene3d.sync(page(), ctx);
  assert.equal(scene3d.size, 0);
  assert.equal(stages.length, 50);
  assert.ok(stages.every((stage) => stage.disposed), "cada escenario se liberó");
});

test("el conmutador 2D/3D se recuerda y apagarlo libera lo montado", async () => {
  const { scene3d, stages, stored, source } = await controller();
  const node = container();
  await scene3d.sync(page(node), { source, view: { section_hash: {} }, repaint() {} });
  assert.equal(scene3d.toggle(source), "2d");
  assert.equal(stored.get("dimension"), "2d");
  await scene3d.sync(page(node), { source, view: { section_hash: {} }, repaint() {} });
  assert.equal(scene3d.size, 0);
  assert.ok(stages[0].disposed);
});

test("la vista sirve los módulos de las escenas y Three desde su origen, con el CSP sin cambios", async (t) => {
  const { handler, listening } = viewHandler(tmpdir());
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  listening("127.0.0.1", port);
  for (const name of UI_SCENE) {
    const response = await fetch(`http://127.0.0.1:${port}/scene/${name}`);
    assert.equal(response.status, 200, name);
    assert.match(response.headers.get("content-type"), /^text\/javascript/);
    assert.equal(await response.text(), await readFile(new URL(`../assets/view/scene/${name}`, import.meta.url), "utf8"));
  }
  for (const path of ["/scene/../js/main.js", "/scene/otro.js", "/scene/"]) assert.equal((await fetch(`http://127.0.0.1:${port}${path}`)).status, 404, path);
  const three = await fetch(`http://127.0.0.1:${port}/vendor/three.module.js`);
  assert.equal(three.status, 200);
  assert.ok((await three.text()).includes("from './three.core.js'"), "su import relativo se resuelve en /vendor/");
  assert.equal(SECURITY_HEADERS["Content-Security-Policy"].includes("script-src 'self';"), true, "el CSP no cambia");
  assert.doesNotMatch(renderShell({ title: "x" }), /three|scene\//, "la página no carga Three por sí sola");
});

test("con el conmutador en 2D no se descarga Three y la vista dice en qué dimensión está o por qué va en 2D", async () => {
  const { scene3d, loads, source } = await controller({ chosen: "2d" });
  await scene3d.sync(page(container(), container("orbits")), { source, view: { section_hash: {} }, repaint() {} });
  assert.equal(loads.count, 0, "en 2D no se pide /scene/index.js ni Three");
  assert.match(scene3d.switcher(source), /data-action="dimension" aria-pressed="false"/);
  scene3d.toggle(source);
  assert.match(scene3d.switcher(source), /aria-pressed="true"/);
  await scene3d.sync(page(container()), { source, view: { section_hash: {} }, repaint() {} });
  assert.equal(loads.count, 1, "al pasar a 3D se carga una vez");
  const copy = await controller();
  assert.match(copy.scene3d.switcher({ live: false }), /copia va en 2D/, "la copia exportada lo dice");
  assert.doesNotMatch(copy.scene3d.switcher({ live: false }), /data-action/, "y no ofrece un 3D que no lleva");
  assert.match((await controller({ webgl: false })).scene3d.switcher({ live: true }), /WebGL/);
});

test("cada escena enlaza su equivalente 2D en la misma vista", async () => {
  const { scene3d } = await controller();
  const html = scene3d.card({ kind: "orbits", title: "Órbitas", hint: "", section: "agents", twin: "agents-live", twinLabel: "Ver en 2D" });
  assert.match(html, /data-action="see-2d" data-twin="agents-live"/);
  const views = await Promise.all(["work.js", "agents.js"].map((name) => readFile(new URL(`../assets/view/js/views/${name}`, import.meta.url), "utf8")));
  for (const twin of ["work-tree", "run-machine", "agents-live"]) {
    assert.ok(views.some((code) => code.includes(`twin: "${twin}"`)), `${twin}: una escena lo enlaza`);
    assert.ok(views.some((code) => code.includes(`data-twin="${twin}"`)), `${twin}: existe en 2D`);
  }
});

test("la rueda sólo acerca con la escena enfocada o con Ctrl: si no, desplaza la página", () => {
  const { stage, env } = stageWith();
  let prevented = 0;
  const wheel = (extra = {}) => stage.canvas.fire("wheel", { deltaY: 100, preventDefault: () => { prevented += 1; }, ...extra });
  wheel();
  assert.equal(prevented, 0, "sin foco, la página se desplaza");
  wheel({ ctrlKey: true });
  assert.equal(prevented, 1);
  env.document.activeElement = stage.canvas;
  wheel();
  assert.equal(prevented, 2);
  stage.dispose();
});
