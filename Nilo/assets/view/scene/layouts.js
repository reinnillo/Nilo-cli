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

/** Dónde va una unit dentro del tramo de su fase, según su tono: lo listo entra, lo que está en curso avanza, lo cerrado llega. */
const RIVER_STAGE = Object.freeze({ ready: [0.08, 0.2], active: [0.25, 0.75], waiting: [0.7, 0.82], blocked: [0.45, 0.45], done: [0.92, 0.92], muted: [0.97, 0.97] });
const SEGMENT = 12;
const LANE = 7;

/**
 * S2 · El río: cada initiative es un cauce y sus fases, tramos en orden. Sus units son partículas dentro del tramo de
 * su fase: lo que está en curso avanza por él, lo bloqueado se queda quieto y lo cerrado llega al final. El punto
 * activo del flujo (`flow.current`) se ilumina.
 */
export function river({ view, look }) {
  const nodes = [];
  const links = [];
  const units = new Map(view.work.initiatives.map((initiative) => [initiative.id,
    new Map(initiative.phases.map((phase) => [phase.id, phase.blocks.flatMap((block) => block.units)]))]));
  const lanes = view.flow.initiatives;
  const width = Math.max(1, ...lanes.map((lane) => lane.phases.length)) * SEGMENT;
  let light = null;
  lanes.forEach((lane, laneIndex) => {
    const z = (laneIndex - (lanes.length - 1) / 2) * LANE;
    lane.phases.forEach((phase, phaseIndex) => {
      const x0 = phaseIndex * SEGMENT - width / 2;
      const center = [x0 + SEGMENT / 2, 0, z];
      const current = view.flow.current?.initiative === lane.id && view.flow.current?.phase === phase.id;
      const tone = look.unitTone(phase.status);
      nodes.push({ id: `segment:${lane.id}/${phase.id}`, shape: "segment", position: center, scale: [SEGMENT - 0.6, 0.25, 3.2], tone,
        glow: current ? 1 : glowOf(tone) * 0.7, label: `${lane.title} · fase ${phase.title}${current ? " · punto activo" : ""}` });
      if (current) {
        light = [center[0], 4, z];
        nodes.push({ id: `beacon:${lane.id}/${phase.id}`, shape: "beacon", position: [center[0], 2.4, z], tone: "accent", glow: 1, pulse: true, label: `Punto activo: ${phase.title}` });
      }
      if (phaseIndex > 0) links.push({ from: [x0 - 0.3, 0, z], to: [x0 + 0.3, 0, z], kind: "tree" });
      (units.get(lane.id)?.get(phase.id) ?? []).forEach((unit, index) => {
        const unitTone = look.unitTone(unit.status);
        const [start, end] = RIVER_STAGE[unitTone] ?? RIVER_STAGE.muted;
        const across = ((index % 5) - 2) * 0.55;
        const from = [x0 + start * SEGMENT, 0.45, z + across];
        const to = [x0 + end * SEGMENT, 0.45, z + across];
        nodes.push({ id: `unit:${unit.ref}`, shape: "particle", position: from, tone: unitTone, glow: glowOf(unitTone), status: unit.status,
          motion: start === end ? null : { from, to, speed: 0.12, offset: (index * 0.37) % 1 },
          label: `${unit.id ?? unit.ref} · ${look.unitLabel(unit.status)} · ${phase.title}`, href: unitHref(unit.ref) });
      });
    });
  });
  return { nodes, links, light, extent: Math.max(24, width * 0.7, lanes.length * LANE) };
}

/** Dónde va cada estado del ciclo de código: el camino feliz arriba y lo que se desvía debajo. */
const CYCLE_SPOTS = Object.freeze({ PENDING: [-12, 2, 0], DEVELOPING: [-4, 2, 0], AUDITING: [4, 2, 0], COMPLETED: [12, 2, 0],
  DEBUGGING: [0, -4, 3], ESCALATED: [8, -4, -3], FAILED: [14, -6, 0] });

/**
 * S4 · El ciclo de código del run de una unit: los estados y transiciones legales de `run_machine` en 3D, el estado
 * actual latiendo, y un pulso que recorre en orden las transiciones guardadas del run, ronda por ronda. Un estado que
 * la tabla no sitúa va en un anillo aparte, para que un estado nuevo del modelo no se pierda.
 */
export function cycle({ view, unit: ref, look }) {
  const machine = view.work.run_machine;
  const unit = view.work.initiatives.flatMap((initiative) => initiative.phases.flatMap((phase) => phase.blocks.flatMap((block) => block.units)))
    .find((entry) => entry.ref === ref);
  const run = unit?.code_run ?? null;
  const spot = new Map(machine.states.map((state, index) => [state, CYCLE_SPOTS[state]
    ?? [Math.cos(index) * 16, -8, Math.sin(index) * 16]]));
  const nodes = machine.states.map((state) => {
    const tone = look.runTone(state);
    const current = run?.state === state;
    return { id: `state:${state}`, shape: "state", position: spot.get(state), tone, glow: current ? 1 : glowOf(tone) * 0.6, pulse: current,
      label: `${look.runLabel(state)}${current ? " · ahora" : ""}` };
  });
  const links = Object.entries(machine.transitions).flatMap(([from, targets]) => targets.filter((to) => spot.has(from) && spot.has(to))
    .map((to) => ({ from: spot.get(from), to: spot.get(to), kind: from === run?.state ? "depends" : "tree", edge: `${from}→${to}` })));
  // Las rondas: cada vuelta a DESARROLLANDO tras la primera abre una nueva.
  let round = 0;
  const steps = (run?.transitions ?? []).filter((entry) => entry.from && spot.has(entry.from) && spot.has(entry.to)).map((entry) => {
    if (entry.to === "DEVELOPING" && entry.from !== "DEVELOPING") round += 1;
    return { from: entry.from, to: entry.to, round: Math.max(1, round), path: [spot.get(entry.from), spot.get(entry.to)] };
  });
  return { nodes, links, pulse: steps.length ? { steps } : null, extent: 22 };
}

