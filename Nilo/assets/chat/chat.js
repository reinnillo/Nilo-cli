// La página de chat propia (WB1, 1.8.0). El HTML de cada mensaje lo hace el servidor, que escapa lo que
// escriben el agente y el propietario; aquí sólo se coloca. Todo lo demás se pone como texto.
// `t` y `pageLocale` los pone delante quien la sirve (`#chat/channel-webchat`), en el idioma del equipo.
const $ = (selector, from = document) => from.querySelector(selector);
const make = (tag, props = {}, ...children) => { const node = Object.assign(document.createElement(tag), props); node.append(...children); return node; };
const memory = {
  get(key) { try { return localStorage.getItem(`nilo-${key}`); } catch { return null; } },
  set(key, value) { try { if (value === null) localStorage.removeItem(`nilo-${key}`); else localStorage.setItem(`nilo-${key}`, value); } catch { /* sin almacén, dura lo que la página */ } },
};
const RETRY_MS = 3_000;
const MAX_PICTURE = 10 * 1024 * 1024;
const GENERAL = "";

const state = { key: memory.get("key"), seq: 0, seen: "", threads: [], messages: new Map(), working: [], open: null, expecting: false, pictures: [], read: JSON.parse(memory.get("read") ?? "{}"), following: 0 };

const wait = (ms) => new Promise((done) => { setTimeout(done, ms); });
const unique = () => [...crypto.getRandomValues(new Uint8Array(16))].map((byte) => byte.toString(16).padStart(2, "0")).join("");

async function post(name, data = {}) {
  const response = await fetch(`/api/${name}`, { method: "POST", cache: "no-store", headers: { "Content-Type": "application/json", "X-Nilo-Key": state.key ?? "" }, body: JSON.stringify(data) });
  const body = await response.json().catch(() => null);
  if (response.ok && body) return body;
  throw Object.assign(new Error(body?.error?.message ?? t("Nilo no contesta ahora.")), { code: body?.error?.code, answered: Boolean(body?.error) });
}

/* Entrar */
function askCode(message = null) {
  state.following += 1;
  $("#app").hidden = true;
  $("#enter").hidden = false;
  const problem = $("#pair .problem");
  problem.hidden = !message;
  problem.textContent = message ?? "";
  // El enlace del código QR lo trae tras `#`: esa parte nunca sale del navegador. Hay que pulsar para gastarlo.
  const given = /^#(\d{6})$/.exec(location.hash)?.[1];
  if (given) $("#code").value = given;
  history.replaceState(null, "", location.pathname);
}

$("#pair").addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = $("#pair button");
  button.disabled = true;
  try {
    const { key } = await post("pair", { code: $("#code").value });
    state.key = key;
    memory.set("key", key);
    $("#code").value = "";
    start();
  } catch (error) { askCode(error.answered ? error.message : t("No llego a Nilo. ¿Sigue abierta la conexión en tu equipo?")); }
  button.disabled = false;
});

/* Lo hablado */
const messagesOf = (thread) => [...state.messages.values()].filter((message) => (message.thread ?? GENERAL) === thread);
const lastOf = (thread) => messagesOf(thread).at(-1);
const titleOf = (thread) => (thread === GENERAL ? "Nilo" : state.threads.find((entry) => entry.id === thread)?.title ?? t("Conversación"));
const unread = (thread) => { const last = messagesOf(thread).findLast((message) => message.from === "nilo"); return Boolean(last) && Number(last.id.slice(1)) > (state.read[thread] ?? 0); };
const markRead = () => {
  if (state.open === null || document.hidden) return;
  const last = lastOf(state.open);
  if (last && Number(last.id.slice(1)) > (state.read[state.open] ?? 0)) { state.read[state.open] = Number(last.id.slice(1)); memory.set("read", JSON.stringify(state.read)); }
};

function renderList() {
  const threads = [...state.threads].sort((left, right) => (lastOf(right.id)?.at ?? right.at).localeCompare(lastOf(left.id)?.at ?? left.at)).map((entry) => entry.id);
  if (messagesOf(GENERAL).length) threads.unshift(GENERAL);
  $("#list ul").replaceChildren(...threads.map((thread) => {
    const last = lastOf(thread);
    const button = make("button", { type: "button" }, make("b", { textContent: titleOf(thread) }), make("small", { textContent: state.working.some((entry) => (entry.thread ?? GENERAL) === thread) ? t("Trabajando…") : last ? when(last.at) : "" }));
    if (unread(thread)) button.append(make("span", { className: "new", textContent: t("Nuevo") }));
    if (state.open === thread) button.setAttribute("aria-current", "true");
    button.addEventListener("click", () => openThread(thread));
    return make("li", {}, button);
  }));
  const count = threads.filter(unread).length;
  document.title = count ? `(${count}) Nilo` : "Nilo";
}

