import test from "node:test";
import assert from "node:assert/strict";
import { UNIT_STATUSES } from "#work/unit-states";
import { loadScripts } from "./support/browser.mjs";

/**
 * Las escenas 3D (22.4.0), por familia de entradas: su disposición sale del
 * modelo de la vista con los tonos de la vista 2D, y su grafo de escena se
 * construye con el Three que viaja en el paquete.
 */

const THREE = await import("../assets/view/vendor/three.module.js");
const layouts = await import("../assets/view/scene/layouts.js");
const { SCENES } = await import("../assets/view/scene/scenes.js");

const COLORS = { ready: "#64748b", active: "#2f6fe0", waiting: "#b26a00", blocked: "#c2321f", done: "#1d7f4e", muted: "#8a93a0", accent: "#3a5bd9" };
const format = await loadScripts(["format.js"], ["toneOfUnit", "meta", "UNIT_STATUS", "EXTERNAL_RUN_STATUS", "roleLabel"]);
/** El `look` que construye la página, con las tablas de `format.js`. */
export const look = { colors: COLORS, unitTone: format.toneOfUnit, unitLabel: (status) => format.meta(format.UNIT_STATUS, status).label,
  externalTone: (status) => format.meta(format.EXTERNAL_RUN_STATUS, status).tone, externalLabel: (status) => format.meta(format.EXTERNAL_RUN_STATUS, status).label,
  roleLabel: format.roleLabel };

const unit = (ref, status, extra = {}) => ({ ref, id: ref, title: `unit ${ref}`, status, depends_on: [], code_run: null, ...extra });
const block = (initiative, id, units) => ({ id, ref: `${initiative}/${id}`, title: id, status: "IN_PROGRESS", progress: {}, units });
const initiative = (id, phases) => ({ id, title: id, status: "IN_PROGRESS", progress: {}, phases });
const phase = (id, blocks, status = "IN_PROGRESS") => ({ id, kind: "development", title: id, status, progress: {}, blocks });

/** Un modelo con una unit por estado en la initiative A y una arista de B que espera a A sin terminar. */
function workView() {
  const units = UNIT_STATUSES.map((status, index) => unit(`A-${index}`, status));
  const waiting = unit("B-0", "READY", { depends_on: ["A-0"] });
  return {
    section_hash: { work: "w1" },
    work: {
      initiatives: [initiative("A", [phase("P1", [block("A", "K1", units)])]), initiative("B", [phase("P1", [block("B", "K1", [waiting])])])],
      edges: [{ from: "B-0", to: "A-0", cross: true }, { from: "A-1", to: "A-5", cross: false }],
      run_machine: { states: [], transitions: {} },
    },
  };
}

test("constelación: cada unit brilla con el tono de su estado y la arista que cruza initiatives va aparte", () => {
  const layout = layouts.constellation({ view: workView(), look });
  const units = layout.nodes.filter((node) => node.shape === "unit");
  assert.equal(units.length, UNIT_STATUSES.length + 1);
  for (const status of UNIT_STATUSES) {
    const node = units.find((entry) => entry.status === status);
    const tone = format.toneOfUnit(status);
    assert.equal(node.tone, tone, status);
    assert.equal(node.glow, layouts.TONE_GLOW[tone], status);
    assert.equal(node.pulse, tone === "active", `${status}: sólo lo que está en curso late`);
    assert.ok(node.label.includes(format.meta(format.UNIT_STATUS, status).label), "su etiqueta dice el estado como en 2D");
  }
  const blocked = units.find((entry) => entry.status === "BLOCKED");
  const done = units.find((entry) => entry.status === "DONE");
  assert.ok(blocked.glow > done.glow, "lo bloqueado brilla más que lo cerrado");
  assert.deepEqual(layout.links.filter((link) => link.kind === "cross").map((link) => link.edge), ["B-0→A-0"]);
  assert.deepEqual(layout.links.filter((link) => link.kind === "depends").map((link) => link.edge), ["A-1→A-5"]);
  assert.ok(units.every((node) => node.href === `#/trabajo?unit=${encodeURIComponent(node.id.slice(5))}`), "elegir una abre su detalle de Trabajo");
  const [a, b] = layout.nodes.filter((node) => node.shape === "initiative");
  assert.notDeepEqual(a.position, b.position, "cada initiative en su columna");
});

