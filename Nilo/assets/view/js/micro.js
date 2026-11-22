// Microanimaciones (M3, 22.3.0): lo que entra al repintar se anima desde el valor que tenía antes con la misma clave.
//
// Las vistas sólo declaran qué es cada cosa, con atributos; no animan nada:
// - `data-count-key` y `data-count`: un número que sube o baja desde el anterior (`data-count-format="compact"`
//   para escribirlo abreviado);
// - `data-bar-key` sobre un elemento con `data-w`: una barra que llega con inercia desde su anchura anterior;
// - `data-state-key` y `data-state`: un chip que rebota cuando cambia de estado.
// La memoria es de la página: al volver a una vista, también se anima desde lo que se vio la última vez.

const micro = (() => {
  const memory = { count: new Map(), bar: new Map(), state: new Map() };
  const FORMATS = { integer: (value) => String(Math.round(value)), compact: (value) => compact(Math.round(value)) };
  const found = (fresh, selector) => fresh.flatMap((root) => within(selector, root));

  return {
    /** Anima lo que entró (`fresh`, de `patchChildren`) y recuerda su valor para la próxima vez. */
    settle(fresh) {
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
    },
  };
})();
