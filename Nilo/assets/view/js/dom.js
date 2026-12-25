// Utilidades del DOM (I1, 18.1.0). La CSP no admite estilos en línea: las anchuras se aplican por CSSOM.

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

/** `root` y sus descendientes que casan con `selector`. */
const within = (selector, root) => [...(root.matches?.(selector) ? [root] : []), ...$$(selector, root)];

/** Aplica `data-w` (porcentaje de anchura) y `data-l` (desplazamiento) tras pintar HTML. */
function applyGeometry(root) {
  for (const node of within("[data-w]", root)) node.style.width = `${node.dataset.w}%`;
  for (const node of within("[data-l]", root)) node.style.left = `${node.dataset.l}%`;
}

function setHtml(node, html) {
  node.innerHTML = html;
  applyGeometry(node);
}

/** Una barra de avance apilada: `parts` es [{ value, cls, label }]; con `key` (M3, 22.3.0), cada tramo crece desde su anchura anterior. */
function stackedBar(parts, total, { size = "", key = null } = {}) {
  const shown = parts.filter((part) => part.value > 0);
  const label = shown.map((part) => `${part.label}: ${part.value}`).join(", ");
  return `<div class="progress ${size}" role="img" aria-label="${esc(label || t("sin trabajo"))}">${shown.map((part) =>
    `<span class="${part.cls}" data-w="${total ? (part.value / total) * 100 : 0}"${key ? ` data-bar-key="${esc(`${key}:${part.label}`)}"` : ""} title="${esc(`${part.label}: ${part.value}`)}"></span>`).join("")}</div>`;
}

/** Barra de una unit: hechas sobre el total. */
function doneBar(progress, { size = "thin", key = null } = {}) {
  return stackedBar([{ value: progress.done, cls: "seg-done", label: t("Hechas") },
    { value: progress.closed - progress.done, cls: "seg-muted", label: t("Retiradas") }], progress.total, { size, key });
}

function toast(message) {
  const node = document.createElement("div");
  node.className = "toast";
  node.setAttribute("role", "status");
  node.textContent = message;
  document.body.append(node);
  setTimeout(() => node.remove(), 1800);
}

/** Copia un comando; si el navegador no deja (fichero local sin permisos), lo deja seleccionado. */
async function copyText(text, fallbackNode) {
  try {
    await navigator.clipboard.writeText(text);
    toast("Copiado");
  } catch {
    if (fallbackNode) {
      const range = document.createRange();
      range.selectNodeContents(fallbackNode);
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      toast(t("Selecciónalo y cópialo con Ctrl+C"));
    }
  }
}

const commandBox = (command) => command
  ? `<div class="command"><code>${esc(command)}</code><button class="button" type="button" data-copy="${esc(command)}" aria-label="${t("Copiar el comando")}">${t`${icon("copy")}Copiar`}</button></div>`
  : "";

const sourceLink = (path, label = t("ver la fuente")) => (path ? `<a class="source-link" href="#/ficheros?path=${encodeURIComponent(path)}">${icon("file")}${esc(label)}</a>` : "");

/** Tooltip propio, sobre cualquier elemento con `data-tip` (texto) y `data-tip-title`. */
function bindTips(root) {
  let tip = null;
  const hide = () => { tip?.remove(); tip = null; };
  const show = (target, x, y) => {
    hide();
    tip = document.createElement("div");
    tip.className = "tip";
    tip.setAttribute("role", "tooltip");
    const title = document.createElement("b");
    title.textContent = target.dataset.tipTitle ?? "";
    const body = document.createElement("div");
    body.textContent = target.dataset.tip;
    if (title.textContent) tip.append(title);
    tip.append(body);
    document.body.append(tip);
    const box = tip.getBoundingClientRect();
    tip.style.left = `${Math.max(8, Math.min(innerWidth - box.width - 8, x + 12))}px`;
    tip.style.top = `${Math.max(8, y - box.height - 12)}px`;
  };
  root.addEventListener("pointerover", (event) => {
    const target = event.target.closest?.("[data-tip]");
    if (target) show(target, event.clientX, event.clientY);
  });
  root.addEventListener("pointerout", (event) => { if (event.target.closest?.("[data-tip]")) hide(); });
  root.addEventListener("focusin", (event) => {
    const target = event.target.closest?.("[data-tip]");
    if (target) { const box = target.getBoundingClientRect(); show(target, box.left, box.top); }
  });
  root.addEventListener("focusout", hide);
}

/** Lo que el navegador recuerda de esta vista (tema, última visita). Sin almacenamiento, la página funciona igual. */
const memory = {
  get(key) { try { return localStorage.getItem(`nilo-view:${key}`); } catch { return null; } },
  set(key, value) { try { localStorage.setItem(`nilo-view:${key}`, value); } catch { /* sin almacenamiento */ } },
};