/** El núcleo de los subagentes de la propia sesión: el registro de vivos no dice de qué proveedor es el anfitrión. */
export const SESSION_NUCLEUS = "sesión";

/** La velocidad de una órbita según el consumo medido, en escala logarítmica entre 0,15 y 1 vuelta por unidad. */
function speedOf(total, max) {
  if (!max) return 0.15;
  return 0.15 + 0.85 * (Math.log1p(total ?? 0) / Math.log1p(max));
}

/**
 * S3 · Las órbitas de los agentes: un núcleo por proveedor del catálogo y otro para la sesión. Los subagentes vivos
 * orbitan la sesión y los runs vivos de otro proveedor, su núcleo, a la velocidad de su consumo medido (sección
 * `usage`): por rol los subagentes, por proveedor los runs. Lo caído se apaga y se detiene: un subagente sin
 * transcript, un run terminado mal cuyo informe no llegó, o un proveedor en pausa.
 */
export function orbits({ view, look }) {
  const nodes = [];
  const usage = view.usage?.totals ?? {};
  const byRole = usage.by_role ?? {};
  const byProvider = usage.by_provider ?? {};
  const max = Math.max(0, ...Object.values(byRole).map((entry) => entry.total ?? 0), ...Object.values(byProvider).map((entry) => entry.total ?? 0));
  const paused = new Set((view.usage?.pauses ?? []).map((pause) => pause.provider));
  const centers = [SESSION_NUCLEUS, ...(view.agents.providers ?? [])];
  const spread = Math.max(14, centers.length * 6);
  const centerOf = new Map(centers.map((name, index) => {
    const angle = (index / centers.length) * Math.PI * 2;
    return [name, [Math.cos(angle) * spread, 0, Math.sin(angle) * spread]];
  }));
  for (const name of centers) {
    const lit = !paused.has(name);
    nodes.push({ id: `nucleus:${name}`, shape: "nucleus", position: centerOf.get(name), tone: lit ? "accent" : "muted", glow: lit ? 0.9 : 0.3, lit,
      label: name === SESSION_NUCLEUS ? "Subagentes de la sesión" : `${name}${lit ? "" : " · en pausa"}` });
  }
  const satellites = [];
  for (const agent of view.agents.live ?? []) {
    const lit = !agent.stale;
    satellites.push({ around: SESSION_NUCLEUS, id: `agent:${agent.agent_id ?? agent.id ?? satellites.length}`, lit, tone: lit ? "active" : "muted",
      speed: lit ? speedOf(byRole[agent.role]?.total, max) : 0, label: `${look.roleLabel(agent.role ?? agent.agent_type ?? "subagente")} · ${lit ? "vivo" : "caído"}`,
      href: "#/agentes" });
  }
  for (const run of view.agents.external_runs ?? []) {
    const live = run.status === "RUNNING";
    const fallen = !live && run.delivered === false && run.status !== "COMPLETED";
    if (!live && !fallen) continue;
    satellites.push({ around: centerOf.has(run.provider) ? run.provider : SESSION_NUCLEUS, id: `run:${run.run}`, lit: live, tone: look.externalTone(run.status),
      speed: live ? speedOf(byProvider[run.provider]?.total, max) : 0, label: `${run.provider} · ${look.externalLabel(run.status)}${run.unit ? ` · ${run.unit}` : ""}`,
      href: run.unit ? unitHref(run.unit) : "#/agentes" });
  }
  const ringOf = new Map();
  for (const satellite of satellites) {
    const ring = ringOf.get(satellite.around) ?? 0;
    ringOf.set(satellite.around, ring + 1);
    const center = centerOf.get(satellite.around);
    const radius = 3.2 + ring * 1.1;
    const phase = ring * GOLDEN * 2;
    const tilt = 0.25 + (ring % 3) * 0.3;
    const position = [center[0] + Math.cos(phase) * radius, Math.sin(phase) * radius * Math.sin(tilt), center[2] + Math.sin(phase) * radius * Math.cos(tilt)];
    nodes.push({ id: satellite.id, shape: "satellite", position, tone: satellite.tone, glow: satellite.lit ? 1 : 0.2, lit: satellite.lit,
      orbit: satellite.speed ? { center, radius, speed: satellite.speed, phase, tilt } : null, label: satellite.label, href: satellite.href });
  }
  return { nodes, links: [], extent: spread + 10 };
}
