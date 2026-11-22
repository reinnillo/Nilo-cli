// Las escenas 3D de la vista (22.4.0). Cada una declara de qué secciones del modelo sale y qué disposición usa
// (`layouts.js`); un solo constructor pasa cualquier disposición a Three: una malla instanciada por forma, los enlaces
// como segmentos y las animaciones que la disposición pide. Al actualizarse, la escena libera lo anterior y se
// reconstruye sobre el mismo grupo, con la cámara donde estaba.

import { disposeGroup, BUDGET } from "./stage.js";
import { constellation, cycle, orbits, river } from "./layouts.js";

/** La geometría de cada forma, con su tamaño base. */
const SHAPES = Object.freeze({
  initiative: (THREE) => new THREE.IcosahedronGeometry(1.4, 0),
  phase: (THREE) => new THREE.TorusGeometry(2, 0.12, 8, 32).rotateX(Math.PI / 2),
  block: (THREE) => new THREE.BoxGeometry(0.9, 0.9, 0.9),
  unit: (THREE) => new THREE.SphereGeometry(0.38, 12, 8),
  segment: (THREE) => new THREE.BoxGeometry(1, 1, 1),
  particle: (THREE) => new THREE.SphereGeometry(0.24, 10, 6),
  beacon: (THREE) => new THREE.SphereGeometry(0.7, 16, 12),
  nucleus: (THREE) => new THREE.IcosahedronGeometry(1.8, 1),
  satellite: (THREE) => new THREE.SphereGeometry(0.42, 12, 8),
  state: (THREE) => new THREE.CapsuleGeometry(0.9, 2.4, 4, 12).rotateZ(Math.PI / 2),
});

/** Lo que tarda el pulso del ciclo de código en recorrer una transición. */
export const PULSE_STEP_SECONDS = 0.9;

/** Las formas que se eligen con el puntero o el teclado: las que llevan a otra parte de la vista. */
const ITEM_SHAPES = new Set(["unit", "particle", "satellite", "state"]);

/** El color de un enlace por su clase: la estructura discreta, las dependencias con el acento y las que cruzan con el de espera. */
const LINK_TONES = Object.freeze({ tree: "muted", depends: "accent", cross: "waiting" });

/**
 * Construye una escena a partir de una disposición. `look.colors` da el color de cada tono (los tokens de la hoja);
 * el brillo de cada nodo aclara su color, y lo apagado (`lit: false`) queda en el tono atenuado.
 */