function when(at) {
  const date = new Date(at);
  return date.toDateString() === new Date().toDateString() ? date.toLocaleTimeString(pageLocale, { hour: "2-digit", minute: "2-digit" }) : date.toLocaleDateString(pageLocale, { day: "numeric", month: "short" });
}

function messageNode(message) {
  const body = make("div", { className: "body" });
  body.innerHTML = message.html;
  const node = make("article", { className: message.from === "owner" ? "mine" : "his" }, body);
  node.dataset.id = message.id;
  if (message.images) node.append(make("p", { className: "hint", textContent: message.images === 1 ? t("Con una imagen") : t`Con ${message.images} imágenes` }));
  if (message.options) {
    const problem = make("p", { className: "problem", hidden: true });
    const buttons = message.options.map((option) => { const button = make("button", { type: "button", textContent: option.label }); button.addEventListener("click", () => press(message, option, buttons, problem)); return button; });
    node.append(make("div", { className: "options" }, ...buttons), problem);
  }
  node.append(make("time", { dateTime: message.at, textContent: when(message.at) }));
  return node;
}

/** Repinta sólo lo que cambió: lo que se está leyendo no se mueve, y sólo se baja si ya se estaba abajo. */
function renderTalk() {
  const log = $("#log");
  const atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  const messages = state.open === null ? [] : messagesOf(state.open);
  const shown = new Map([...log.children].map((node) => [node.dataset.id, node]));
  const wanted = messages.map((message) => { const node = shown.get(message.id); if (node && node.message === message) return node; const fresh = messageNode(message); fresh.message = message; return fresh; });
  if (wanted.length !== log.children.length || wanted.some((node, index) => log.children[index] !== node)) log.replaceChildren(...wanted);
  $("#talk h2").textContent = state.open === null ? "" : state.open === GENERAL && !messages.length ? t("Conversación nueva") : titleOf(state.open);
  const working = state.working.find((entry) => (entry.thread ?? GENERAL) === state.open);
  $("#working").hidden = !working;
  if (working) $("#working .body").innerHTML = working.html;
  if (atEnd) log.scrollTop = log.scrollHeight;
}

function render() { markRead(); renderList(); renderTalk(); }

function openThread(thread) {
  state.open = thread;
  $("#app").dataset.view = "talk";
  $("#log").replaceChildren();
  render();
  $("#log").scrollTop = $("#log").scrollHeight;
}

function apply({ seq, seen, all, threads, working, messages }) {
  if (all) state.messages.clear();
  const known = new Set(state.threads.map((entry) => entry.id));
  Object.assign(state, { seq, seen, threads, working });
  for (const message of messages) state.messages.set(message.id, message);
  // Lo que acaba de escribir o contestar abrió una conversación: se sigue en ella.
  const opened = threads.findLast((entry) => !known.has(entry.id));
  if (state.expecting && opened && (state.open === GENERAL || state.open === null)) { state.expecting = false; openThread(opened.id); return; }
  if (state.open !== null && state.open !== GENERAL && !threads.some((entry) => entry.id === state.open)) state.open = null;
  render();
}

/** Pregunta qué hay de nuevo, una y otra vez; cada pregunta espera a que lo haya. */
async function follow() {
  const mine = state.following;
  while (mine === state.following) {
    try {
      const fresh = await post("state", { after: state.seq, seen: state.seen });
      if (mine !== state.following) return;
      $("#offline").hidden = true;
      apply(fresh);
    } catch (error) {
      if (mine !== state.following) return;
      if (error.code === "CHAT-BROWSER-NOT-ALLOWED") { memory.set("key", null); askCode(t("Este navegador ya no está autorizado.")); return; }
      $("#offline").textContent = error.code === "CHAT-STARTING" || state.seq === 0 ? t("Nilo está arrancando: puede tardar un minuto.") : t("Sin conexión con tu equipo. Lo sigo intentando.");
      $("#offline").hidden = false;
      await wait(RETRY_MS);
    }
  }
}

function start() {
  $("#enter").hidden = true;
  $("#app").hidden = false;
  $("#app").dataset.view = "list";
  Object.assign(state, { seq: 0, seen: "", open: matchMedia("(min-width: 760px)").matches ? GENERAL : null });
  state.following += 1;
  render();
  follow();
}

