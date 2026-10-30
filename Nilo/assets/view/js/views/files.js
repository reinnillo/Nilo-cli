// «Ficheros» (I7, 18.1.0): lo que Nilo escribe, por zona; el Markdown renderizado y el JSON como árbol plegable.

const FORMAT = { markdown: { label: "Markdown", icon: "file" }, json: { label: "JSON", icon: "layers" }, jsonl: { label: "Registro", icon: "pulse" } };
// Las claves que más se repiten en el estado de Nilo, con su nombre en palabras.
const KEY_LABEL = {
  id: "id", title: "título", goal: "objetivo", status: "estado", state: "estado", kind: "tipo", type: "tipo", risk: "riesgo",
  assigned_role: "rol asignado", depends_on: "depende de", created_at: "creado", updated_at: "actualizado", started_at: "empezó",
  dispatched_at: "lanzada", completed_at: "terminada", opened_at: "abierta", answered_at: "respondida", recorded_at: "registrado", at: "cuándo",
  actor: "quién", agent_id: "agente", from_role: "de", to_role: "para", objective: "objetivo", model: "modelo", effort: "esfuerzo",
  round: "ronda", max_rounds: "rondas máximas", transitions: "transiciones", verdict: "veredicto", culprits: "señala a", severity: "gravedad",
  category: "categoría", dimension: "dimensión", description: "descripción", name: "nombre", questions: "preguntas", options: "opciones",
  label: "etiqueta", recommended: "recomendada", affects: "afecta a", needed_before: "hace falta antes de", entries: "entradas",
  findings: "hallazgos", evidence: "evidencia", event: "evento", from: "desde", to: "hacia", work_item_id: "unit", block: "bloque",
  header: "encabezado", question: "pregunta", answer: "respuesta", source: "origen", opened_by: "abierta por", multi_select: "admite varias",
  schema_version: "versión del esquema", initiative_id: "initiative", phases: "fases", blocks: "bloques", units: "units", path: "ruta",
};
// Las claves cuyo valor es un estado: se pintan con su chip.
const STATUS_KEYS = { status: [UNIT_STATUS, DELEGATION_STATUS], state: [RUN_STATE], from: [RUN_STATE], to: [RUN_STATE], verdict: [VERDICT] };
const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
const MAX_NODES = 3000;

// El contenido de cada fichero por su ruta y su fecha: si el fichero cambia, su fecha cambia y se vuelve a pedir.
const fileContents = new Map();
let openedFile = null;

function keyName(key) {
  const label = KEY_LABEL[key];
  return label && label !== key ? `<span class="j-key">${esc(label)}</span><span class="j-raw mono">${esc(key)}</span>` : `<span class="j-key mono">${esc(key)}</span>`;
}

function scalar(key, value) {
  if (value === null) return '<span class="j-null">vacío</span>';
  if (typeof value === "boolean") return `<span class="j-bool">${value ? "sí" : "no"}</span>`;
  if (typeof value === "number") return `<span class="j-num">${esc(value)}</span>`;
  const table = (STATUS_KEYS[key] ?? []).find((entry) => entry[value]);
  if (table) return chip(table, value);
  if (ISO_DATE.test(value)) return `${timeTag(value)} <span class="muted small">${esc(fullDate(value))}</span>`;
  return `<span class="j-str">${esc(value)}</span>`;
}

// Lo que nombra a un objeto dentro de una lista, para reconocerlo sin abrirlo.
const HINT_KEYS = ["id", "header", "title", "name", "label", "event"];
const hintOf = (value) => (Array.isArray(value) ? null : HINT_KEYS.map((key) => value[key]).find((entry) => typeof entry === "string") ?? null);

