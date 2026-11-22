// Profundidad (M5, 22.3.0): las tarjetas con `data-tilt` se inclinan con el cursor y sus capas con `data-depth` se
// desplazan con paralaje. Sólo con un puntero fino (ratón o lápiz): en una pantalla táctil no hay inclinación. Todo
// movimiento pasa por la capa de movimiento, que lo deja en reposo con «reducir movimiento».

const depth = (() => {
  const fine = () => typeof matchMedia === "function" && matchMedia("(pointer: fine)").matches;
  const maxTilt = () => Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--tilt-max")) || 5;

  function move(event) {
    const card = event.target.closest?.("[data-tilt]");
    if (!card || !fine()) return;
    const box = card.getBoundingClientRect();
    if (!box.width || !box.height) return;
    const x = (event.clientX - box.left) / box.width - 0.5;
    const y = (event.clientY - box.top) / box.height - 0.5;
    const tilt = maxTilt();
    motion.follow(card, { rotateY: x * tilt, rotateX: -y * tilt, transformPerspective: 900 });
    for (const layer of card.querySelectorAll("[data-depth]")) {
      const distance = Number(layer.dataset.depth) || 0;
      motion.follow(layer, { x: x * distance, y: y * distance });
    }
  }

  function leave(event) {
    const card = event.target.closest?.("[data-tilt]");
    if (!card || card.contains(event.relatedTarget)) return;
    motion.follow(card, { rotateY: 0, rotateX: 0 });
    for (const layer of card.querySelectorAll("[data-depth]")) motion.follow(layer, { x: 0, y: 0 });
  }

  return {
    move,
    leave,
    /** Escucha una sola vez, delegado: una tarjeta que entra al repintar se inclina sin enlazar nada. */
    bind(root) {
      root.addEventListener("pointermove", move);
      root.addEventListener("pointerout", leave);
    },
  };
})();