/* Mandar */
function complain(text) { const problem = $("#compose .problem"); problem.hidden = !text; problem.textContent = text ?? ""; }

async function say(text, images = []) {
  const thread = state.open === GENERAL || state.open === null ? null : state.open;
  state.expecting = thread === null;
  // La misma clave si hay que repetirlo: Nilo lo atiende una sola vez.
  const data = { key: unique(), thread, text, images };
  for (let tries = 0; ; tries += 1) {
    try { const sent = await post("say", data); if (sent.thread && state.open === GENERAL && state.threads.some((entry) => entry.id === sent.thread)) openThread(sent.thread); return; } catch (error) {
      if (error.answered || tries === 2) throw error;
      await wait(RETRY_MS);
    }
  }
}

async function press(message, option, buttons, problem) {
  for (const button of buttons) button.disabled = true;
  state.expecting = true;
  try { await post("press", { key: unique(), thread: message.thread, value: option.value }); } catch (error) {
    problem.hidden = false;
    problem.textContent = error.message;
    for (const button of buttons) button.disabled = false;
  }
}

function renderPictures() {
  $("#pictures").replaceChildren(...state.pictures.map((picture) => {
    const remove = make("button", { type: "button", textContent: t("Quitar"), ariaLabel: t`Quitar ${picture.name}` });
    remove.addEventListener("click", () => { state.pictures = state.pictures.filter((entry) => entry !== picture); renderPictures(); });
    return make("li", {}, make("span", { textContent: picture.name }), remove);
  }));
}

const base64 = (file) => new Promise((done, fail) => { const reader = new FileReader(); reader.onload = () => done(reader.result.slice(reader.result.indexOf(",") + 1)); reader.onerror = () => fail(new Error(t("No pude leer esa imagen."))); reader.readAsDataURL(file); });

async function take(files) {
  complain(null);
  for (const file of files) {
    if (state.pictures.length === 4) { complain(t("Cuatro imágenes como mucho.")); break; }
    if (file.size > MAX_PICTURE) { complain(t("Cada imagen puede ocupar hasta 10 MB.")); continue; }
    state.pictures.push({ name: file.name || t("imagen"), type: file.type, data: await base64(file) });
  }
  renderPictures();
}

const grow = () => { const box = $("#text"); box.style.height = "auto"; box.style.height = `${Math.min(box.scrollHeight + 2, 180)}px`; };

$("#compose").addEventListener("submit", async (event) => {
  event.preventDefault();
  const box = $("#text");
  const text = box.value.trim();
  const { pictures } = state;
  if (!text && !pictures.length) return;
  const button = $("#compose button[type=submit]");
  button.disabled = true;
  complain(null);
  if (state.open === null) state.open = GENERAL;
  try {
    await say(text, pictures.map(({ type, data }) => ({ type, data })));
    // Lo que escribió mientras salía se queda.
    if (box.value.trim() === text) box.value = "";
    if (state.pictures === pictures) { state.pictures = []; renderPictures(); }
    grow();
  } catch (error) { complain(error.answered ? error.message : t("No llegó a tu equipo. Sigue escrito: mándalo otra vez.")); }
  button.disabled = false;
  box.focus();
});

$("#text").addEventListener("input", grow);
$("#text").addEventListener("keydown", (event) => {
  // En un teclado de verdad, Intro manda; en el del celular, salta de línea.
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing && matchMedia("(pointer: fine)").matches) { event.preventDefault(); $("#compose").requestSubmit(); }
});
$("#text").addEventListener("paste", (event) => { const files = [...event.clipboardData.files].filter((file) => file.type.startsWith("image/")); if (files.length) { event.preventDefault(); take(files); } });
$("#picture").addEventListener("change", (event) => { take([...event.target.files]); event.target.value = ""; });
$("#stop").addEventListener("click", () => { say("/parar").catch((error) => complain(error.message)); });
$("#new").addEventListener("click", () => { openThread(GENERAL); $("#text").focus(); });
$("#back").addEventListener("click", () => { state.open = null; $("#app").dataset.view = "list"; render(); });
$("#forget").addEventListener("click", async () => { await post("forget").catch(() => {}); state.key = null; memory.set("key", null); state.messages.clear(); askCode(t("Has salido. Para volver hace falta otro código.")); });
document.addEventListener("visibilitychange", render);
addEventListener("hashchange", () => { if ($("#app").hidden) askCode(); });

if (state.key) start(); else askCode();