/** Un nodo del árbol. `budget` cuenta los nodos pintados: un fichero enorme se corta con un aviso, no cuelga la página. */
function jsonNode(key, value, trail, depth, budget) {
  if (budget.left-- <= 0) return "";
  const label = key === null ? "" : typeof key === "number" ? `<span class="j-index mono">${key + 1}</span>` : keyName(key);
  if (value === null || typeof value !== "object") return `<li class="j-leaf">${label}<span class="j-value">${scalar(key, value)}</span></li>`;
  const entries = Array.isArray(value) ? value.map((item, index) => [index, item]) : Object.entries(value);
  const size = Array.isArray(value) ? plural(entries.length, "elemento", "elementos") : plural(entries.length, "campo", "campos");
  if (!entries.length) return `<li class="j-leaf">${label}<span class="j-value muted">${Array.isArray(value) ? "lista vacía" : "sin campos"}</span></li>`;
  const children = entries.map(([childKey, child]) => jsonNode(childKey, child, `${trail}/${childKey}`, depth + 1, budget)).join("");
  const hint = typeof key === "number" ? hintOf(value) : null;
  return `<li><details class="j-branch" data-key="${esc(trail)}" ${depth < 3 ? "open" : ""}><summary>${label}${hint ? `<span class="j-hint">${esc(hint)}</span>` : ""}<span class="muted small">${esc(size)}</span></summary>
    <ul class="j-tree">${children}</ul></details></li>`;
}

function jsonTree(value, trail) {
  const budget = { left: MAX_NODES };
  const tree = value !== null && typeof value === "object"
    ? (Array.isArray(value) ? value.map((item, index) => jsonNode(index, item, `${trail}/${index}`, 1, budget)) : Object.entries(value).map(([key, child]) => jsonNode(key, child, `${trail}/${key}`, 1, budget))).join("")
    : jsonNode(null, value, trail, 1, budget);
  return `<ul class="j-tree j-root">${tree}</ul>${budget.left < 0 ? `<p class="muted small">El fichero es grande: se muestran sus primeros ${MAX_NODES} nodos.</p>` : ""}`;
}

function contentOf(file) {
  if (file.data?.unreadable) return `<div class="banner tone-waiting">${icon("alert")}No es JSON válido: se muestra como texto</div><pre class="raw">${esc(file.data.text)}</pre>`;
  if (file.format === "markdown") return `<article class="md-body">${file.html}</article>`;
  if (file.format === "jsonl") {
    const shown = file.lines.length;
    const first = file.total - shown;
    return `<p class="muted small">${shown < file.total ? `Las últimas ${shown} de ${file.total} líneas` : plural(file.total, "línea", "líneas")}, de la más reciente a la más antigua.</p>
      <ol class="j-lines">${file.lines.map((line, index) => ({ line, number: first + index + 1 })).reverse().map(({ line, number }) => `<li>
        <details class="j-branch" data-key="${esc(`${file.path}#${number}`)}"><summary><span class="j-index mono">${number}</span>
          ${line?.unreadable ? `<span class="chip tone-waiting">${icon("alert")}ilegible</span>` : `${line?.at ? timeTag(line.at) : ""} <span class="ellipsis">${esc(line?.event ?? line?.kind ?? line?.type ?? "")}</span>`}</summary>
          ${line?.unreadable ? `<pre class="raw">${esc(line.text)}</pre>` : jsonTree(line, `${file.path}#${number}`)}</details></li>`).join("")}</ol>`;
  }
  return jsonTree(file.data, file.path);
}

