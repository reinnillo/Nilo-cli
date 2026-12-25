/**
 * Markdown a HTML para la vista (M3, 18.1.0), sin dependencias: cubre lo que
 * Nilo escribe (frontmatter, encabezados, párrafos, listas anidadas con líneas
 * de continuación, citas, tablas, código, separadores, negrita, cursiva, código
 * en línea y enlaces) y escapa todo lo demás. El HTML que traiga el texto se
 * muestra como texto, y un enlace sólo es enlace si va a http(s), mailto, un
 * ancla o una ruta relativa.
 */

const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (char) => ESCAPES[char]);

const SAFE_SCHEMES = new Set(["http", "https", "mailto"]);

/** La URL de un enlace si es segura, o null. */
function safeUrl(url) {
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(url);
  if (scheme && !SAFE_SCHEMES.has(scheme[1].toLowerCase())) return null;
  return /[\s<>"'`]/.test(url) ? null : url;
}

export function slugify(text) {
  return String(text).normalize("NFD").replace(/\p{M}/gu, "").toLowerCase()
    .replace(/[^a-z0-9\s-]/g, "").trim().replace(/\s+/g, "-");
}

/** Negrita, cursiva y enlaces sobre texto ya escapado. */
function emphasis(text) {
  return text
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (match, label, url) => {
      const href = safeUrl(url.replaceAll("&amp;", "&"));
      if (!href) return label;
      const external = /^https?:/i.test(href);
      return `<a href="${escapeHtml(href)}"${external ? ' target="_blank" rel="noopener noreferrer"' : ""}>${label}</a>`;
    })
    .replace(/\*\*(?=\S)([^*]+?)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^\w*])\*(?=\S)([^*\n]+?)\*(?![\w*])/g, "$1<em>$2</em>")
    .replace(/(^|[^\w])_(?=\S)([^_\n]+?)_(?!\w)/g, "$1<em>$2</em>");
}

/**
 * El texto de una línea: el código en línea se aparta antes de escapar y dar
 * formato, y vuelve en su sitio después. El formato se aplica a la línea
 * entera, así que una negrita que encierra código (`**De `x` a y.**`) se
 * reconoce: aplicarlo por tramos entre códigos la partía.
 */
