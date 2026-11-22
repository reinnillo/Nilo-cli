// Las escenas 3D de la vista (22.4.0). Cada una declara de qué secciones del modelo sale y qué disposición usa
// (`layouts.js`); un solo constructor pasa cualquier disposición a Three: una malla instanciada por forma, los enlaces
// como segmentos y las animaciones que la disposición pide. Al actualizarse, la escena libera lo anterior y se
// reconstruye sobre el mismo grupo, con la cámara donde estaba.

import { disposeGroup, BUDGET } from "./stage.js";
import { constellation } from "./layouts.js";

/** La geometría de cada forma, con su tamaño base. */
const SHAPES = Object.freeze({
  initiative: (THREE) => new THREE.IcosahedronGeometry(1.4, 0),
  phase: (THREE) => new THREE.TorusGeometry(2, 0.12, 8, 32).rotateX(Math.PI / 2),
  block: (THREE) => new THREE.BoxGeometry(0.9, 0.9, 0.9),
  unit: (THREE) => new THREE.SphereGeometry(0.38, 12, 8),
});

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
        const size = node.size ?? 1;
        matrix.compose(new THREE.Vector3(...node.position), new THREE.Quaternion(), new THREE.Vector3(size, size, size));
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
    const items = layout.nodes.filter((node) => node.href && node.shape === "unit");
    const pulsing = meshes.flatMap((mesh) => byMesh.get(mesh).map((node, index) => ({ mesh, node, index })).filter((entry) => entry.node.pulse));
    return { layout, meshes, byMesh, items, pulsing, marker, matrix };
  }

  function clear() {
    disposeGroup(group);
    group.clear();
  }

  state = build(data);
  return {
    group,
    view: { radius: state.layout.extent * 1.6, target: [0, 0, 0] },
    /** Lo que se puede elegir con el puntero. */
    pickables: () => state.meshes,
    items: () => state.items,
    pick(hit) {
      const nodes = state.byMesh.get(hit.object);
      const node = nodes?.[hit.instanceId];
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
    /** Lo que late: las units en curso crecen y menguan. */
    tick(seconds) {
      if (!state.pulsing.length) return;
      const scale = 1 + Math.sin(seconds * 4) * 0.18;
      const touched = new Set();
      for (const { mesh, node, index } of state.pulsing) {
        const size = (node.size ?? 1) * scale;
        state.matrix.compose(new THREE.Vector3(...node.position), new THREE.Quaternion(), new THREE.Vector3(size, size, size));
        mesh.setMatrixAt(index, state.matrix);
        touched.add(mesh);
      }
      for (const mesh of touched) mesh.instanceMatrix.needsUpdate = true;
    },
    dispose: clear,
  };
}

/** Las escenas por nombre: `{ label, sections, build(THREE, data) }`. */
export const SCENES = Object.freeze({
  constellation: { label: "Constelación del trabajo", sections: ["work"], layout: constellation,
    build: (THREE, data) => buildFromLayout(THREE, constellation, data) },
});
