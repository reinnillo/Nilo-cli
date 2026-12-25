// Actuar desde la página (IW1, 1.8.0): este navegador, si el propietario lo autorizó, y lo que manda a `/api/act/`.
// La clave se guarda para esta dirección; la cookie que la acompaña no la puede leer este código.

const ACT_KEY = "act-key";

async function postAction(name, data = {}) {
  let response;
  try {
    response = await fetch(`/api/act/${name}`, { method: "POST", cache: "no-store", headers: { "Content-Type": "application/json", "X-Nilo-Key": memory.get(ACT_KEY) ?? "" }, body: JSON.stringify(data) });
  } catch { throw new Error("La página no llega a Nilo: ábrela otra vez con nilo view."); }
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
      this.pairing = { code: "", busy: false, error: this.authorized ? null : "Tu navegador no deja guardar nada de esta página, así que no puede recordar el permiso." };
    } catch (error) { this.pairing = { code: "", busy: false, error: error.message }; }
  },
  async forget() {
    await postAction("forget").catch(() => {});
    memory.set(ACT_KEY, "");
    this.authorized = false;
    this.drafts.clear();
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
    <p class="small">Nilo sólo obedece al navegador que tú autorizas. Escribe esto en tu terminal, dentro del proyecto, y copia aquí el código que te da:</p>
    ${commandBox("nilo view:allow")}
    <div class="row"><label class="small" for="pair-code">Código</label>
      <input id="pair-code" name="code" class="field code" inputmode="numeric" autocomplete="one-time-code" maxlength="9" placeholder="123 456" value="${esc(code)}" ${busy ? "disabled" : ""} required>
      <button class="button primary" type="submit" ${busy ? "disabled" : ""}>${busy ? "Comprobando…" : "Autorizar este navegador"}</button></div>
    ${error ? `<p class="small problem" role="alert">${icon("alert")} ${esc(error)}</p>` : ""}
  </form>`;
}

/** Que este navegador puede actuar, y cómo dejar de autorizarlo. */
const allowedLine = () => (acting.live && acting.authorized
  ? `<p class="muted small allowed">${icon("check")} Este navegador puede contestar por ti en este proyecto. <button class="link-button small" type="button" data-action="forget">Dejar de autorizarlo</button></p>` : "");