function viewer(ctx, path) {
  const entry = ctx.files.find((file) => file.path === path);
  const back = `<a class="button back" href="#/ficheros">${icon("chevron", "flip")}Todos los ficheros</a>`;
  if (!entry) return `<section class="card viewer">${back}<div class="empty">${esc(path)} no es un fichero que la vista muestre: no existe o es sensible.</div></section>`;
  const key = `${entry.path}@${entry.modified_at}`;
  let cached = fileContents.get(key);
  if (!cached) {
    cached = { status: "loading" };
    fileContents.set(key, cached);
    ctx.source.file(entry.path).then((file) => Object.assign(cached, { status: "ready", file }), (error) => Object.assign(cached, { status: "error", message: error.message }))
      .then(() => { if (ctx.route.params.get("path") === entry.path) ctx.repaint(); });
  }
  const body = cached.status === "loading" ? '<div class="empty">Leyendo…</div>'
    : cached.status === "error" ? `<div class="empty">${icon("alert")} ${esc(cached.message)}</div>` : contentOf(cached.file);
  const format = meta(FORMAT, entry.format);
  return `<section class="card viewer" data-section="files">
    <div class="row">${back}<span class="spacer"></span><span class="chip plain">${icon(format.icon)}${esc(format.label)}</span></div>
    <h2 class="viewer-path mono">${esc(entry.path)}</h2>
    <p class="muted small">${esc(entry.label)} · ${esc(bytes(entry.size))} · cambió ${timeTag(entry.modified_at)}</p>
    <div class="viewer-body">${body}</div>
  </section>`;
}

function bytes(size) {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

function fileList(files, selected) {
  const groups = [];
  for (const file of files) {
    if (groups.at(-1)?.label !== file.label) groups.push({ label: file.label, files: [] });
    groups.at(-1).files.push(file);
  }
  return groups.map((group) => `<details class="file-group" data-key="files:${esc(group.label)}" ${groups.length < 6 || group.files.some((file) => file.path === selected) ? "open" : ""}>
      <summary class="moment-title"><span class="caret">${icon("chevron")}</span>${esc(group.label)} <span class="badge soft">${group.files.length}</span></summary>
      <ul class="files">${group.files.map((file) => `<li data-text="${esc(file.path.toLowerCase())}"><a class="file-row" href="#/ficheros?path=${encodeURIComponent(file.path)}" ${file.path === selected ? 'aria-current="true"' : ""}>
          ${icon(meta(FORMAT, file.format).icon)}<span class="ellipsis mono">${esc(file.path.split("/").at(-1))}</span><span class="spacer"></span><span class="muted small">${timeTag(file.modified_at)}</span></a></li>`).join("")}</ul>
    </details>`).join("");
}

const FilesView = {
  render(ctx) {
    if (!ctx.files) return '<div class="view-title"><h1>Ficheros</h1></div><div class="empty">Leyendo el inventario…</div>';
    const path = ctx.route.params.get("path");
    return `<div class="view-title"><h1>Ficheros</h1><p>${plural(ctx.files.length, "fichero", "ficheros")} que escribe Nilo, sin los sensibles</p></div>
      <div class="files-layout ${path ? "has-file" : ""}">
        <aside class="card files-list"><input class="search" type="search" placeholder="Buscar fichero (/)" aria-label="Buscar fichero">${ctx.files.length ? fileList(ctx.files, path) : '<div class="empty">Nilo todavía no escribió nada</div>'}</aside>
        ${path ? viewer(ctx, path) : '<section class="card viewer viewer-empty"><div class="empty">Elige un fichero, o pulsa «ver la fuente» en cualquier tarjeta</div></section>'}
      </div>`;
  },
  mount(root) {
    const search = $(".search", root);
    search?.addEventListener("input", () => {
      const term = search.value.trim().toLowerCase();
      for (const row of $$(".files li", root)) row.hidden = Boolean(term) && !row.dataset.text.includes(term);
      for (const group of $$(".file-group", root)) { group.hidden = $$("li", group).every((row) => row.hidden); if (term) group.open = true; }
    });
  },
  // Al abrir otro fichero, el visor se pone a la vista (en móvil va debajo de la lista).
  settled(root, ctx) {
    const path = ctx.route.params.get("path");
    if (path && path !== openedFile) {
      const top = $(".viewer", root)?.getBoundingClientRect().top ?? 0;
      if (top < 0 || top > innerHeight * 0.6) $(".viewer", root).scrollIntoView({ block: "start" });
    }
    openedFile = path;
  },
};