test("constelación en Three: una malla instanciada por forma, el color de cada estado y su detalle al elegirla o recorrerla con el teclado", () => {
  const scene = SCENES.constellation.build(THREE, { view: workView(), look });
  const meshes = scene.pickables();
  const units = meshes.find((mesh) => mesh.count === UNIT_STATUSES.length + 1);
  assert.ok(units instanceof THREE.InstancedMesh, "las units van instanciadas");
  const color = new THREE.Color();
  units.getColorAt(UNIT_STATUSES.indexOf("BLOCKED"), color);
  assert.ok(color.r > color.b, "la bloqueada se pinta con el rojo de bloqueado");
  const picked = scene.pick({ object: units, instanceId: UNIT_STATUSES.indexOf("DONE") });
  assert.equal(picked.href, `#/trabajo?unit=A-${UNIT_STATUSES.indexOf("DONE")}`);
  const items = scene.items();
  assert.equal(items.length, UNIT_STATUSES.length + 1, "el teclado recorre todas las units");
  scene.focus(0);
  scene.tick(0.3);
  const crossing = scene.group.children.find((child) => child.isLineSegments && child.material.isLineDashedMaterial);
  assert.ok(crossing, "la arista que hace esperar a otra initiative va discontinua");
  scene.update({ view: workView(), look });
  scene.dispose();
  assert.equal(scene.group.children.length, 0, "liberada, no queda nada en el grupo");
});

/** El modelo con su flujo: las fases de cada initiative y el punto activo en `current`. */
function flowView(current) {
  const view = workView();
  view.work.initiatives[0].phases.push(phase("P2", [block("A", "K2", [unit("A-9", "IN_PROGRESS")])]));
  view.flow = { initiatives: view.work.initiatives.map(({ id, title, status, phases }) => ({ id, title, status,
    phases: phases.map(({ id: phaseId, kind, title: phaseTitle, status: phaseStatus }) => ({ id: phaseId, kind, title: phaseTitle, status: phaseStatus })) })), current };
  view.section_hash = { work: "w1", flow: JSON.stringify(current) };
  return view;
}

test("río: cada fase es un tramo, lo que está en curso avanza, lo bloqueado se queda quieto y lo cerrado llega", () => {
  const layout = layouts.river({ view: flowView({ initiative: "A", phase: "P1" }), look });
  assert.equal(layout.nodes.filter((node) => node.shape === "segment").length, 3, "A tiene dos fases y B una");
  const particles = new Map(layout.nodes.filter((node) => node.shape === "particle").map((node) => [node.status, node]));
  assert.ok(particles.get("IN_PROGRESS").motion, "en curso avanza");
  assert.equal(particles.get("BLOCKED").motion, null, "bloqueada, quieta");
  assert.equal(particles.get("DONE").motion, null);
  assert.ok(particles.get("DONE").position[0] > particles.get("READY").position[0], "lo cerrado va al final del tramo y lo listo al principio");
});

test("río: cambiar la fase activa mueve la luz en el siguiente aviso", () => {
  const scene = SCENES.river.build(THREE, { view: flowView({ initiative: "A", phase: "P1" }), look });
  const lightAt = () => scene.group.children.find((child) => child.isPointLight)?.position.x;
  const first = lightAt();
  assert.equal(scene.layout().nodes.filter((node) => node.shape === "beacon").length, 1, "un solo punto activo");
  scene.update({ view: flowView({ initiative: "A", phase: "P2" }), look });
  assert.ok(lightAt() > first, "la luz pasa al tramo de la fase siguiente");
  scene.update({ view: flowView(null), look });
  assert.equal(lightAt(), undefined, "sin punto activo no hay luz");
  scene.tick(1.5);
  scene.dispose();
});

/** Agentes: uno vivo y otro caído en la sesión; de otro proveedor, uno corriendo, uno cortado sin leer y uno ya entregado. */
function agentsView({ live = true, paused = [] } = {}) {
  return {
    section_hash: { agents: String(live), usage: "u" },
    agents: {
      providers: ["codex", "claude", "gemini"],
      live: [...(live ? [{ agent_id: "a1", role: "developer" }] : []), { agent_id: "a2", role: "auditor", stale: true }],
      external_runs: [
        { run: "r1", provider: "codex", status: "RUNNING", unit: "U-1" },
        { run: "r2", provider: "gemini", status: "INTERRUPTED", delivered: false },
        { run: "r3", provider: "claude", status: "COMPLETED", delivered: true },
      ],
    },
    usage: { totals: { by_role: { developer: { total: 1_000_000 }, auditor: { total: 10 } }, by_provider: { codex: { total: 20 } } }, pauses: paused.map((provider) => ({ provider })) },
  };
}