export function inline(text) {
  const parts = String(text).split(/(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/);
  const codes = [];
  let marked = "";
  for (let index = 0; index < parts.length; index += 3) {
    marked += escapeHtml(parts[index].replaceAll("\u0000", ""));
    if (index + 2 < parts.length) marked += `\u0000${codes.push(`<code>${escapeHtml(parts[index + 2].trim())}</code>`) - 1}\u0000`;
  }
  return emphasis(marked).replace(/\u0000(\d+)\u0000/g, (_match, position) => codes[Number(position)]);
}

const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const FENCE = /^\s*(```+|~~~+)\s*([\w-]*)\s*$/;
const RULE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const TABLE_SEPARATOR = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const QUOTE = /^\s{0,3}>\s?(.*)$/;

const indentOf = (line) => line.match(/^\s*/)[0].replace(/\t/g, "  ").length;
const cells = (line) => line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((cell) => cell.trim());
const startsBlock = (line, next) => HEADING.test(line) || FENCE.test(line) || RULE.test(line) || ITEM.test(line) || QUOTE.test(line)
  || (line.trim().startsWith("|") && TABLE_SEPARATOR.test(next ?? ""));

function frontmatter(lines) {
  if (lines[0]?.trim() !== "---") return { html: "", rest: lines };
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  if (end === -1) return { html: "", rest: lines };
  const rows = [];
  for (const line of lines.slice(1, end)) {
    const field = /^([\w.-]+):\s*(.*)$/.exec(line);
    if (field) rows.push([field[1], field[2]]);
    else if (rows.length && line.trim()) rows.at(-1)[1] = `${rows.at(-1)[1]} ${line.trim()}`.trim();
  }
  const html = rows.length ? `<dl class="md-front">${rows.map(([key, value]) => `<dt>${escapeHtml(key)}</dt><dd>${inline(value)}</dd>`).join("")}</dl>` : "";
  return { html, rest: lines.slice(end + 1) };
}

/** Una lista y sus sublistas, desde `start`; devuelve el HTML y la línea siguiente. */
function list(lines, start) {
  const items = [];
  let index = start;
  while (index < lines.length) {
    const line = lines[index];
    const match = ITEM.exec(line);
    if (match) {
      items.push({ indent: indentOf(match[1]), ordered: /\d/.test(match[2]), start: parseInt(match[2], 10), text: [match[3]] });
      index += 1;
      continue;
    }
    if (!line.trim()) {
      // Un hueco sigue la lista sólo si lo que viene después es otro punto o su continuación.
      const following = lines[index + 1] ?? "";
      if (following.trim() && (ITEM.test(following) || indentOf(following) > 0)) { index += 1; continue; }
      break;
    }
    if (indentOf(line) > 0 && items.length) { items.at(-1).text.push(line.trim()); index += 1; continue; }
    break;
  }
  return { html: nest(items), next: index };
}

/** Los puntos planos con su sangría como árbol de listas. */
function nest(items) {
  let html = "";
  const stack = [];
  const open = (item) => {
    stack.push(item);
    const start = item.ordered && item.start !== 1 && Number.isFinite(item.start) ? ` start="${item.start}"` : "";
    html += item.ordered ? `<ol${start}>` : "<ul>";
  };
  const close = () => { const item = stack.pop(); html += `</li>${item.ordered ? "</ol>" : "</ul>"}`; };
  for (const item of items) {
    while (stack.length && item.indent < stack.at(-1).indent) close();
    // A la misma sangría, otro tipo de lista es otra lista.
    if (stack.length && item.indent === stack.at(-1).indent && item.ordered !== stack.at(-1).ordered) close();
    if (!stack.length || item.indent > stack.at(-1).indent) open(item);
    else html += "</li>";
    const task = /^\[([ xX])\]\s+(.*)$/.exec(item.text[0]);
    const body = task ? [task[2], ...item.text.slice(1)] : item.text;
    const box = task ? `<input type="checkbox" disabled${task[1].trim() ? " checked" : ""}> ` : "";
    html += `<li${task ? ' class="md-task"' : ""}>${box}${inline(body.join(" "))}`;
  }
  while (stack.length) close();
  return html;
}

function table(lines, start) {
  const head = cells(lines[start]);
  const align = cells(lines[start + 1]).map((cell) => (cell.startsWith(":") && cell.endsWith(":") ? "center" : cell.endsWith(":") ? "right" : null));
  const rows = [];
  let index = start + 2;
  while (index < lines.length && lines[index].trim().startsWith("|")) { rows.push(cells(lines[index])); index += 1; }
  // Alineación por clase: la CSP de la vista no admite estilos en línea.
  const cell = (tag, value, column) => `<${tag}${align[column] ? ` class="md-${align[column]}"` : ""}>${inline(value ?? "")}</${tag}>`;
  return { html: `<div class="md-table"><table><thead><tr>${head.map((value, column) => cell("th", value, column)).join("")}</tr></thead>`
    + `<tbody>${rows.map((row) => `<tr>${head.map((_, column) => cell("td", row[column], column)).join("")}</tr>`).join("")}</tbody></table></div>`, next: index };
}

/** `breaks`: cada salto de línea es un salto, como se escribe en un chat; en un documento sólo parten el texto. */
function blocks(lines, breaks = false) {
  let html = "";
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (!line.trim()) { index += 1; continue; }
    const fence = FENCE.exec(line);
    if (fence) {
      const end = lines.findIndex((entry, at) => at > index && entry.trim().startsWith(fence[1]));
      const body = lines.slice(index + 1, end === -1 ? lines.length : end);
      html += `<pre class="md-code"${fence[2] ? ` data-lang="${escapeHtml(fence[2])}"` : ""}><code>${escapeHtml(body.join("\n"))}</code></pre>`;
      index = end === -1 ? lines.length : end + 1;
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      const level = heading[1].length;
      html += `<h${level} id="${escapeHtml(slugify(heading[2]))}">${inline(heading[2])}</h${level}>`;
      index += 1;
      continue;
    }
    if (RULE.test(line)) { html += "<hr>"; index += 1; continue; }
    if (line.trim().startsWith("|") && TABLE_SEPARATOR.test(lines[index + 1] ?? "")) {
      const rendered = table(lines, index);
      html += rendered.html; index = rendered.next;
      continue;
    }
    if (QUOTE.test(line)) {
      const quoted = [];
      while (index < lines.length && QUOTE.test(lines[index])) { quoted.push(QUOTE.exec(lines[index])[1]); index += 1; }
      html += `<blockquote>${blocks(quoted, breaks)}</blockquote>`;
      continue;
    }
    if (ITEM.test(line)) {
      const rendered = list(lines, index);
      html += rendered.html; index = rendered.next;
      continue;
    }
    const paragraph = [line.trim()];
    index += 1;
    while (index < lines.length && lines[index].trim() && !startsBlock(lines[index], lines[index + 1])) { paragraph.push(lines[index].trim()); index += 1; }
    html += `<p>${breaks ? paragraph.map(inline).join("<br>") : inline(paragraph.join(" "))}</p>`;
  }
  return html;
}

/** El HTML de un mensaje de chat: sin frontmatter, y con sus saltos de línea. */
export const renderMessage = (text) => blocks(String(text ?? "").replace(/\r\n?/g, "\n").split("\n"), true);

/** El HTML del Markdown, con el frontmatter como ficha. */
export function renderMarkdown(text) {
  const { html, rest } = frontmatter(String(text ?? "").replace(/\r\n?/g, "\n").split("\n"));
  return html + blocks(rest);
}
