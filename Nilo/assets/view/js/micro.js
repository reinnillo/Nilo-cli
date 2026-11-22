// Microanimaciones (M3, 22.3.0): lo que entra al repintar se anima desde el valor que tenía antes con la misma clave.
//
// Las vistas sólo declaran qué es cada cosa, con atributos; no animan nada:
// - `data-count-key` y `data-count`: un número que sube o baja desde el anterior (`data-count-format="compact"`
//   para escribirlo abreviado);
// - `data-bar-key` sobre un elemento con `data-w`: una barra que llega con inercia desde su anchura anterior;
// - `data-state-key` y `data-state`: un chip que rebota cuando cambia de estado;
// - `data-pulse-key` (M4): late mientras siga pintado; cuando su nodo sale de la página (la pregunta se respondió y
//   llegó el siguiente aviso en vivo), el latido para.
// La memoria es de la página: al volver a una vista, también se anima desde lo que se vio la última vez.

const micro = (() => {
  const memory = { count: new Map(), bar: new Map(), state: new Map(), pulse: new Map() };
  const FORMATS = { integer: (value) => String(Math.round(value)), compact: (value) => compact(Math.round(value)) };
  const found = (fresh, selector) => fresh.flatMap((root) => within(selector, root));

  return {
    /** Anima lo que entró (`fresh`, de `patchChildren`, dentro de `root`) y recuerda su valor para la próxima vez. */
    settle(fresh, root) {
      for (const node of found(fresh, "[data-count-key]")) {
        const to = Number(node.dataset.count);
        motion.count(node, memory.count.get(node.dataset.countKey), to, FORMATS[node.dataset.countFormat] ?? FORMATS.integer);
        memory.count.set(node.dataset.countKey, to);
      }
      for (const node of found(fresh, "[data-bar-key]")) {
        const to = Number(node.dataset.w);
        motion.grow(node, memory.bar.get(node.dataset.barKey), to);
        memory.bar.set(node.dataset.barKey, to);
      }
      for (const node of found(fresh, "[data-state-key]")) {
        const before = memory.state.get(node.dataset.stateKey);
        if (before !== undefined && before !== node.dataset.state) motion.pop(node);
        memory.state.set(node.dataset.stateKey, node.dataset.state);
      }
      for (const [key, node] of memory.pulse) {
        if (root.contains(node)) continue;
        motion.stop(node);
        memory.pulse.delete(key);
      }
      for (const node of found(fresh, "[data-pulse-key]")) {
        const before = memory.pulse.get(node.dataset.pulseKey);
        if (before && before !== node) motion.stop(before);
        motion.pulse(node);
        memory.pulse.set(node.dataset.pulseKey, node);
      }
    },
  };
})();
