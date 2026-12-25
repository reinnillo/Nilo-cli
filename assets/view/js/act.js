// Actuar desde la página (IW1, 1.8.0): este navegador, si el propietario lo autorizó, y lo que manda a `/api/act/`.
// La clave se guarda para esta dirección; la cookie que la acompaña no la puede leer este código.

const ACT_KEY = "act-key";
const SETTINGS_FRESH_MS = 9_000;
const CONNECTING_EVERY_MS = 1_200;

async function postAction(name, data = {}) {
  let response;
  try {
    response = await fetch(`/api/act/${name}`, { method: "POST", cache: "no-store", headers: { "Content-Type": "application/json", "X-Nilo-Key": memory.get(ACT_KEY) ?? "" }, body: JSON.stringify(data) });
  } catch { throw new Error(t("La página no llega a Nilo: ábrela otra vez con nilo view.")); }
  const body = await response.json().catch(() => null);
  if (response.ok) return body;
  const error = new Error(body?.error?.message ?? `HTTP ${response.status}`);
  error.code = body?.error?.code;
  throw error;
}

/**
 * Lo que la página sabe de su permiso y de lo que está a medias. Cada acción a
 * medias tiene una clave (`question:…`) y un borrador; se confirma antes de
 * mandarla y su resultado se queda en ella hasta que el estado nuevo la quita.
 */
const acting = {
  live: false,
  authorized: null,
  pairing: { code: "", busy: false, error: null },
  drafts: new Map(),
  /** Cómo está lo que se decide en «Ajustes»: es de la máquina, así que sólo lo recibe un navegador autorizado, y no llega en vivo. */
  settings: { value: null, error: null, at: 0, loading: false },
  /** Conectar el chat paso a paso (CV1, 1.8.0): lo que dice Nilo de la conexión a medias. Lo que se escribe en ella no se guarda aquí. */
  connecting: { value: null, error: null, busy: false, timer: null },
  /** ¿Se puede actuar sobre lo que se ve? Ni en la copia ni mirando el pasado. */
  able(ctx) { return this.live && this.authorized === true && !ctx.past; },
  draft(key) { return this.drafts.get(key) ?? {}; },
  update(key, change) { this.drafts.set(key, { ...this.draft(key), ...change }); },
  async check() {
    if (!memory.get(ACT_KEY)) { this.authorized = false; return; }
    this.authorized = (await postAction("status").catch(() => null))?.authorized === true;
  },
  async pair(code) {
    this.pairing = { code, busy: true, error: null };
    try {
      memory.set(ACT_KEY, (await postAction("pair", { code })).key);
      // Sin almacenamiento, la clave no se guarda y el navegador no queda autorizado: se dice, y no se da por hecho.
      await this.check();
      this.pairing = { code: "", busy: false, error: this.authorized ? null : t("Tu navegador no deja guardar nada de esta página, así que no puede recordar el permiso.") };
    } catch (error) { this.pairing = { code: "", busy: false, error: error.message }; }
  },
  async forget() {
    await postAction("forget").catch(() => {});
    memory.set(ACT_KEY, "");
    this.authorized = false;
    this.drafts.clear();
  },
  /** Los ajustes, pedidos otra vez si llevan un rato; al llegar, repinta sólo si cambiaron. */
  wantSettings(ctx) {
    const { settings } = this;
    if (this.able(ctx) && !settings.loading && Date.now() - settings.at > SETTINGS_FRESH_MS) {
      settings.loading = true;
      const before = JSON.stringify([settings.value, settings.error]);
      postAction("settings").then(({ result }) => { settings.value = result; settings.error = null; if (result.connecting && !this.connecting.value) this.connectingIs(result.connecting, ctx); }, (error) => {
        settings.error = error.message;
        if (error.code === "VIEW-BROWSER-NOT-ALLOWED") this.authorized = false;
      }).then(() => { settings.loading = false; settings.at = Date.now(); if (JSON.stringify([settings.value, settings.error]) !== before) ctx.repaint(); });
    }
    return settings;
  },
  /** Lo nuevo de la conexión a medias; mientras siga, se vuelve a preguntar, y eso la mantiene viva. */
  connectingIs(value, ctx, { quiet = false } = {}) {
    const { connecting } = this;
    clearTimeout(connecting.timer);
    const before = JSON.stringify(connecting.value);
    const turn = connecting.value?.ask?.turn;
    const going = ["working", "asking"].includes(value?.status);
    if (going) connecting.timer = setTimeout(() => this.connectingAsk("chat:connecting", {}, ctx, { quiet: true }), CONNECTING_EVERY_MS);
    connecting.value = going ? value : null;
    if (value?.status === "failed") connecting.error = value.error;
    if (value?.status === "connected") { this.settings.at = 0; toast(t`${value.result.name} está conectado: ya puedes escribirle a Nilo`); }
    if (!quiet || JSON.stringify(connecting.value) !== before) ctx.repaint();
    // Una pregunta nueva llega sola: el foco va a ella, una vez.
    if (value?.ask && value.ask.turn !== turn) focusDecision();
  },
  async connectingAsk(name, data, ctx, { quiet = false } = {}) {
    const { connecting } = this;
    const session = connecting.value?.session;
    try {
      const { result } = await postAction(name, { session, ...data });
      if (connecting.value?.session !== session) return;
      this.connectingIs(name === "chat:cancel" ? null : result, ctx, { quiet });
    } catch (error) {
      if (connecting.value?.session !== session) return;
      connecting.error = error.message;
      if (error.code === "VIEW-BROWSER-NOT-ALLOWED") this.authorized = false;
      this.connectingIs(null, ctx);
    }
  },
  /** Manda la acción de `key`. Si el permiso ya no vale, la página vuelve a ofrecer autorizarse. */
  async send(key, name, data) {
    this.update(key, { busy: true, error: null });
    try {
      const { result } = await postAction(name, data);
      this.update(key, { busy: false, confirm: false, done: true });
      return result;
    } catch (error) {
      if (error.code === "VIEW-BROWSER-NOT-ALLOWED") this.authorized = false;
      this.update(key, { busy: false, confirm: false, error: error.message });
      return null;
    }
  },
};

