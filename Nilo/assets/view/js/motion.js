// La capa de movimiento (M1, 22.3.0): la única que habla con GSAP. Ninguna vista lo llama directamente.
//
// Las duraciones y las curvas salen de los tokens de `tokens.css` (`--motion-*`), no de cada llamada. Un solo
// interruptor decide si se anima: sin GSAP, con «reducir movimiento» o con la pestaña oculta no se crea ninguna
// animación y cada función deja el estado final de una vez. Ocultar la pestaña pausa lo que corre; activar
// «reducir movimiento» lo termina.

const motion = (() => {
  const library = () => globalThis.gsap ?? null;
  const reduceQuery = typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : null;
  let registered = false;

  /** Un token de `tokens.css`; las duraciones (`180ms`, `0.3s`) se devuelven en segundos, como las pide GSAP. */
  function token(name, fallback) {
    const raw = getComputedStyle(document.documentElement).getPropertyValue(`--motion-${name}`).trim();
    if (!raw) return fallback;
    const time = /^([\d.]+)(ms|s)$/.exec(raw);
    return time ? Number(time[1]) / (time[2] === "ms" ? 1000 : 1) : raw;
  }

  /** El interruptor: GSAP cargado, sin «reducir movimiento» y con la pestaña a la vista. */
  function active() {
    const gsap = library();
    if (!gsap || reduceQuery?.matches || document.hidden) return false;
    if (!registered) {
      const plugins = [globalThis.Flip, globalThis.ScrollTrigger].filter(Boolean);
      if (plugins.length) gsap.registerPlugin(...plugins);
      registered = true;
    }
    return true;
  }

  /** Termina de golpe todo lo que corre, con su estado final. */
  function finishAll() {
    const gsap = library();
    if (!gsap) return;
    for (const child of gsap.globalTimeline.getChildren(true, true, false)) child.progress(1).kill();
    for (const trigger of globalThis.ScrollTrigger?.getAll?.() ?? []) trigger.kill(true);
  }

  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
      const gsap = library();
      if (!gsap) return;
      if (document.hidden) gsap.globalTimeline.pause(); else gsap.globalTimeline.resume();
    });
  }
  reduceQuery?.addEventListener?.("change", (event) => { if (event.matches) finishAll(); });

  const pulses = new WeakMap();
  const nodes = (targets) => (targets ? [targets].flat().filter(Boolean) : []);

  return {
    active,
    token,

    /** Lo que entra: aparece desde abajo y transparente, escalonado si son varios. */
    enter(targets, { stagger = 0, distance = 8 } = {}) {
      const list = nodes(targets);
      if (!list.length || !active()) return;
      library().from(list, { autoAlpha: 0, y: distance, duration: token("base", 0.32), ease: token("ease", "power3.out"),
        stagger: stagger ? token("stagger", 0.04) : 0, clearProps: "opacity,visibility,transform" });
    },

    /** Lo que entra al hacer scroll: cada uno aparece al llegar a la vista, una sola vez. */
    reveal(targets) {
      const list = nodes(targets);
      if (!list.length || !active() || !globalThis.ScrollTrigger) return;
      const below = list.filter((node) => node.getBoundingClientRect().top > innerHeight);
      if (!below.length) return;
      library().set(below, { autoAlpha: 0, y: 12 });
      globalThis.ScrollTrigger.batch(below, { once: true, start: "top 95%",
        onEnter: (batch) => library().to(batch, { autoAlpha: 1, y: 0, duration: token("base", 0.32), ease: token("ease", "power3.out"),
          stagger: token("stagger", 0.04), clearProps: "opacity,visibility,transform" }) });
    },

    /** Un número que cambia sube (o baja) desde su valor anterior; `format` lo escribe. */
    count(node, from, to, format = (value) => String(Math.round(value))) {
      if (!node) return;
      if (!active() || !Number.isFinite(from) || from === to) { node.textContent = format(to); return; }
      const value = { current: from };
      node.textContent = format(from);
      library().to(value, { current: to, duration: token("slow", 0.64), ease: token("ease", "power3.out"),
        onUpdate: () => { node.textContent = format(value.current); }, onComplete: () => { node.textContent = format(to); } });
    },

    /** Una barra que cambia de anchura llega con inercia desde la anterior (porcentajes). */
    grow(node, from, to) {
      if (!node) return;
      if (!active() || !Number.isFinite(from) || from === to) { node.style.width = `${to}%`; return; }
      library().fromTo(node, { width: `${from}%` }, { width: `${to}%`, duration: token("slow", 0.64), ease: token("ease-spring", "back.out(1.4)") });
    },

    /** Lo que cambió en vivo destella una vez. */
    flash(targets) {
      const list = nodes(targets);
      if (!list.length || !active()) return;
      library().fromTo(list, { backgroundColor: token("flash", "rgba(58, 91, 217, 0.18)") },
        { backgroundColor: "transparent", duration: token("slow", 0.64) * 2, ease: "power1.out", clearProps: "backgroundColor" });
    },

    /** Un chip que cambia de estado: un pequeño rebote. */
    pop(targets) {
      const list = nodes(targets);
      if (!list.length || !active()) return;
      library().fromTo(list, { scale: 0.86 }, { scale: 1, duration: token("base", 0.32), ease: token("ease-spring", "back.out(1.4)"), clearProps: "transform" });
    },

    /** Late hasta que se le pide parar; latir dos veces el mismo nodo no duplica el latido. */
    pulse(node) {
      if (!node || pulses.has(node) || !active()) return;
      pulses.set(node, library().to(node, { scale: 1.035, duration: token("slow", 0.64), ease: "sine.inOut", yoyo: true, repeat: -1 }));
    },

    stop(node) {
      const tween = node && pulses.get(node);
      if (!tween) return;
      tween.kill();
      library()?.set(node, { clearProps: "transform" });
      pulses.delete(node);
    },

    /** La foto de dónde están `targets` antes de un cambio, para `flip`; `null` si no se anima. */
    capture(targets) {
      const list = nodes(targets);
      return list.length && active() && globalThis.Flip ? globalThis.Flip.getState(list) : null;
    },

    /** Tras el cambio, lo fotografiado viaja desde donde estaba. */
    flip(state, { targets = null } = {}) {
      if (!state || !active()) return;
      globalThis.Flip.from(state, { targets: targets ?? undefined, duration: token("base", 0.32), ease: token("ease", "power3.out"),
        absolute: false, nested: true, prune: true });
    },

    /** Mueve suavemente una propiedad que sigue al cursor (inclinación, paralaje); sin animar, la deja en reposo. */
    follow(node, vars) {
      if (!node) return;
      if (!active()) { library()?.set(node, { clearProps: "transform" }); return; }
      library().to(node, { ...vars, duration: token("fast", 0.16), ease: "power2.out", overwrite: "auto" });
    },
  };
})();
