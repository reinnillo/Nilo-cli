// La disposición de cada escena 3D (22.4.0): una función pura del modelo de la vista a una descripción de nodos,
// enlaces y animaciones, sin Three, para probar cada escena con su familia de entradas. Los tonos y las etiquetas no
// se deciden aquí: llegan en `look`, que la página construye con las mismas tablas de estado que pinta en 2D.

/** Cuánto brilla un nodo según el tono de su estado: lo que pide atención brilla más. */
export const TONE_GLOW = Object.freeze({ active: 1, blocked: 0.95, waiting: 0.85, ready: 0.5, done: 0.35, muted: 0.2 });

const glowOf = (tone) => TONE_GLOW[tone] ?? TONE_GLOW.muted;
const GOLDEN = Math.PI * (3 - Math.sqrt(5));

/** `count` puntos en un disco alrededor de `center`, a la altura `y`, separados `spacing`: un girasol. */
function sunflower(center, count, spacing) {
  return Array.from({ length: count }, (_, index) => {
    const radius = spacing * Math.sqrt(index + 0.5);
    const angle = index * GOLDEN;
    return [center[0] + Math.cos(angle) * radius, center[1], center[2] + Math.sin(angle) * radius];
  });
}

const unitHref = (ref) => `#/trabajo?unit=${encodeURIComponent(ref)}`;

/**
 * S1 · La constelación del trabajo: cada initiative es una columna; sus fases bajan por ella, sus bloques rodean cada
 * fase y sus units rodean cada bloque. Las aristas de dependencia unen units, y las que hacen esperar a otra
 * initiative van aparte. Cada unit brilla según su estado.
 */
export function constellation({ view, look }) {
  const nodes = [];
  const links = [];
  const where = new Map();
  const initiatives = view.work.initiatives;
  const ring = initiatives.length > 1 ? Math.max(16, initiatives.length * 9) : 0;
  initiatives.forEach((initiative, index) => {
    const angle = (index / Math.max(1, initiatives.length)) * Math.PI * 2;
    const base = [Math.cos(angle) * ring, 0, Math.sin(angle) * ring];
    const top = [base[0], 8, base[2]];
    const tone = look.unitTone(initiative.status);
    nodes.push({ id: `initiative:${initiative.id}`, shape: "initiative", position: top, tone, glow: glowOf(tone), label: `Initiative ${initiative.title}`, href: "#/trabajo" });
    initiative.phases.forEach((phase, phaseIndex) => {
      const center = [base[0], top[1] - (phaseIndex + 1) * 7, base[2]];
      const phaseTone = look.unitTone(phase.status);
      nodes.push({ id: `phase:${initiative.id}/${phase.id}`, shape: "phase", position: center, tone: phaseTone, glow: glowOf(phaseTone), label: `Fase ${phase.title}` });
      links.push({ from: top, to: center, kind: "tree" });
      const blockSpots = sunflower(center, phase.blocks.length, 2.6);
      phase.blocks.forEach((block, blockIndex) => {
        const spot = blockSpots[blockIndex];
        const blockTone = look.unitTone(block.status);
        nodes.push({ id: `block:${block.ref}`, shape: "block", position: spot, tone: blockTone, glow: glowOf(blockTone), label: `Bloque ${block.title}` });
        links.push({ from: center, to: spot, kind: "tree" });
        sunflower([spot[0], spot[1] - 1.6, spot[2]], block.units.length, 0.7).forEach((position, unitIndex) => {
          const unit = block.units[unitIndex];
          const unitTone = look.unitTone(unit.status);
          where.set(unit.ref, position);
          nodes.push({ id: `unit:${unit.ref}`, shape: "unit", position, tone: unitTone, glow: glowOf(unitTone), status: unit.status,
            pulse: unitTone === "active", label: `${unit.id ?? unit.ref} · ${look.unitLabel(unit.status)} · ${unit.title}`, href: unitHref(unit.ref) });
        });
      });
    });
  });
  for (const edge of view.work.edges) {
    if (!where.has(edge.from) || !where.has(edge.to)) continue;
    links.push({ from: where.get(edge.to), to: where.get(edge.from), kind: edge.cross ? "cross" : "depends", edge: `${edge.from}→${edge.to}` });
  }
  return { nodes, links, extent: Math.max(24, ring + 14, initiatives.reduce((max, initiative) => Math.max(max, initiative.phases.length * 7 + 10), 0)) };
}