export function buildFromLayout(THREE, layoutOf, data) {
  const group = new THREE.Group();
  const look = data.look;
  const color = (tone) => new THREE.Color(look.colors[tone] ?? look.colors.muted);
  const scaleOf = (node, factor = 1) => (node.scale ? new THREE.Vector3(...node.scale).multiplyScalar(factor)
    : new THREE.Vector3(1, 1, 1).multiplyScalar((node.size ?? 1) * factor));
  let state = null;

  function shade(node) {
    if (node.lit === false) return color("muted").multiplyScalar(0.45);
    return color(node.tone).lerp(new THREE.Color(1, 1, 1), Math.max(0, node.glow - 0.6) * 0.5).multiplyScalar(0.55 + 0.45 * node.glow);
  }

  function build(next) {
    const layout = layoutOf(next);
    const meshes = [];
    const byMesh = new Map();
    const matrix = new THREE.Matrix4();
    for (const [shape, geometryOf] of Object.entries(SHAPES)) {
      const nodes = layout.nodes.filter((node) => node.shape === shape).slice(0, BUDGET.maxInstances);
      if (!nodes.length) continue;
      const mesh = new THREE.InstancedMesh(geometryOf(THREE), new THREE.MeshStandardMaterial({ roughness: 0.45, metalness: 0.1 }), nodes.length);
      nodes.forEach((node, index) => {
        matrix.compose(new THREE.Vector3(...node.position), new THREE.Quaternion(), scaleOf(node));
        mesh.setMatrixAt(index, matrix);
        mesh.setColorAt(index, shade(node));
      });
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      group.add(mesh);
      meshes.push(mesh);
      byMesh.set(mesh, nodes);
    }
    for (const [kind, tone] of Object.entries(LINK_TONES)) {
      const links = layout.links.filter((link) => link.kind === kind);
      if (!links.length) continue;
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute("position", new THREE.Float32BufferAttribute(links.flatMap((link) => [...link.from, ...link.to]), 3));
      const material = kind === "cross"
        ? new THREE.LineDashedMaterial({ color: color(tone), dashSize: 0.6, gapSize: 0.4 })
        : new THREE.LineBasicMaterial({ color: color(tone), transparent: true, opacity: kind === "tree" ? 0.35 : 0.8 });
      const lines = new THREE.LineSegments(geometry, material);
      if (kind === "cross") lines.computeLineDistances();
      group.add(lines);
    }
    const marker = new THREE.Mesh(new THREE.TorusGeometry(0.75, 0.08, 8, 24), new THREE.MeshBasicMaterial({ color: color("accent") }));
    marker.visible = false;
    group.add(marker);
    group.add(new THREE.AmbientLight(0xffffff, 1.4));
    const sun = new THREE.DirectionalLight(0xffffff, 1.6);
    sun.position.set(20, 40, 30);
    group.add(sun);
    // El punto activo del flujo se ilumina: una luz de acento sobre él.
    if (layout.light) {
      const beam = new THREE.PointLight(color("accent"), 60, 30);
      beam.position.set(...layout.light);
      group.add(beam);
    }
    // El pulso del ciclo de código: una esfera que recorre las transiciones guardadas del run.
    let pulse = null;
    if (layout.pulse) {
      pulse = new THREE.Mesh(new THREE.SphereGeometry(0.45, 16, 12), new THREE.MeshBasicMaterial({ color: color("accent") }));
      pulse.position.set(...layout.pulse.steps.at(-1).path[1]);
      group.add(pulse);
    }
    const items = layout.nodes.filter((node) => ITEM_SHAPES.has(node.shape));
    const entries = meshes.flatMap((mesh) => byMesh.get(mesh).map((node, index) => ({ mesh, node, index })));
    return { layout, meshes, byMesh, items, matrix, marker, pulse,
      pulsing: entries.filter((entry) => entry.node.pulse), moving: entries.filter((entry) => entry.node.motion),
      orbiting: entries.filter((entry) => entry.node.orbit) };
  }

  function clear() {
    disposeGroup(group);
    group.clear();
  }

  state = build(data);
  return {
    group,
    view: framing(state.layout),
    /** La disposición que se pinta ahora: para la prueba. */
    layout: () => state.layout,
    /** Lo que se puede elegir con el puntero. */
    pickables: () => state.meshes,
    items: () => state.items,
    pick(hit) {
      const node = state.byMesh.get(hit.object)?.[hit.instanceId];
      return node?.href ? node : null;
    },
    focus(index) {
      const node = state.items[index];
      state.marker.visible = Boolean(node);
      if (node) state.marker.position.set(...node.position);
    },
    update(next) {
      clear();
      state = build(next);
    },
    /** Lo que se mueve: lo que late crece y mengua, lo que avanza recorre su tramo y lo que orbita gira a su velocidad. */
    tick(seconds) {
      const touched = new Set();
      const place = (mesh, index, position, scale) => {
        state.matrix.compose(position, new THREE.Quaternion(), scale);
        mesh.setMatrixAt(index, state.matrix);
        touched.add(mesh);
      };
      const beat = 1 + Math.sin(seconds * 4) * 0.18;
      for (const { mesh, node, index } of state.pulsing) place(mesh, index, new THREE.Vector3(...node.position), scaleOf(node, beat));
      for (const { mesh, node, index } of state.moving) {
        const { from, to, speed, offset } = node.motion;
        place(mesh, index, new THREE.Vector3(...from).lerp(new THREE.Vector3(...to), (offset + seconds * speed) % 1), scaleOf(node));
      }
      for (const { mesh, node, index } of state.orbiting) {
        const { center, radius, speed, phase, tilt } = node.orbit;
        const angle = phase + seconds * speed;
        place(mesh, index, new THREE.Vector3(center[0] + Math.cos(angle) * radius, Math.sin(angle) * radius * Math.sin(tilt),
          center[2] + Math.sin(angle) * radius * Math.cos(tilt)), scaleOf(node));
      }
      for (const mesh of touched) mesh.instanceMatrix.needsUpdate = true;
      if (state.pulse) {
        const steps = state.layout.pulse.steps;
        const step = steps[Math.floor(seconds / PULSE_STEP_SECONDS) % steps.length];
        const along = (seconds % PULSE_STEP_SECONDS) / PULSE_STEP_SECONDS;
        state.pulse.position.copy(new THREE.Vector3(...step.path[0]).lerp(new THREE.Vector3(...step.path[1]), along));
      }
    },
    /** El cuerpo del pulso, para la prueba. */
    pulseMesh: () => state.pulse,
    dispose: clear,
  };
}

/**
 * Dónde mira la cámara al abrir una escena: al centro de lo que hay y a la distancia que lo encuadra entero, con lo
 * que orbita contado en su órbita más lejana. Una escena pequeña se ve cerca; una grande, entera.
 */
export function framing(layout) {
  const reach = (node) => (node.orbit ? node.orbit.radius + 1 : Math.max(...(node.scale ?? [node.size ?? 1])) / 2 + 1);
  const anchors = layout.nodes.map((node) => ({ at: node.orbit ? node.orbit.center : node.position, reach: reach(node) }));
  if (!anchors.length) return { target: [0, 0, 0], radius: 20 };
  const target = [0, 1, 2].map((axis) => anchors.reduce((sum, anchor) => sum + anchor.at[axis], 0) / anchors.length);
  const span = Math.max(...anchors.map((anchor) => Math.hypot(...anchor.at.map((value, axis) => value - target[axis])) + anchor.reach));
  return { target, radius: Math.max(10, span * 2.9) };
}

/** Las escenas por nombre: `{ label, sections, layout, build(THREE, data) }`. */
export const SCENES = Object.freeze({
  constellation: { label: "Constelación del trabajo", sections: ["work"], layout: constellation,
    build: (THREE, data) => buildFromLayout(THREE, constellation, data) },
  river: { label: "El río del flujo", sections: ["flow", "work"], layout: river,
    build: (THREE, data) => buildFromLayout(THREE, river, data) },
  orbits: { label: "Órbitas de los agentes", sections: ["agents", "usage"], layout: orbits,
    build: (THREE, data) => buildFromLayout(THREE, orbits, data) },
  cycle: { label: "Ciclo de código", sections: ["work"], layout: cycle,
    build: (THREE, data) => buildFromLayout(THREE, cycle, data) },
});