test("órbitas: un núcleo por proveedor del catálogo y la sesión; lo vivo orbita a la velocidad de su consumo y lo caído se apaga", () => {
  const layout = layouts.orbits({ view: agentsView({ paused: ["gemini"] }), look });
  const nuclei = layout.nodes.filter((node) => node.shape === "nucleus");
  assert.deepEqual(nuclei.map((node) => node.id), ["nucleus:sesión", "nucleus:codex", "nucleus:claude", "nucleus:gemini"]);
  assert.equal(nuclei.find((node) => node.id === "nucleus:gemini").lit, false, "un proveedor en pausa se apaga");
  const satellites = new Map(layout.nodes.filter((node) => node.shape === "satellite").map((node) => [node.id, node]));
  assert.deepEqual([...satellites.keys()].sort(), ["agent:a1", "agent:a2", "run:r1", "run:r2"], "lo ya entregado no orbita");
  assert.equal(satellites.get("agent:a2").lit, false, "el subagente caído se apaga");
  assert.equal(satellites.get("agent:a2").orbit, null, "y se detiene");
  assert.equal(satellites.get("run:r2").lit, false, "el run cortado sin leer se apaga");
  assert.ok(satellites.get("agent:a1").orbit.speed > satellites.get("run:r1").orbit.speed, "quien más consume gira más rápido");
  assert.equal(satellites.get("run:r1").href, "#/trabajo?unit=U-1");
});

test("órbitas: un agente que se detiene sale de la órbita en el siguiente aviso", () => {
  const scene = SCENES.orbits.build(THREE, { view: agentsView(), look });
  const ids = () => scene.layout().nodes.filter((node) => node.shape === "satellite").map((node) => node.id);
  assert.ok(ids().includes("agent:a1"));
  scene.tick(2);
  scene.update({ view: agentsView({ live: false }), look });
  assert.ok(!ids().includes("agent:a1"));
  assert.ok(scene.items().some((item) => item.id === "agent:a2"), "el caído sigue a la vista, apagado");
  scene.dispose();
});

const { CODE_RUN_STATES, LEGAL_TRANSITIONS } = await import("#execution/code-run");
const { PULSE_STEP_SECONDS } = await import("../assets/view/scene/scenes.js");
const runLook = await loadScripts(["format.js"], ["meta", "RUN_STATE"]);
const cycleLook = { ...look, runTone: (state) => runLook.meta(runLook.RUN_STATE, state).tone, runLabel: (state) => runLook.meta(runLook.RUN_STATE, state).label };

/** Una unit con su run en `state` y dos rondas guardadas: la auditoría devuelve y la segunda pasa. */
function cycleView(state) {
  const transitions = [
    { from: null, to: "PENDING", event: "create" }, { from: "PENDING", to: "DEVELOPING", event: "claim" }, { from: "DEVELOPING", to: "AUDITING", event: "deliver" },
    { from: "AUDITING", to: "DEVELOPING", event: "reject" }, { from: "DEVELOPING", to: "AUDITING", event: "deliver" }, { from: "AUDITING", to: state, event: "judge" },
  ];
  const view = workView();
  view.work.run_machine = { states: CODE_RUN_STATES, transitions: LEGAL_TRANSITIONS };
  view.work.initiatives[0].phases[0].blocks[0].units[0].code_run = { state, round: 2, max_rounds: 3, transitions };
  return view;
}

test("ciclo de código: un run en cada estado late en el suyo y el pulso recorre sus transiciones guardadas ronda por ronda", () => {
  for (const state of CODE_RUN_STATES) {
    const layout = layouts.cycle({ view: cycleView(state), unit: "A-0", look: cycleLook });
    assert.deepEqual(layout.nodes.filter((node) => node.pulse).map((node) => node.id), [`state:${state}`], state);
    assert.equal(layout.nodes.length, CODE_RUN_STATES.length, "cada estado del modelo, ninguno inventado");
    assert.equal(layout.links.length, Object.values(LEGAL_TRANSITIONS).flat().length, "cada transición legal");
    assert.deepEqual(layout.pulse.steps.map((step) => [step.from, step.to]), [["PENDING", "DEVELOPING"], ["DEVELOPING", "AUDITING"], ["AUDITING", "DEVELOPING"],
      ["DEVELOPING", "AUDITING"], ["AUDITING", state]], `${state}: el recorrido coincide con lo guardado`);
    assert.deepEqual(layout.pulse.steps.map((step) => step.round), [1, 1, 2, 2, state === "DEVELOPING" ? 3 : 2], "cada vuelta a desarrollar abre una ronda");
  }
  assert.equal(layouts.cycle({ view: workView(), unit: "A-0", look: cycleLook }).pulse, null, "sin run no hay pulso");
});