/** Cómo autorizar este navegador, donde haya algo que hacer con él. */
function pairingCard(what) {
  if (!acting.live || acting.authorized !== false) return "";
  const { busy, error, code } = acting.pairing;
  return `<form class="card pairing" data-key="pairing" data-form="pair">
    <div class="row"><b>${icon("check")} ${esc(what)}</b></div>
    <p class="small">${t("Nilo sólo obedece al navegador que tú autorizas. Escribe esto en tu terminal, dentro del proyecto, y copia aquí el código que te da:")}</p>
    ${commandBox("nilo view:allow")}
    <div class="row"><label class="small" for="pair-code">${t("Código")}</label>
      <input id="pair-code" name="code" class="field code" inputmode="numeric" autocomplete="one-time-code" maxlength="9" placeholder="123 456" value="${esc(code)}" ${busy ? "disabled" : ""} required>
      <button class="button primary" type="submit" ${busy ? "disabled" : ""}>${busy ? t("Comprobando…") : t("Autorizar este navegador")}</button></div>
    ${error ? `<p class="small problem" role="alert">${icon("alert")} ${esc(error)}</p>` : ""}
  </form>`;
}

/** Que este navegador puede actuar, y cómo dejar de autorizarlo. */
const allowedLine = () => (acting.live && acting.authorized
  ? `<p class="muted small allowed">${t`${icon("check")} Este navegador puede contestar y decidir por ti en este proyecto.`} <button class="link-button small" type="button" data-action="forget">${t("Dejar de autorizarlo")}</button></p>` : "");

/** Leer lo que se va a hacer y confirmarlo: la misma caja en una pregunta y en un ajuste. */
const confirmBox = (key, text, { busy = false, label = t("Confirmar"), back = t("Cambiar") } = {}) => `<div class="confirm" role="group" aria-label="${esc(label)}">${text}
      <div class="row"><button class="button primary" type="button" data-do="send" data-act="${esc(key)}" data-focus ${busy ? "disabled" : ""}>${busy ? t("Guardando…") : esc(label)}</button>
      <button class="button" type="button" data-do="back" data-act="${esc(key)}" ${busy ? "disabled" : ""}>${esc(back)}</button></div></div>`;

