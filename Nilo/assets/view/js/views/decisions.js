// «Decisiones» (I6, 18.1.0): lo que espera al propietario, lo que encontró la exploración y lo que Nilo recuerda.

const NEEDED_BEFORE = { work: "antes de trabajar", certify: "antes de certificar", close: "antes de cerrar" };
const QUESTION_KIND = { decision: "Decisión", authorization: "Autorización" };
const MEMORY_TYPE = {
  user: { label: "El propietario", icon: "users" },
  feedback: { label: "Cómo trabajar", icon: "check" },
  project: { label: "El proyecto", icon: "layers" },
  reference: { label: "Referencias", icon: "file" },
};
const FINDING_CLASS = {
  vigente: "Vigente", "publicado-sin-registrar": "Publicado sin registrar", "trabajo-ajeno": "Trabajo ajeno", muerto: "Muerto",
  duplicado: "Duplicado", "caida-o-exposicion": "Caída o exposición", "falsa-alarma": "Falsa alarma", "no-verificado": "Sin verificar", mejora: "Mejora",
};
const SEVERITY_ORDER = Object.keys(SEVERITY);
const humanize = (slug) => { const text = String(slug ?? "").replaceAll("-", " "); return text.charAt(0).toUpperCase() + text.slice(1); };
const severityChip = (severity) => `<span class="chip sev sev-${esc(severity)}">${icon(severity === "baja" ? "circle" : "alert")}${esc(SEVERITY[severity] ?? severity ?? "—")}</span>`;

function unitRef(ref, units) {
  return units.has(ref) ? `<a class="mono" href="#/trabajo?unit=${encodeURIComponent(ref)}">${esc(ref)}</a>` : `<span class="mono">${esc(ref)}</span>`;
}

function questionCard(question, entry, units) {
  const options = question.options.map((option) => `<li class="option ${option.label === question.recommended ? "recommended" : ""}">
      <div class="row"><b>${esc(option.label)}</b>${option.label === question.recommended ? `<span class="chip tone-accent">${icon("star")}Recomendada</span>` : ""}</div>
      ${option.description ? `<p class="muted small">${esc(option.description)}</p>` : ""}
      ${commandBox(option.answer)}
    </li>`).join("");
  return `<article class="card question tone-waiting">
    <div class="row"><span class="chip tone-waiting" data-pulse-key="${esc(`question:${entry.initiative_id}/${question.id}`)}">${icon("question")}${esc(QUESTION_KIND[question.kind] ?? "Pregunta")}</span>
      <span class="chip plain">${icon("clock")}${esc(NEEDED_BEFORE[question.needed_before] ?? question.needed_before)}</span>
      <span class="mono small muted">${esc(question.id)}</span><span class="spacer"></span><span class="muted small">${question.opened_at ? `abierta ${timeTag(question.opened_at)}` : ""}</span></div>
    <h3 class="question-head">${esc(question.header)}</h3>
    <p class="question-text">${esc(question.question)}</p>
    ${question.affects.length ? `<p class="muted small">Afecta a ${question.affects.map((ref) => unitRef(ref, units)).join(", ")}</p>` : `<p class="muted small">Afecta a toda ${entry.project_gate ? "la instalación" : "la initiative"}</p>`}
    <ol class="options">${options}</ol>
    ${question.multi_select ? '<p class="muted small">Admite varias: une las etiquetas con comas en <code>--choice</code>.</p>' : ""}
    <details class="other"><summary class="small">Responder con otra cosa</summary>${commandBox(question.answer)}</details>
  </article>`;
}

function gateSection(gate, units) {
  if (!gate.pending) return `<section class="section" data-section="gate"><div class="empty">${icon("check")} Nada espera tu respuesta</div></section>`;
  return `<section class="section" data-section="gate">${gate.initiatives.map((entry) => `<div class="gate-group">
      <div class="card-head"><h2>${esc(entry.project_gate ? "La instalación" : `Initiative ${entry.initiative_id}`)}</h2>
        <span class="badge tone-waiting">${entry.questions.length}</span><span class="spacer"></span>${sourceLink(entry.source)}</div>
      <div class="stack">${entry.questions.map((question) => questionCard(question, entry, units)).join("")}</div>
      <p class="muted small">Todas a la vez, con el fichero de respuestas de la herramienta de preguntas:</p>${commandBox(entry.answer)}
    </div>`).join("")}</section>`;
}

/** Filas: la categoría del hallazgo o, si su dimensión no las usa, la dimensión. Columnas: la gravedad. */
function findingMatrix(findings, selected) {
  const rowOf = (finding) => finding.category ?? `@${finding.dimension}`;
  const rows = [...new Set(findings.map(rowOf))].sort();
  const cell = (row, severity) => {
    const count = findings.filter((finding) => rowOf(finding) === row && finding.severity === severity).length;
    if (!count) return '<td class="cell empty-cell">·</td>';
    const pressed = selected.row === row && selected.severity === severity;
    return `<td class="cell"><a class="count sev-${severity}" href="#/decisiones?${new URLSearchParams(pressed ? {} : { row, sev: severity })}" aria-pressed="${pressed}"
      aria-label="${esc(`${count} de gravedad ${SEVERITY[severity]} en ${humanize(row.replace(/^@/, ""))}`)}">${count}</a></td>`;
  };
  return `<div class="table-scroll"><table class="matrix"><thead><tr><th></th>${SEVERITY_ORDER.map((severity) => `<th>${severityChip(severity)}</th>`).join("")}</tr></thead>
    <tbody>${rows.map((row) => `<tr><th scope="row">${row.startsWith("@") ? `<span class="muted">${esc(humanize(row.slice(1)))}</span>` : esc(humanize(row))}</th>${SEVERITY_ORDER.map((severity) => cell(row, severity)).join("")}</tr>`).join("")}</tbody></table></div>`;
}