test("ciclo de código en Three: el pulso pasa por cada transición en su orden", () => {
  const scene = SCENES.cycle.build(THREE, { view: cycleView("COMPLETED"), unit: "A-0", look: cycleLook });
  const steps = scene.layout().pulse.steps;
  const rounded = (values) => values.map((value) => Math.round(value * 1000) / 1000 + 0);
  steps.forEach((step, index) => {
    scene.tick((index + 0.5) * PULSE_STEP_SECONDS);
    const middle = step.path[0].map((value, axis) => (value + step.path[1][axis]) / 2);
    assert.deepEqual(rounded(scene.pulseMesh().position.toArray()), rounded(middle), `paso ${index}: a medio camino de ${step.from} a ${step.to}`);
  });
  assert.equal(scene.items().length, CODE_RUN_STATES.length, "el teclado recorre los estados");
  scene.dispose();
});

const { BUDGET } = await import("../assets/view/scene/stage.js");

test("presupuesto: 500 units sintéticas caben en una sola malla instanciada y se construyen sin pasarse", () => {
  const units = Array.from({ length: 500 }, (_, index) => unit(`S-${index}`, UNIT_STATUSES[index % UNIT_STATUSES.length]));
  const blocks = Array.from({ length: 10 }, (_, index) => block("S", `K${index}`, units.slice(index * 50, index * 50 + 50)));
  const view = { section_hash: {}, work: { initiatives: [initiative("S", [phase("P1", blocks.slice(0, 5)), phase("P2", blocks.slice(5))])],
    edges: units.slice(1, 200).map((entry, index) => ({ from: entry.ref, to: units[index].ref, cross: false })), run_machine: { states: [], transitions: {} } } };
  const started = performance.now();
  const scene = SCENES.constellation.build(THREE, { view, look });
  const elapsed = performance.now() - started;
  const meshes = scene.pickables();
  assert.ok(meshes.length <= 4, `una malla por forma, no una por unit: ${meshes.length}`);
  assert.equal(meshes.find((mesh) => mesh.count === 500)?.count, 500, "las 500 en una sola malla");
  assert.ok(meshes.every((mesh) => mesh.count <= BUDGET.maxInstances), "ninguna pasa el tope de instancias");
  assert.ok(scene.group.children.length < 16, `pocas piezas que dibujar: ${scene.group.children.length}`);
  assert.ok(elapsed < 1000, `se construye en ${Math.round(elapsed)} ms`);
  const tickStart = performance.now();
  for (let frame = 0; frame < 60; frame += 1) scene.tick(frame / 60);
  const perFrame = (performance.now() - tickStart) / 60;
  assert.ok(perFrame < 1000 / BUDGET.fps, `animar un cuadro cuesta ${perFrame.toFixed(2)} ms, dentro de los ${(1000 / BUDGET.fps).toFixed(1)} de 60 fps`);
  scene.dispose();
});

const { framing } = await import("../assets/view/scene/scenes.js");

test("la cámara encuadra lo que hay: una escena pequeña de cerca y una grande entera, con las órbitas dentro", () => {
  const small = framing({ nodes: [{ position: [0, 0, 0] }, { position: [2, 0, 0] }] });
  const large = framing({ nodes: [{ position: [-40, 0, 0] }, { position: [40, 0, 0] }] });
  assert.deepEqual(small.target, [1, 0, 0]);
  assert.ok(small.radius < large.radius && large.radius >= 40 * 2, `${small.radius} / ${large.radius}`);
  const orbiting = framing({ nodes: [{ position: [0, 0, 0] }, { position: [9, 0, 0], orbit: { center: [0, 0, 0], radius: 9 } }] });
  assert.ok(orbiting.radius >= 10 * 2, "la órbita entera cabe");
});
