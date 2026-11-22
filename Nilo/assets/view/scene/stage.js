// El escenario 3D (R1, 22.4.0): el único sitio que crea un renderizador WebGL. Cada escena es una función del modelo
// de la vista a su grafo de escena; el escenario pone lo común: renderizador, cámara orbital, tamaño, bucle, pausa
// con la pestaña oculta, presupuesto de rendimiento, selección con puntero y teclado, pérdida del contexto WebGL y
// liberación al salir. Es un módulo ES: Three sólo se distribuye así. No importa Three: lo recibe, para que la prueba
// le pase un renderizador falso.

/**
 * El presupuesto de rendimiento: 60 cuadros por segundo de objetivo con bajada a 30, densidad de píxeles máxima 2 y
 * un tope de instancias por escena. Si los cuadros no llegan, baja primero la densidad de píxeles (la calidad) y sólo
 * cuando ya está en la mínima baja los cuadros por segundo.
 */
export const BUDGET = Object.freeze({ fps: 60, floorFps: 30, maxPixelRatio: 2, minPixelRatio: 1, pixelStep: 0.5, sampleFrames: 60,
  tolerance: 0.85, maxInstances: 5000 });

/** Si el contexto WebGL se pierde y no vuelve en este tiempo, la vista vuelve a 2D. */
export const CONTEXT_GRACE_MS = 4000;

const ORBIT_STEP = 0.18;
const ZOOM_STEP = 1.15;
const DRAG_THRESHOLD = 4;

/**
 * La densidad de píxeles y los cuadros por segundo que tocan tras una muestra de `fps` medidos: un ajuste por muestra.
 * Pura, para probar el presupuesto sin reloj.
 */
export function adjustBudget({ pixelRatio, targetFps }, measuredFps, budget = BUDGET) {
  if (measuredFps >= targetFps * budget.tolerance) return { pixelRatio, targetFps };
  if (pixelRatio > budget.minPixelRatio) return { pixelRatio: Math.max(budget.minPixelRatio, pixelRatio - budget.pixelStep), targetFps };
  return { pixelRatio, targetFps: budget.floorFps };
}

/** La posición de la cámara para una órbita: ángulo horizontal, vertical y distancia alrededor del objetivo. */
export function orbitPosition({ theta, phi, radius, target }) {
  return [target[0] + radius * Math.sin(phi) * Math.sin(theta), target[1] + radius * Math.cos(phi), target[2] + radius * Math.sin(phi) * Math.cos(theta)];
}

/**
 * Monta una escena en `host`. `scene(THREE, data)` devuelve `{ group, view?, update(data), tick(seconds), items(),
 * pick(hit), focus(index), dispose() }`. `env` es el navegador (reloj, cuadros, documento); por defecto, el global.
 */