/**
 * Las decisiones que se ven ahora (IW4, 1.8.0), por su clave: qué acción mandan,
 * con qué datos y qué se lee antes de confirmar. Las declara la vista al
 * pintarse, así que lo que se confirma es siempre lo que está a la vista.
 */
const decisions = new Map();

/**
 * Un ajuste que se cambia: su botón y, al pulsarlo, lo que va a pasar con
 * «Confirmar». `data(borrador)` son los datos de la acción, `problem(borrador)`
 * lo que falta elegir y, con `preview`, `effect` recibe además lo que contesta
 * la acción sin cambiar nada. `after(resultado, ctx)` son los avisos que deja.
 */
function decision(key, { label, name, data = () => ({}), effect, problem = () => null, preview = false, after = () => [], done = t("Hecho"), primary = false }) {
  decisions.set(key, { name, data, problem, preview, after, done });
  const draft = acting.draft(key);
  if (draft.confirm || draft.busy) return confirmBox(key, effect(draft, draft.preview).map((line) => `<p>${line}</p>`).join(""), { busy: draft.busy, label, back: t("Cancelar") });
  const notes = (draft.notes ?? []).map((note) => `<p class="small muted" role="status">${icon("alert")} ${esc(note)}</p>`).join("");
  return `${draft.error ? `<p class="small problem" role="alert">${icon("alert")} ${esc(draft.error)}</p>` : ""}${notes}
    <button class="button ${primary ? "primary" : ""}" type="button" data-do="ask" data-act="${esc(key)}" ${draft.asking ? "disabled" : ""}>${draft.asking ? "Mirando…" : esc(label)}</button>`;
}

/** Una casilla del borrador de `key`: lo marcado, o lo que ya estaba si aún no se tocó. */
const markedIn = (key, now) => acting.draft(key).choice ?? now;
const checkbox = (key, value, text, now) => `<label class="row check"><input type="checkbox" data-do="mark" data-act="${esc(key)}" value="${esc(value)}" data-now="${esc(JSON.stringify(now))}" ${markedIn(key, now).includes(value) ? "checked" : ""}> <span>${text}</span></label>`;

/** Lo que hace un botón o una casilla de un ajuste. */
async function decide(kind, key, value, ctx, { now = [] } = {}) {
  const entry = decisions.get(key);
  if (!entry) return;
  if (kind === "mark") { const marked = markedIn(key, now); acting.update(key, { choice: marked.includes(value) ? marked.filter((other) => other !== value) : [...marked, value], error: null, notes: [] }); return; }
  if (kind === "back") { acting.update(key, { confirm: false }); ctx.repaint(); return; }
  if (kind === "ask") {
    const missing = entry.problem(acting.draft(key));
    if (missing) { acting.update(key, { error: missing }); ctx.repaint(); return; }
    acting.update(key, { asking: entry.preview, confirm: !entry.preview, error: null, notes: [], preview: null });
    ctx.repaint();
    if (!entry.preview) return;
    try { acting.update(key, { preview: (await postAction(entry.name, { ...entry.data(acting.draft(key)), preview: true })).result, asking: false, confirm: true }); } catch (error) {
      if (error.code === "VIEW-BROWSER-NOT-ALLOWED") acting.authorized = false;
      acting.update(key, { asking: false, error: error.message });
    }
    ctx.repaint();
    focusDecision();
    return;
  }
  if (kind !== "send") return;
  const sending = acting.send(key, entry.name, entry.data(acting.draft(key)));
  ctx.repaint();
  const result = await sending;
  if (acting.draft(key).done) {
    acting.drafts.delete(key);
    const notes = entry.after(result, ctx).filter(Boolean);
    if (notes.length) acting.update(key, { notes });
    toast(entry.done);
  }
  acting.settings.at = 0;
  ctx.repaint();
}

/** El foco, en lo que toca decidir: el botón que se pulsó ya no está. */
const focusDecision = () => $("main [data-focus]")?.focus();