function explorationSection(exploration, params) {
  const { state, findings } = exploration;
  const selected = { row: params.get("row"), severity: params.get("sev") };
  const status = state.open ? { tone: "active", icon: "compass", text: `Exploración en curso${state.run ? ` (${state.run})` : ""}` }
    : state.required ? { tone: "waiting", icon: "alert", text: "La exploración es obligatoria y todavía no se hizo" }
      : state.report.stale ? { tone: "waiting", icon: "clock", text: "El informe quedó viejo: el proyecto cambió desde la última exploración" }
        : exploration.runs.length ? { tone: "done", icon: "check", text: "Exploración al día" } : { tone: "muted", icon: "compass", text: "Sin exploración todavía" };
  const shown = findings.filter((finding) => (!selected.row || (finding.category ?? `@${finding.dimension}`) === selected.row)
    && (!selected.severity || finding.severity === selected.severity))
    .sort((left, right) => SEVERITY_ORDER.indexOf(left.severity) - SEVERITY_ORDER.indexOf(right.severity));
  const list = shown.map((finding) => `<li class="finding sev-${esc(finding.severity)}">
      <div class="row">${severityChip(finding.severity)}<span class="chip plain">${esc(FINDING_CLASS[finding.class] ?? humanize(finding.class))}</span>
        <span class="mono small muted">${esc(finding.id)}</span><span class="spacer"></span>${sourceLink(finding.source)}</div>
      <div class="finding-title">${esc(finding.title)}</div>
      ${finding.impact ? `<div class="small"><span class="muted">Impacto:</span> ${esc(finding.impact)}</div>` : ""}
      ${finding.action ? `<div class="small"><span class="muted">Qué hacer:</span> ${esc(finding.action)}</div>` : ""}
    </li>`).join("");
  return `<section class="card section" data-section="exploration">
    <div class="card-head"><h2>Lo que encontró la exploración</h2><span class="badge soft">${findings.length}</span><span class="spacer"></span>${sourceLink(exploration.report, "ver EXPLORACION.md")}</div>
    <div class="banner tone-${status.tone}">${icon(status.icon)}${esc(status.text)}</div>
    ${findings.length ? `<div class="sev-tiles">${SEVERITY_ORDER.map((severity) => `<div class="sev-tile sev-${severity} ${exploration.by_severity[severity] ? "" : "zero"}"><b>${exploration.by_severity[severity] ?? 0}</b><span>${esc(SEVERITY[severity])}</span></div>`).join("")}</div>
      ${findingMatrix(findings, selected)}
      ${selected.row || selected.severity ? `<p class="small row">Filtrado: ${plural(shown.length, "hallazgo", "hallazgos")} <a href="#/decisiones">ver todos</a></p>` : ""}
      <ul class="findings">${list}</ul>` : '<div class="empty">Ningún hallazgo registrado</div>'}
  </section>`;
}

function memorySection(memory) {
  const { entries, budget } = memory;
  const groups = Object.entries(MEMORY_TYPE).map(([type, entry]) => ({ type, ...entry, items: entries.filter((item) => item.type === type) })).filter((group) => group.items.length);
  const cards = groups.map((group) => `<div class="memory-group"><h3 class="moment-title">${icon(group.icon)}${esc(group.label)} <span class="badge soft">${group.items.length}</span></h3>
    <div class="memory-grid">${group.items.map((item) => `<article class="memory-card ${item.stale || item.changed ? "tone-waiting" : ""}">
        <div class="row"><b class="ellipsis">${esc(item.name)}</b><span class="spacer"></span>${item.stale ? '<span class="chip tone-waiting">Vieja</span>' : ""}${item.changed ? `<span class="chip tone-waiting" title="${esc(item.changed.join(", "))}">Su fuente cambió</span>` : ""}</div>
        <p class="small">${esc(item.description)}</p>
        <div class="row muted small">${plural(item.sources, "fuente", "fuentes")}<span class="spacer"></span>${sourceLink(item.file)}</div>
      </article>`).join("")}</div></div>`).join("");
  const use = percent(budget.lines, budget.max_lines);
  return `<section class="card section" data-section="memory">
    <div class="card-head"><h2>Lo que Nilo recuerda</h2><span class="badge soft">${entries.length}</span><span class="spacer"></span>
      <span class="small ${budget.within ? "muted" : "over"}" title="${esc(`${budget.bytes} de ${budget.max_bytes} bytes`)}">índice: ${budget.lines} de ${budget.max_lines} líneas</span></div>
    ${stackedBar([{ value: budget.lines, cls: budget.within ? "seg-active" : "seg-blocked", label: "Líneas del índice" }], Math.max(budget.max_lines, budget.lines), { size: "thin" })}
    ${use >= 80 ? '<p class="muted small">El índice se acerca a su tope: toca consolidar memorias.</p>' : ""}
    ${cards || '<div class="empty section">Nilo todavía no guardó memorias</div>'}
  </section>`;
}

const DecisionsView = {
  render(ctx) {
    const { gate, exploration, memory } = ctx.view;
    const units = new Set(allUnits(ctx.view.work).map((unit) => unit.ref));
    return `<div class="view-title"><h1>Decisiones</h1><p>${plural(gate.pending, "pregunta espera", "preguntas esperan")} tu respuesta · ${plural(exploration.findings.length, "hallazgo", "hallazgos")} · ${plural(memory.entries.length, "memoria", "memorias")}</p></div>
      ${gateSection(gate, units)}
      ${explorationSection(exploration, ctx.route.params)}
      ${memorySection(memory)}`;
  },
};