export function createStage(host, { THREE, scene: build, data, reduced = false, label = "Escena 3D", onPick = () => {}, onLost = () => {},
  budget = BUDGET, env = globalThis } = {}) {
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: "high-performance" });
  const canvas = renderer.domElement;
  const world = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 2000);
  const raycaster = new THREE.Raycaster();
  const content = build(THREE, data);
  world.add(content.group);
  const orbit = { theta: 0.6, phi: 1.1, radius: 40, target: [0, 0, 0], ...(content.view ?? {}) };
  const quality = { pixelRatio: Math.min(budget.maxPixelRatio, env.devicePixelRatio || 1), targetFps: budget.fps };
  const listeners = [];
  const status = env.document.createElement("p");
  let frame = null;
  let lastRender = 0;
  let started = null;
  let sample = { frames: 0, since: null };
  let focused = -1;
  let disposed = false;
  let lost = null;
  let drag = null;

  const listen = (target, type, handler, options) => { target.addEventListener(type, handler, options); listeners.push([target, type, handler, options]); };
  const now = () => (env.performance?.now ? env.performance.now() : Date.now());

  canvas.className = "stage-gl";
  canvas.tabIndex = 0;
  canvas.setAttribute("role", "application");
  canvas.setAttribute("aria-roledescription", "escena 3D");
  canvas.setAttribute("aria-label", `${label}. Flechas para girar, + y - para acercar, N y Mayúsculas+N para recorrer, Intro para abrir; con la escena enfocada, la rueda acerca.`);
  status.className = "stage-status sr-only";
  status.setAttribute("aria-live", "polite");
  host.append(canvas, status);

  function placeCamera() {
    const [x, y, z] = orbitPosition(orbit);
    camera.position.set(x, y, z);
    camera.lookAt(...orbit.target);
  }

  function resize() {
    const width = Math.max(1, host.clientWidth || 1);
    const height = Math.max(1, host.clientHeight || 1);
    renderer.setPixelRatio(quality.pixelRatio);
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    invalidate();
  }

  function draw() {
    placeCamera();
    renderer.render(world, camera);
  }

  /** Un cuadro de la muestra: cada `sampleFrames` cuadros se mide y se aplica el presupuesto. */
  function measure(time) {
    if (sample.since === null) { sample = { frames: 0, since: time }; return; }
    sample.frames += 1;
    if (sample.frames < budget.sampleFrames) return;
    const fps = (sample.frames * 1000) / Math.max(1, time - sample.since);
    const next = adjustBudget(quality, fps, budget);
    const sharper = next.pixelRatio !== quality.pixelRatio;
    Object.assign(quality, next);
    if (sharper) resize();
    sample = { frames: 0, since: time };
  }

  function loop(time) {
    frame = null;
    if (disposed || lost) return;
    if (time - lastRender >= 1000 / quality.targetFps - 1) {
      started ??= time;
      content.tick?.((time - started) / 1000);
      draw();
      measure(time);
      lastRender = time;
    }
    schedule();
  }

  /** Con «reducir movimiento» no hay bucle: un cuadro estático cada vez que algo cambia. */
  function schedule() {
    if (disposed || lost || frame !== null || env.document.hidden) return;
    frame = env.requestAnimationFrame(reduced ? () => { frame = null; draw(); } : loop);
  }

  /** Pide un cuadro: con bucle ya corre uno; sin él (reducir movimiento), se pinta uno. */
  const invalidate = () => schedule();

  function stop() {
    if (frame !== null) env.cancelAnimationFrame(frame);
    frame = null;
  }

  function announce(text) { status.textContent = text; }

  function focusItem(step) {
    const items = content.items?.() ?? [];
    if (!items.length) return;
    focused = (focused + step + items.length) % items.length;
    content.focus?.(focused);
    announce(`${items[focused].label} (${focused + 1} de ${items.length})`);
    invalidate();
  }

  function rotate(dTheta, dPhi) {
    orbit.theta += dTheta;
    orbit.phi = Math.min(Math.PI - 0.15, Math.max(0.15, orbit.phi + dPhi));
    invalidate();
  }

  function zoom(factor) {
    orbit.radius = Math.min(400, Math.max(4, orbit.radius * factor));
    invalidate();
  }

  function pickAt(clientX, clientY) {
    const box = canvas.getBoundingClientRect();
    if (!box.width || !box.height) return;
    const pointer = new THREE.Vector2(((clientX - box.left) / box.width) * 2 - 1, -((clientY - box.top) / box.height) * 2 + 1);
    raycaster.setFromCamera(pointer, camera);
    const hits = raycaster.intersectObjects(content.pickables?.() ?? [content.group], true);
    for (const hit of hits) {
      const item = content.pick?.(hit);
      if (item) { onPick(item); return; }
    }
  }

  listen(canvas, "keydown", (event) => {
    const keys = { ArrowLeft: () => rotate(-ORBIT_STEP, 0), ArrowRight: () => rotate(ORBIT_STEP, 0), ArrowUp: () => rotate(0, -ORBIT_STEP),
      ArrowDown: () => rotate(0, ORBIT_STEP), "+": () => zoom(1 / ZOOM_STEP), "=": () => zoom(1 / ZOOM_STEP), "-": () => zoom(ZOOM_STEP),
      n: () => focusItem(1), N: () => focusItem(-1),
      Enter: () => { const item = (content.items?.() ?? [])[focused]; if (item) onPick(item); } };
    const action = keys[event.key];
    if (!action || event.ctrlKey || event.metaKey || event.altKey) return;
    event.preventDefault();
    action();
  });
  listen(canvas, "pointerdown", (event) => { drag = { x: event.clientX, y: event.clientY, moved: false }; canvas.focus?.({ preventScroll: true }); canvas.setPointerCapture?.(event.pointerId); });
  listen(canvas, "pointermove", (event) => {
    if (!drag) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
    drag.moved = true;
    rotate(-dx * 0.006, -dy * 0.006);
    drag.x = event.clientX;
    drag.y = event.clientY;
  });
  listen(canvas, "pointerup", (event) => {
    const clicked = drag && !drag.moved;
    drag = null;
    if (clicked) pickAt(event.clientX, event.clientY);
  });
  // La rueda acerca sólo con la escena enfocada (tras un clic o Tab) o con Ctrl: si no, la página sigue desplazándose.
  listen(canvas, "wheel", (event) => {
    if (env.document.activeElement !== canvas && !event.ctrlKey) return;
    event.preventDefault();
    zoom(event.deltaY > 0 ? ZOOM_STEP : 1 / ZOOM_STEP);
  }, { passive: false });
  // La pestaña oculta pausa el bucle; al volver, sigue.
  listen(env.document, "visibilitychange", () => { if (env.document.hidden) stop(); else invalidate(); });
  // Pérdida del contexto WebGL: se espera a que vuelva; si no vuelve, la vista vuelve a 2D. Nunca queda en blanco.
  listen(canvas, "webglcontextlost", (event) => {
    event.preventDefault?.();
    stop();
    announce("La escena 3D perdió el contexto gráfico; esperando a que vuelva.");
    lost = env.setTimeout(() => { if (!disposed) onLost("context"); }, CONTEXT_GRACE_MS);
  });
  listen(canvas, "webglcontextrestored", () => {
    env.clearTimeout(lost);
    lost = null;
    announce("");
    resize();
  });

  const observer = env.ResizeObserver ? new env.ResizeObserver(resize) : null;
  if (observer) observer.observe(host); else listen(env, "resize", resize);
  resize();

  return {
    canvas,
    /** Lo que mide el presupuesto ahora mismo. */
    quality: () => ({ ...quality }),
    /** El modelo cambió en alguna sección de la escena: la escena se actualiza y se pinta un cuadro. */
    update(next) {
      if (disposed) return;
      content.update?.(next);
      const items = content.items?.() ?? [];
      if (focused >= items.length) focused = items.length - 1;
      invalidate();
    },
    /** Para la prueba y para el teclado: avanza el foco. */
    focusNext: () => focusItem(1),
    pickAt,
    /** Libera todo: bucle, escuchas, geometrías, materiales, renderizador y lienzo. */
    dispose() {
      if (disposed) return;
      disposed = true;
      stop();
      env.clearTimeout?.(lost);
      observer?.disconnect();
      for (const [target, type, handler, options] of listeners) target.removeEventListener(type, handler, options);
      listeners.length = 0;
      content.dispose?.();
      world.remove(content.group);
      renderer.dispose();
      renderer.forceContextLoss?.();
      canvas.remove();
      status.remove();
    },
    get disposed() { return disposed; },
  };
}

/** Libera las geometrías y los materiales de un grupo: lo usa cada escena al reconstruirse o al salir. */
export function disposeGroup(group) {
  group.traverse?.((node) => {
    node.geometry?.dispose?.();
    for (const material of [node.material].flat()) material?.dispose?.();
  });
}
