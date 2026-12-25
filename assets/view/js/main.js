// Arranque de la vista (I1, 18.1.0): cabecera, pestañas, rutas por hash, en vivo, tema y teclado.

const ROUTES = [
  { id: "ahora", label: t("Ahora"), icon: "home", view: () => NowView },
  { id: "trabajo", label: t("Trabajo"), icon: "layers", view: () => WorkView },
  { id: "agentes", label: t("Agentes"), icon: "users", view: () => AgentsView },
  { id: "observatorio", label: t("Observatorio"), icon: "chart", view: () => ObservatoryView },
  { id: "actividad", label: t("Actividad"), icon: "pulse", view: () => ActivityView },
  { id: "decisiones", label: t("Decisiones"), icon: "scale", view: () => DecisionsView },
  { id: "ficheros", label: t("Ficheros"), icon: "folder", view: () => FilesView },
  { id: "ajustes", label: t("Ajustes"), icon: "gear", view: () => SettingsView },
];

const app = document.getElementById("app");
const source = createSource();
const state = { view: null, activity: [], files: null, liveState: source.live ? "connecting" : "static", lastVisit: memory.get("visit"), error: null,
  seq: 0, changes: [], travelling: false, at: null };
memory.set("visit", new Date().toISOString());

function route() {
  const [path, query = ""] = location.hash.replace(/^#\/?/, "").split("?");
  const found = ROUTES.find((entry) => entry.id === path) ?? ROUTES[0];
  return { ...found, params: new URLSearchParams(query) };
}

/** Cambia la ruta conservando los parámetros que no se tocan. */
function navigate(id, params = {}) {
  const query = new URLSearchParams(Object.entries(params).filter(([, value]) => value !== null && value !== undefined && value !== ""));
  location.hash = `#/${id}${query.toString() ? `?${query}` : ""}`;
}

/** Lo registrado después de la visita anterior; sin ella (primera vez o sin almacenamiento), nada es nuevo. */
const isNew = (iso) => Boolean(state.lastVisit && iso && iso > state.lastVisit);
/**
 * Lo que se pinta: el modelo de ahora o, con la máquina del tiempo en un
 * instante (T2, 22.3.0), el de entonces y la actividad hasta ese instante. Se
 * calcula una vez por modelo, actividad e instante.
 */
let shownCache = null;
function shown() {
  if (!state.at || !state.view) return { view: state.view, activity: state.activity, past: false };
  if (shownCache?.view !== state.view || shownCache?.activity !== state.activity || shownCache?.at !== state.at) {
    shownCache = { view: state.view, activity: state.activity, at: state.at,
      shown: { view: rewind(state.view, state.activity, state.at), activity: state.activity.filter((entry) => entry.at <= state.at), past: true } };
  }
  return shownCache.shown;
}
const context = () => ({ ...state, ...shown(), route: route(), source, navigate, isNew, repaint: () => render() });

function badges() {
  const { view, activity } = shown();
  if (!view) return {};
  const open = view.agents.delegations.filter((delegation) => delegation.status === "DISPATCHED").length;
  const fresh = activity.filter((entry) => isNew(entry.at)).length;
  return {
    ahora: view.now.signals.blockers ? { value: view.now.signals.blockers, tone: "blocked" } : null,
    agentes: open ? { value: open, tone: "active" } : null,
    actividad: fresh ? { value: fresh, tone: "accent" } : null,
    decisiones: view.gate.pending ? { value: view.gate.pending, tone: "waiting" } : null,
  };
}

function shell() {
  const { view, past } = shown();
  const current = route();
  const marks = badges();
  const live = source.live
    ? { live: t("En vivo"), connecting: t("Conectando…"), error: t("Sin conexión") }[state.liveState]
    : t`Copia · ${new Date(source.exportedAt).toLocaleString(pageLocale, { dateStyle: "short", timeStyle: "short" })}`;
  return `<header class="topbar" data-key="topbar" data-keyed><div class="topbar-inner" data-keyed>
      <div class="brand">
        <span class="brand-mark" aria-hidden="true">N</span>
        <span class="brand-name">${esc(view?.project.name ?? "Nilo")}</span>
        <span class="brand-sub">${view ? t`estado de ${timeTag(view.generated_at)}` : ""}</span>
        <span class="brand-tools">
          <span class="live" data-state="${source.live ? state.liveState : "static"}"><span class="live-dot"></span>${esc(live)}</span>
          ${source.live ? `<button class="icon-button" type="button" data-action="refresh" aria-label="${t("Actualizar ahora")}" title="${t("Actualizar ahora")}">${icon("refresh")}</button>` : ""}
          <button class="icon-button" type="button" data-action="travel" aria-pressed="${state.travelling}" aria-controls="timebar" aria-label="${t("Máquina del tiempo")}" title="${t("Máquina del tiempo")}">${icon("clock")}</button>
          <button class="icon-button" type="button" data-action="theme" aria-label="${t("Cambiar tema claro u oscuro")}" title="${t("Tema")}">${icon(darkTheme() ? "sun" : "moon")}</button>
        </span>
      </div>
      <nav class="tabs" aria-label="${t("Secciones")}">${ROUTES.map((entry, index) => {
        const mark = marks[entry.id];
        const here = entry.id === current.id;
        return `<a class="tab" href="#/${entry.id}" ${here ? 'aria-current="page"' : ""} title="${esc(entry.label)} (${index + 1})">${icon(entry.icon)}${esc(entry.label)}${mark ? `<span class="badge tone-${mark.tone}">${mark.value}</span>` : ""}${here ? '<span class="tab-indicator" data-flip-id="tab-indicator" aria-hidden="true"></span>' : ""}</a>`;
      }).join("")}</nav>
      ${past ? `<div class="past-banner">${icon("clock")}<span>${t("Así estaba el proyecto el")} <b>${esc(fullDate(state.at))}</b>${t(": las units, las delegaciones y las preguntas, como entonces; el siguiente paso y los totales son los de ahora.")}</span>
        <button class="button" type="button" data-action="now">${t("Volver a ahora")}</button></div>` : ""}
      ${view && state.error ? `<div class="past-banner" data-notice="error">${icon("alert")}<span>${t`No se pudo leer el estado nuevo, y ves el anterior: ${esc(state.error)}`}</span></div>` : ""}
      ${view && state.polling ? `<div class="past-banner" data-notice="polling">${icon("clock")}<span>${esc(state.polling.message)}</span></div>` : ""}
    </div></header>
    <main id="main" data-key="main" tabindex="-1"></main>`;
}

/** Lo escrito en la búsqueda de la vista, para filtrar también lo que entra al repintar. */
const searchTerm = () => ($("main .search")?.value ?? "").trim().toLowerCase();

/**
 * Repinta por sección (R2, 22.3.0): la cabecera y cada sección de la vista se
 * comparan por su clave y su huella, y sólo se reemplaza lo que cambió. Lo que
 * se conserva mantiene su foco, su scroll y lo escrito; lo que entra recupera lo
 * abierto o cerrado por su `data-key` y el filtro de la búsqueda.
 */
let mountedRoute = null;
function render({ changed = [] } = {}) {
  if (!state.view) {
    mountedRoute = null;
    setHtml(app, state.error ? `<main><div class="empty">${t`${icon("alert")} No se pudo leer el estado: ${esc(state.error)}`}</div></main>` : t('<p class="boot">Cargando el estado de Nilo…</p>'));
    return;
  }
  const open = new Set($$("details[data-key][open]").map((node) => node.dataset.key));
  const closed = new Set($$("details[data-key]:not([open])").map((node) => node.dataset.key));
  // El indicador de la pestaña viaja de la anterior a la nueva (M2, 22.3.0).
  const indicator = motion.capture($(".tab-indicator"));
  patchChildren(app, shell());
  if (mountedRoute !== route().id) motion.flip(indicator, { targets: $(".tab-indicator") });
  app.removeAttribute("aria-busy");
  const current = route();
  const view = current.view();
  const main = $("#main");
  const entered = mountedRoute !== current.id;
  if (entered) main.replaceChildren();
  const fresh = patchChildren(main, view.render(context()));
  for (const node of fresh.flatMap((root) => within("details[data-key]", root))) {
    if (open.has(node.dataset.key)) node.open = true;
    if (closed.has(node.dataset.key)) node.open = false;
  }
  if (!entered && searchTerm()) view.search?.(main, searchTerm());
  // Al cambiar de vista, su contenido entra escalonado; en vivo, destella sólo lo que entró en una sección que cambió (M2, 22.3.0).
  micro.settle(fresh, main);
  // Una vista puede entrar a su manera (Actividad, escalonada y con el scroll); si no, sus secciones entran escalonadas.
  if (entered) view.enter ? view.enter(main, context()) : motion.enter([...main.children], { stagger: true });
  else motion.flash(changedNodes(fresh, changed));
  mountedRoute = current.id;
  view.settled?.(main, context(), { fresh, entered });
  syncTimebar();
}

async function load({ view = true, activity = true } = {}) {
  try {
    const [nextView, nextActivity] = await Promise.all([view ? source.view() : state.view, activity ? source.activity() : state.activity]);
    state.view = nextView;
    state.activity = nextActivity;
    if (route().id === "ficheros" && view) state.files = await source.files();
    state.error = null;
  } catch (error) {
    state.error = error.message;
  }
}

/** Cuántos cambios recientes se ven en la banda en vivo. */
const RECENT_CHANGES = 6;

/**
 * La banda de cambios (E1, 22.2.0): fuera de `#app`, para que repintar la vista
 * no la reemplace y un lector de pantalla anuncie sólo lo que llega.
 */
function changesBand() {
  let band = document.getElementById("live-changes");
  if (!band) {
    band = document.createElement("aside");
    band.id = "live-changes";
    band.className = "live-changes";
    band.setAttribute("aria-live", "polite");
    band.setAttribute("aria-label", t("Cambios en vivo"));
    document.body.append(band);
  }
  return band;
}

function renderChanges() {
  const band = changesBand();
  band.hidden = !state.changes.length;
  setHtml(band, state.changes.length ? `<div class="live-changes-head">${icon("pulse")}<b>${t("Último cambio")}</b> ${timeTag(state.changes[0].at)}
      <button class="icon-button" type="button" data-action="dismiss-changes" aria-label="${t("Ocultar los cambios")}" title="${t("Ocultar")}">${icon("close")}</button></div>
    <ul>${state.changes.map((change) => `<li><a href="${esc(changeHref(change))}">${esc(changeText(change))}</a></li>`).join("")}</ul>` : "");
}

/** Los instantes de la actividad, de lo más antiguo a lo más reciente: las paradas del deslizador. */
const instants = () => [...new Set(state.activity.map((entry) => entry.at))].sort();

/**
 * La máquina del tiempo (T2, 22.3.0): un deslizador sobre la actividad, fuera
 * de `#app` para que repintar no lo reemplace mientras se arrastra. Su última
 * parada es «ahora»; cada una de las anteriores, un instante de la actividad.
 */
function timebar() {
  let bar = document.getElementById("timebar");
  if (!bar) {
    bar = document.createElement("aside");
    bar.id = "timebar";
    bar.className = "timebar";
    bar.hidden = true;
    bar.setAttribute("aria-label", t("Máquina del tiempo"));
    bar.innerHTML = `<label class="timebar-label" for="timebar-range">${t`${icon("clock")}Máquina del tiempo`}</label>
      <input id="timebar-range" type="range" min="0" step="1">
      <output class="timebar-at" for="timebar-range"></output>
      <button class="button" type="button" data-action="now">${t("Ahora")}</button>`;
    document.body.append(bar);
    $("input", bar).addEventListener("input", (event) => {
      const stops = instants();
      const index = Number(event.target.value);
      state.at = index >= stops.length ? null : stops[index];
      render();
    });
  }
  return bar;
}

function syncTimebar() {
  if (!state.travelling && !document.getElementById("timebar")) return;
  const bar = timebar();
  bar.hidden = !state.travelling;
  const stops = instants();
  const input = $("input", bar);
  input.max = String(stops.length);
  input.value = String(state.at ? Math.max(0, stops.indexOf(state.at)) : stops.length);
  const text = state.at ? fullDate(state.at) : t("ahora");
  input.setAttribute("aria-valuetext", text);
  $("output", bar).textContent = text;
}

/** La actividad, la última pedida gana: una respuesta que llega tarde no pisa a la siguiente. */
let activityRequest = 0;
async function refreshActivity() {
  const mine = ++activityRequest;
  try {
    const activity = await source.activity();
    if (mine !== activityRequest) return false;
    state.activity = activity;
    return true;
  } catch (error) {
    state.error = error.message;
    return false;
  }
}

/**
 * El canal en vivo. `ready` trae el modelo entero y su número de orden; cada
 * `update`, el contenido de las secciones que cambiaron y los cambios de estado.
 * Un aviso con un número ya visto no se aplica: lo que se pinta es siempre lo
 * último que calculó el servidor, sin volver a pedir el modelo.
 */
function connect() {
  const events = source.events();
  if (!events) return;
  events.addEventListener("ready", async (event) => {
    const data = JSON.parse(event.data);
    const first = !state.view;
    state.view = data.view;
    state.seq = data.seq ?? 0;
    state.error = null;
    state.polling = data.polling ?? null;
    state.liveState = "live";
    // El primer modelo no se pudo leer al abrir y ahora sí: la actividad tampoco se leyó.
    if (first) await refreshActivity();
    render();
  });
  // Sin vigilancia del sistema, los cambios llegan cada pocos segundos: se dice (IW3, 1.8.0).
  events.addEventListener("polling", (event) => { state.polling = JSON.parse(event.data); render(); });
  events.addEventListener("update", async (event) => {
    const data = JSON.parse(event.data);
    if (!state.view || data.seq <= state.seq) return;
    state.seq = data.seq;
    state.view = { ...state.view, ...data.content, generated_at: data.generated_at, section_hash: data.section_hash };
    state.error = null;
    if (data.changes?.length) {
      state.changes = [...data.changes.map((change) => ({ ...change, at: data.generated_at })).reverse(), ...state.changes].slice(0, RECENT_CHANGES);
      renderChanges();
    }
    render({ changed: data.sections });
    if (data.sections.includes("activity") && await refreshActivity()) render({ changed: ["activity"] });
  });
  events.addEventListener("build-error", (event) => { state.error = JSON.parse(event.data).message; render(); });
  events.onerror = () => { state.liveState = "error"; render(); };
}

/** El tema que se ve: el elegido a mano o, si no, el del sistema. */
const darkTheme = () => {
  const chosen = document.documentElement.dataset.theme;
  return chosen ? chosen === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
};

function toggleTheme() {
  const root = document.documentElement;
  root.dataset.theme = darkTheme() ? "light" : "dark";
  memory.set("theme", root.dataset.theme);
  render();
}

/** Una acción de la vista (IW1, 1.8.0). El foco pasa a lo que toca decidir: el botón que se pulsó ya no está. */
async function act(kind, key, value, options) {
  const working = route().view().act?.(kind, key, value, context(), options);
  focusDecision();
  await working;
}

function bindGlobal() {
  document.addEventListener("click", async (event) => {
    const copy = event.target.closest("[data-copy]");
    if (copy) { event.preventDefault(); await copyText(copy.dataset.copy, copy.parentElement.querySelector("code")); return; }
    const action = event.target.closest("[data-action]")?.dataset.action;
    if (action === "theme") toggleTheme();
    if (action === "refresh") { acting.settings.at = 0; await load(); render(); }
    if (action === "dismiss-changes") { state.changes = []; renderChanges(); }
    if (action === "travel") { state.travelling = !state.travelling; if (!state.travelling) state.at = null; render(); if (state.travelling) $("#timebar input")?.focus(); }
    if (action === "now") { state.at = null; render(); }
    if (action === "forget") { await acting.forget(); render(); }
    const button = event.target.closest("button[data-do]");
    if (button) await act(button.dataset.do, button.dataset.act, button.value);
  });
  // La búsqueda y los controles de la vista, delegados: un nodo conservado al repintar no acumula manejadores.
  document.addEventListener("input", (event) => {
    if (event.target.matches?.("main .search")) route().view().search?.($("#main"), searchTerm());
  });
  document.addEventListener("change", (event) => {
    if (event.target.matches?.("input[data-do]")) { act(event.target.dataset.do, event.target.dataset.act, event.target.value, { now: JSON.parse(event.target.dataset.now ?? "[]") }); return; }
    if (event.target.closest?.("main")) route().view().change?.(event.target, context());
  });
  document.addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.target;
    const written = Object.fromEntries(new FormData(form));
    if (form.dataset.form === "pair") { const pairing = acting.pair(written.code); render(); await pairing; render(); $("#pair-code")?.focus(); return; }
    await act(form.dataset.form, form.dataset.act, written[form.dataset.form] ?? "");
  });
  document.addEventListener("keydown", (event) => {
    // La paleta de comandos (P1, 22.3.0): Ctrl+K o ⌘K la abre y la cierra; mientras está abierta, sus teclas son suyas.
    if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "k") {
      event.preventDefault();
      if (palette.isOpen) palette.close();
      else palette.open({ routes: ROUTES, view: state.view, files: state.files, loadFiles: async () => (state.files = await source.files()) });
      return;
    }
    if (palette.isOpen || event.altKey || event.ctrlKey || event.metaKey) return;
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName ?? "");
    if (event.key === "Escape") { document.activeElement?.blur?.(); route().view().escape?.(context()); return; }
    if (typing) return;
    if (Number(event.key) >= 1 && Number(event.key) <= ROUTES.length) { navigate(ROUTES[Number(event.key) - 1].id); event.preventDefault(); }
    if (event.key === "/") { const search = $("main .search"); if (search) { search.focus(); event.preventDefault(); } }
  });
  addEventListener("hashchange", async () => {
    if (route().id === "ficheros" && !state.files) state.files = await source.files().catch(() => []);
    render();
    if (!route().params.toString()) scrollTo(0, 0);
  });
  // Los «hace x min» se mueven solos.
  setInterval(() => { for (const node of $$("time[datetime]")) node.textContent = ago(node.getAttribute("datetime")); }, 30_000);
  // Una vista con algo que avanza con el reloj (las delegaciones abiertas en Agentes) se repinta sola; sólo entra lo que cambió (M3, 22.3.0).
  setInterval(() => { if (source.live && state.view && route().view().ticking?.(context())) render(); }, 10_000);
  bindTips(document.body);
  depth.bind(document);
}

(async () => {
  const theme = memory.get("theme");
  if (theme === "dark" || theme === "light") document.documentElement.dataset.theme = theme;
  bindGlobal();
  render();
  // Si este navegador puede actuar (IW1, 1.8.0): sólo la página servida lo pregunta; la copia nunca actúa.
  acting.live = source.live;
  await Promise.all([load(), source.live ? acting.check() : null]);
  render();
  connect();
})();
