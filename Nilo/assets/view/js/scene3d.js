// Las escenas 3D desde la vista (R1, 22.4.0). Una vista marca dónde va una escena con un contenedor
// `[data-stage="nombre"]` de marcado estable; tras cada repintado, `sync` monta el escenario en los contenedores que
// entraron, lo actualiza sólo si cambió la huella de alguna de sus secciones y libera los que salieron. Three y las
// escenas viven en módulos ES (`/scene/index.js`) que se cargan con `import()` la primera vez que hace falta: sin una
// escena a la vista, o en 2D, no se descarga nada.

const scene3d = (() => {
  const PREFERENCE = "dimension";
  /** Lo que dice la vista cuando va en 2D sin haberlo elegido. */
  const UNAVAILABLE = Object.freeze({
    copy: "Esta copia va en 2D: las escenas 3D sólo se ven con nilo view.",
    webgl: "Este navegador no puede pintar WebGL: las escenas van en 2D.",
    context: "La escena 3D perdió el contexto gráfico y no volvió: la vista sigue en 2D.",
  });
  /** Contenedor → `{ stage, kind, prints, pending }`. */
  const mounted = new Map();
  let module = null;
  let loader = () => import("/scene/index.js");
  let fallback = null;

  const reducedMotion = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

  /** Si este navegador puede pintar WebGL: un lienzo de prueba que pide su contexto. */
  let webglCache = null;
  function webgl() {
    if (webglCache === null) {
      const canvas = document.createElement("canvas");
      webglCache = Boolean(canvas.getContext?.("webgl2") ?? canvas.getContext?.("webgl"));
    }
    return webglCache;
  }

  /**
   * Por qué no hay 3D, o `null` si puede haberlo: la copia exportada no lleva los módulos de las escenas y un
   * navegador sin WebGL no puede pintarlas.
   */
  function unavailable(source) {
    if (!source.live) return "copy";
    if (fallback) return fallback;
    if (!webgl()) return "webgl";
    return null;
  }

  /**
   * Si las escenas se ven en 3D: el conmutador elegido o, sin elegir, 3D salvo con «reducir movimiento». Con
   * «reducir movimiento» y 3D elegido a mano, cada escena es un cuadro estático.
   */
  function enabled(source) {
    if (unavailable(source)) return false;
    const chosen = memory.get(PREFERENCE);
    return chosen ? chosen === "3d" : !reducedMotion();
  }

  function release(container) {
    const entry = mounted.get(container);
    entry?.stage?.dispose();
    if (entry) entry.released = true;
    mounted.delete(container);
  }

  const TONES = ["ready", "active", "waiting", "blocked", "done", "muted", "accent"];

  /**
   * Cómo se ve cada estado en 3D: los mismos tonos y etiquetas que la vista 2D (las tablas de `format.js`) y los
   * colores de los tokens del tema que se ve ahora. Las escenas no tienen su propia tabla de estados.
   */
  function look() {
    const style = getComputedStyle(document.documentElement);
    return {
      colors: Object.fromEntries(TONES.map((tone) => [tone, style.getPropertyValue(`--${tone}`).trim() || "#8a93a0"])),
      unitTone: toneOfUnit,
      unitLabel: (status) => meta(UNIT_STATUS, status).label,
      externalTone: (status) => meta(EXTERNAL_RUN_STATUS, status).tone,
      externalLabel: (status) => meta(EXTERNAL_RUN_STATUS, status).label,
      roleLabel,
      runTone: (state) => meta(RUN_STATE, state).tone,
      runLabel: (state) => meta(RUN_STATE, state).label,
    };
  }

  /** La huella de lo que pinta una escena: sus secciones del modelo y los colores del tema. */
  const printsOf = (view, sections) => [...sections.map((section) => view.section_hash?.[section] ?? ""), JSON.stringify(look().colors)].join(":");
  const dataOf = (container, view) => ({ view, look: look(), unit: container.dataset.unit ?? null });

  async function mount(container, ctx, onLost) {
    const entry = { kind: container.dataset.stage, stage: null, prints: null, released: false };
    mounted.set(container, entry);
    module ??= await loader();
    if (entry.released || !container.isConnected) return;
    const host = container.querySelector(".stage-canvas") ?? container;
    entry.prints = printsOf(ctx.view, module.sections(entry.kind));
    try {
      entry.stage = module.open(host, entry.kind, dataOf(container, ctx.view), {
        reduced: reducedMotion(),
        onPick: (item) => { if (item.href) location.hash = item.href; },
        onLost: () => { fallback = "context"; onLost(); },
      });
    } catch (error) {
      // El renderizador no arrancó (el navegador anuncia WebGL pero no da contexto): la vista vuelve a 2D y dice por qué.
      console.warn("Nilo: la escena 3D no arrancó, la vista sigue en 2D", error);
      fallback = "webgl";
      mounted.delete(container);
      onLost();
    }
  }

  return {
    PREFERENCE,
    look,
    /**
     * El sitio de una escena en una vista: marcado estable, para que repintar no lo reemplace, y el enlace a su
     * equivalente 2D (A1, 22.4.0), el elemento `[data-twin="twin"]` de la misma vista, que dice lo mismo sin WebGL.
     */
    card({ kind, title, hint, section, twin, twinLabel, unit = null }) {
      return `<section class="card section stage-card" data-key="stage:${esc(kind)}${unit ? `:${esc(unit)}` : ""}" data-section="${esc(section)}">
        <div class="card-head"><h2>${esc(title)}</h2><span class="muted small">${esc(hint)}</span><span class="spacer"></span>
          <button class="link-button small" type="button" data-action="see-2d" data-twin="${esc(twin)}">${esc(twinLabel)}</button></div>
        <div class="stage" data-stage="${esc(kind)}"${unit ? ` data-unit="${esc(unit)}"` : ""}><div class="stage-canvas"></div></div>
      </section>`;
    },
    /**
     * El conmutador 2D/3D de una vista (A1, 22.4.0) o, si no puede haber 3D, por qué va en 2D: la copia exportada,
     * un navegador sin WebGL o un contexto gráfico que se perdió y no volvió.
     */
    switcher(source) {
      const reason = unavailable(source);
      if (reason) return `<p class="dimension-note small muted" data-dimension="2d">${icon("alert")}${esc(UNAVAILABLE[reason])}</p>`;
      const on = enabled(source);
      return `<button class="filter dimension-toggle" type="button" data-action="dimension" aria-pressed="${on}" title="Ver las escenas en ${on ? "2D" : "3D"}">${on ? "3D" : "2D"}</button>`;
    },
    unavailable,
    enabled,
    /** Cambia el conmutador 2D/3D y lo recuerda. */
    toggle(source) {
      const next = enabled(source) ? "2d" : "3d";
      memory.set(PREFERENCE, next);
      return next;
    },
    /** Tras repintar: libera lo que salió, monta lo que entró y actualiza lo que cambió. */
    async sync(root, ctx) {
      for (const container of [...mounted.keys()]) if (!container.isConnected) release(container);
      if (!enabled(ctx.source)) { for (const container of [...mounted.keys()]) release(container); return; }
      const pending = [];
      for (const container of root.querySelectorAll("[data-stage]")) {
        const entry = mounted.get(container);
        if (!entry) { pending.push(mount(container, ctx, () => ctx.repaint())); continue; }
        if (!entry.stage) continue;
        const prints = printsOf(ctx.view, module.sections(entry.kind));
        if (prints !== entry.prints) { entry.prints = prints; entry.stage.update(dataOf(container, ctx.view)); }
      }
      await Promise.all(pending);
    },
    /** Cuántos escenarios hay montados: para la prueba de fugas. */
    get size() { return mounted.size; },
    /** Para la prueba: otro cargador de las escenas. */
    useLoader(next) { loader = next; module = null; },
  };
})();
