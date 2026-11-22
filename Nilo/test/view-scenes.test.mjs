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
const format = await loadScripts(["format.js"], ["toneOfUnit", "meta", "UNIT_STATUS"]);
/** El `look` que construye la página, con las tablas de `format.js`. */
export const look = { colors: COLORS, unitTone: format.toneOfUnit, unitLabel: (status) => format.meta(format.UNIT_STATUS, status).label };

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
