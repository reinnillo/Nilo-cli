// «Decisiones» (I6, 18.1.0): lo que espera al propietario, lo que encontró la exploración, lo que Nilo recuerda
// y lo que queda para después (las notas, NT6, 1.4.0).

const NEEDED_BEFORE = { work: t("antes de trabajar"), certify: t("antes de certificar"), close: t("antes de cerrar") };
const QUESTION_KIND = { decision: t("Decisión"), authorization: t("Autorización") };
const MEMORY_TYPE = {
  user: { label: t("El propietario"), icon: "users" },
  feedback: { label: t("Cómo trabajar"), icon: "check" },
  project: { label: t("El proyecto"), icon: "layers" },
  reference: { label: t("Referencias"), icon: "file" },
};
const FINDING_CLASS = {
  vigente: t("Vigente"), "publicado-sin-registrar": t("Publicado sin registrar"), "trabajo-ajeno": t("Trabajo ajeno"), muerto: t("Muerto"),
  duplicado: t("Duplicado"), "caida-o-exposicion": t("Caída o exposición"), "falsa-alarma": t("Falsa alarma"), "no-verificado": t("Sin verificar"), mejora: t("Mejora"),
};
const SEVERITY_ORDER = Object.keys(SEVERITY);
const humanize = (slug) => { const text = String(slug ?? "").replaceAll("-", " "); return text.charAt(0).toUpperCase() + text.slice(1); };
const severityChip = (severity) => `<span class="chip sev sev-${esc(severity)}">${icon(severity === "baja" ? "circle" : "alert")}${esc(SEVERITY[severity] ?? severity ?? "—")}</span>`;

function unitRef(ref, units) {
  return units.has(ref) ? `<a class="mono" href="#/trabajo?unit=${encodeURIComponent(ref)}">${esc(ref)}</a>` : `<span class="mono">${esc(ref)}</span>`;
}

const questionKey = (entry, question) => `question:${entry.initiative_id}/${question.id}`;

/** Lo que se va a mandar, para confirmarlo leyéndolo: lo elegido o lo escrito. */
const answerText = (draft) => (draft.other ? draft.other : (draft.choice ?? []).join(", "));

/** Contestar con el ratón o el teclado: elegir, leer lo elegido y confirmarlo (IW1, 1.8.0). */
function answerPanel(question, key) {
  const draft = acting.draft(key);
  if (draft.done) return `<p class="small" role="status">${t`${icon("check")} Respuesta guardada: ${esc(answerText(draft))}`}</p>`;
  const problem = draft.error ? `<p class="small problem" role="alert">${icon("alert")} ${esc(draft.error)}</p>` : "";
  if (draft.confirm || draft.busy) return confirmBox(key, `<p>${t("Vas a contestar:")} <b>${esc(answerText(draft))}</b></p>`, { busy: draft.busy });
  const multiple = question.multi_select ? `<button class="button primary" type="button" data-do="review" data-act="${esc(key)}">${t("Contestar con lo marcado")}</button>` : "";
  return `${problem}${multiple ? `<div class="row">${multiple}</div>` : ""}
    <details class="other" data-key="other:${esc(key)}" ${draft.other ? "open" : ""}><summary class="small">${t("Responder con otra cosa")}</summary>
      <form data-form="other" data-act="${esc(key)}"><textarea class="field" name="other" rows="3" maxlength="4000" aria-label="${t("Tu respuesta")}" required>${esc(draft.other ?? "")}</textarea>
      <button class="button" type="submit">${t("Contestar con esto")}</button></form></details>`;
}

function questionCard(question, entry, units, able) {
  const key = questionKey(entry, question);
  const draft = acting.draft(key);
  const asking = able && !draft.done && !draft.confirm && !draft.busy;
  const answer = (option) => (!asking ? "" : question.multi_select
    ? `<label class="row small"><input type="checkbox" data-do="mark" data-act="${esc(key)}" value="${esc(option.label)}" ${(draft.choice ?? []).includes(option.label) ? "checked" : ""}> ${t("Marcar")}</label>`
    : `<button class="button" type="button" data-do="choose" data-act="${esc(key)}" value="${esc(option.label)}" aria-label="${t`Elegir ${esc(option.label)}`}">${t("Elegir")}</button>`);
  const options = question.options.map((option) => `<li class="option ${option.label === question.recommended ? "recommended" : ""}">
      <div class="row"><b>${esc(option.label)}</b>${option.label === question.recommended ? `<span class="chip tone-accent">${t`${icon("star")}Recomendada`}</span>` : ""}<span class="spacer"></span>${answer(option)}</div>
      ${option.description ? `<p class="muted small">${esc(option.description)}</p>` : ""}
      ${able ? "" : commandBox(option.answer)}
    </li>`).join("");
  return `<article class="card question tone-waiting" data-key="${esc(key)}">
    <div class="row"><span class="chip tone-waiting" data-pulse-key="${esc(`question:${entry.initiative_id}/${question.id}`)}">${icon("question")}${esc(QUESTION_KIND[question.kind] ?? t("Pregunta"))}</span>
      <span class="chip plain">${icon("clock")}${esc(NEEDED_BEFORE[question.needed_before] ?? question.needed_before)}</span>
      <span class="mono small muted">${esc(question.id)}</span><span class="spacer"></span><span class="muted small">${question.opened_at ? t`abierta ${timeTag(question.opened_at)}` : ""}</span></div>
    <h3 class="question-head">${esc(question.header)}</h3>
    <p class="question-text">${esc(question.question)}</p>
    ${question.affects.length ? `<p class="muted small">${t`Afecta a ${question.affects.map((ref) => unitRef(ref, units)).join(", ")}`}</p>` : `<p class="muted small">${t`Afecta a toda ${either(entry.project_gate, "la instalación", "la initiative")}`}</p>`}
    <ol class="options">${options}</ol>
    ${able ? answerPanel(question, key) : `${question.multi_select ? t('<p class="muted small">Admite varias: une las etiquetas con comas en <code>--choice</code>.</p>') : ""}
    <details class="other"><summary class="small">${t("Responder con otra cosa")}</summary>${commandBox(question.answer)}</details>`}
  </article>`;
}

function gateSection(gate, units, able) {
  if (!gate.pending) return `<section class="section" data-section="gate"><div class="empty">${t`${icon("check")} Nada espera tu respuesta`}</div></section>`;
  return `<section class="section" data-section="gate" data-keyed>${pairingCard(t("Contesta desde aquí"))}${allowedLine()}${gate.initiatives.map((entry) => `<div class="gate-group" data-key="gate:${esc(entry.initiative_id)}" data-keyed>
      <div class="card-head"><h2>${esc(entry.project_gate ? t("La instalación") : `Initiative ${entry.initiative_id}`)}</h2>
        <span class="badge tone-waiting">${entry.questions.length}</span><span class="spacer"></span>${sourceLink(entry.source)}</div>
      <div class="stack" data-keyed>${entry.questions.map((question) => questionCard(question, entry, units, able)).join("")}</div>
      ${able ? "" : `<p class="muted small">${t("Todas a la vez, con el fichero de respuestas de la herramienta de preguntas:")}</p>${commandBox(entry.answer)}`}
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
      aria-label="${esc(t`${count} de gravedad ${SEVERITY[severity]} en ${humanize(row.replace(/^@/, ""))}`)}">${count}</a></td>`;
  };
  return `<div class="table-scroll"><table class="matrix"><thead><tr><th></th>${SEVERITY_ORDER.map((severity) => `<th>${severityChip(severity)}</th>`).join("")}</tr></thead>
    <tbody>${rows.map((row) => `<tr><th scope="row">${row.startsWith("@") ? `<span class="muted">${esc(humanize(row.slice(1)))}</span>` : esc(humanize(row))}</th>${SEVERITY_ORDER.map((severity) => cell(row, severity)).join("")}</tr>`).join("")}</tbody></table></div>`;
}

function explorationSection(exploration, params) {
  const { state } = exploration;
  // Lo del equipo no es del proyecto: no entra en las gravedades (EI2, 1.8.0).
  const findings = exploration.findings.filter((finding) => finding.belongs_to !== "equipo");
  const machine = exploration.findings.filter((finding) => finding.belongs_to === "equipo");
  const selected = { row: params.get("row"), severity: params.get("sev") };
  const status = state.open ? { tone: "active", icon: "compass", text: t`Exploración en curso${state.run ? ` (${state.run})` : ""}` }
    : state.report.stale ? { tone: "waiting", icon: "clock", text: t("El informe quedó viejo: el proyecto cambió desde la última exploración") }
        : exploration.runs.length ? { tone: "done", icon: "check", text: t("Exploración al día") } : { tone: "muted", icon: "compass", text: t("Sin exploración todavía") };
  const shown = findings.filter((finding) => (!selected.row || (finding.category ?? `@${finding.dimension}`) === selected.row)
    && (!selected.severity || finding.severity === selected.severity))
    .sort((left, right) => SEVERITY_ORDER.indexOf(left.severity) - SEVERITY_ORDER.indexOf(right.severity));
  const list = shown.map((finding) => `<li class="finding sev-${esc(finding.severity)}">
      <div class="row">${severityChip(finding.severity)}<span class="chip plain">${esc(FINDING_CLASS[finding.class] ?? humanize(finding.class))}</span>
        <span class="mono small muted">${esc(finding.id)}</span><span class="spacer"></span>${sourceLink(finding.source)}</div>
      <div class="finding-title">${esc(finding.title)}</div>
      ${finding.impact ? `<div class="small"><span class="muted">${t("Impacto:")}</span> ${esc(finding.impact)}</div>` : ""}
      ${finding.action ? `<div class="small"><span class="muted">${t("Qué hacer:")}</span> ${esc(finding.action)}</div>` : ""}
    </li>`).join("");
  return `<section class="card section" data-section="exploration">
    <div class="card-head"><h2>${t("Lo que encontró la exploración")}</h2><span class="badge soft">${findings.length}</span><span class="spacer"></span>${sourceLink(exploration.report, t("ver EXPLORACION.md"))}</div>
    <div class="banner tone-${status.tone}">${icon(status.icon)}${esc(status.text)}</div>
    ${findings.length ? `<div class="sev-tiles">${SEVERITY_ORDER.map((severity) => `<div class="sev-tile sev-${severity} ${exploration.by_severity[severity] ? "" : "zero"}"><b>${exploration.by_severity[severity] ?? 0}</b><span>${esc(SEVERITY[severity])}</span></div>`).join("")}</div>
      ${findingMatrix(findings, selected)}
      ${selected.row || selected.severity ? `<p class="small row">${t`Filtrado: ${plural(shown.length, t("hallazgo"), t("hallazgos"))}`} <a href="#/decisiones">${t("ver todos")}</a></p>` : ""}
      <ul class="findings">${list}</ul>` : t('<div class="empty">Ningún hallazgo registrado</div>')}
    ${machine.length ? `<h3 class="moment-title">${t("En tu equipo, fuera del proyecto")} <span class="badge soft">${machine.length}</span></h3>
      <ul class="findings">${machine.map((finding) => `<li class="finding"><div class="row"><span class="mono small muted">${esc(finding.id)}</span><span class="spacer"></span>${sourceLink(finding.source)}</div>
        <div class="finding-title">${esc(finding.title)}</div></li>`).join("")}</ul>` : ""}
  </section>`;
}

const LEARNED_SHOWN = 5;
const LEARNED = { signal: (value) => t`también la llama «${value}»`, page: (value) => t`ahora va en la página ${value}`, always: (value) => t`su página, ${value}, llega siempre` };
/** Cuántas veces acertó la memoria y qué cambió Nilo para acertar más (ME6, 1.8.2). */
function learningBlock({ enabled, this_month: now, last_month: before, changes }) {
  if (!now.opened && !before.opened && !changes.length) return "";
  const month = (label, { opened, given }) => `<li>${esc(label)}: <b>${opened ? t`${given} de ${opened}` : "—"}</b></li>`;
  return `<div class="memory-learning"><h3 class="moment-title">${t("Notas que los agentes abrieron y ya tenían delante")}</h3>
    <ul class="small">${month(t("Este mes"), now)}${month(t("El mes anterior"), before)}</ul>
    ${enabled ? "" : `<p class="muted small">${t("La mejora de la memoria está apagada")}</p>`}
    ${changes.length ? `<h3 class="moment-title">${t("Lo que Nilo cambió para acertar más")}</h3><ul class="small">${changes.slice(0, LEARNED_SHOWN).map((change) => `<li><b>${esc(change.note)}</b>: ${LEARNED[change.kind](esc(change.value))}${change.undone ? ` <span class="chip tone-muted">${t("Deshecho")}</span>` : ""}</li>`).join("")}</ul>` : ""}</div>`;
}

function memorySection(memory) {
  const { entries, budget } = memory;
  const groups = Object.entries(MEMORY_TYPE).map(([type, entry]) => ({ type, ...entry, items: entries.filter((item) => item.type === type) })).filter((group) => group.items.length);
  const cards = groups.map((group) => `<div class="memory-group"><h3 class="moment-title">${icon(group.icon)}${esc(group.label)} <span class="badge soft">${group.items.length}</span></h3>
    <div class="memory-grid">${group.items.map((item) => `<article class="memory-card ${item.stale || item.changed ? "tone-waiting" : ""}">
        <div class="row"><b class="ellipsis">${esc(item.name)}</b><span class="spacer"></span>${item.stale ? t('<span class="chip tone-waiting">Vieja</span>') : ""}${item.changed ? `<span class="chip tone-waiting" title="${esc(item.changed.join(", "))}">${t("Su fuente cambió")}</span>` : ""}</div>
        <p class="small">${esc(item.description)}</p>
        <div class="row muted small">${plural(item.sources, t("fuente"), t("fuentes"))}<span class="spacer"></span>${sourceLink(item.file)}</div>
      </article>`).join("")}</div></div>`).join("");
  return `<section class="card section" data-section="memory">
    <div class="card-head"><h2>${t("Lo que Nilo recuerda")}</h2><span class="badge soft">${entries.length}</span><span class="spacer"></span>
      <span class="small ${budget.omitted.core ? "over" : "muted"}" title="${esc(budget.means)}">${t`lo que recibe toda sesión: ${budget.core.chars} de ${budget.core.max_chars} caracteres`}</span></div>
    ${stackedBar([{ value: budget.core.chars, cls: budget.omitted.core ? "seg-blocked" : "seg-active", label: t("Lo que recibe toda sesión") }], budget.core.max_chars, { size: "thin" })}
    ${budget.state === "fits" ? "" : `<p class="muted small">${esc(budget.means)}</p>`}
    ${learningBlock(memory.learning)}
    ${cards || t('<div class="empty section">Nilo todavía no guardó memorias</div>')}
  </section>`;
}

const NOTE_KIND = { idea: t("Idea"), mejora: t("Mejora"), error: "Error" };
const NOTE_STATE = { abierta: [t("Abierta"), "tone-muted"], "en trabajo": [t("En trabajo"), "tone-active"], resuelta: [t("Resuelta"), "tone-done"], cerrada: [t("Cerrada"), "tone-done"] };
const NOTE_CLOSURE = { resuelta: t("resuelta"), descartada: t("descartada"), duplicada: t("duplicada") };

/**
 * Lo último pedido a /api/notes: la búsqueda o la nota abierta, con la huella de
 * `notes` con que se pidió. Si cambia cualquiera de las dos se vuelve a pedir, y
 * una respuesta que llega tarde no pisa a la siguiente.
 */
const noteRequests = { search: { key: null, data: null, error: null, pending: null }, show: { key: null, data: null, error: null, pending: null } };

function wantNotes(ctx, kind, value) {
  if (!ctx.source.notes || !value) return null;
  const slot = noteRequests[kind];
  const key = `${value}|${ctx.view.section_hash?.notes ?? ""}`;
  if (slot.key === key) return slot;
  Object.assign(slot, { key, error: null });
  const pending = ctx.source.notes[kind](value)
    .then((data) => { if (slot.pending === pending) { slot.data = { value, ...data }; slot.pending = null; ctx.repaint(); } })
    .catch((error) => { if (slot.pending === pending) { slot.error = error.message; slot.pending = null; ctx.repaint(); } });
  slot.pending = pending;
  return slot;
}

const noteHref = (params, id) => { const next = new URLSearchParams(params); next.set("nota", id); return `#/decisiones?${next}`; };

function noteRow(note, params) {
  const [label, tone] = NOTE_STATE[note.state] ?? [note.state, "tone-muted"];
  return `<li class="row" data-key="note:${esc(note.id ?? note.file)}"><a class="mono" href="${esc(noteHref(params, note.id))}">${esc(note.id ?? t("sin número"))}</a>
    <span class="ellipsis">${esc(note.title)}</span><span class="spacer"></span>
    ${note.to_check ? t('<span class="chip tone-waiting" title="Una fuente que cita cambió">Por comprobar</span>') : ""}
    <span class="chip ${tone}">${esc(label)}${note.closed_as && note.closed_as !== "resuelta" ? ` · ${esc(NOTE_CLOSURE[note.closed_as] ?? note.closed_as)}` : ""}</span>
    <span class="badge soft">${esc(NOTE_KIND[note.kind] ?? note.kind)}</span><span class="muted small">${esc(note.topic ?? "")}</span></li>`;
}

function noteDetail(state, live) {
  if (!live) return t('<p class="muted small">En la copia no se abre una nota entera: ábrela con <code>nilo view</code>.</p>');
  if (state?.error) return `<p class="muted small">${t`${icon("alert")} No se pudo abrir la nota: ${esc(state.error)}`}</p>`;
  const note = state?.data?.notes?.[0];
  if (!note) return t('<div class="empty">Abriendo la nota…</div>');
  const closure = note.closure ? `<p class="small"><b>${t`Cerrada como ${esc(note.closure.as)}`}</b>${note.closure.at ? t` el ${esc(note.closure.at.slice(0, 10))}` : ""}: ${esc(note.closure.evidence ?? note.closure.reason ?? note.closure.duplicate_of ?? "")}</p>` : "";
  return `<article class="card note-detail" data-key="note-detail:${esc(note.id)}">
    <div class="row"><b class="mono">${esc(note.id)}</b><b>${esc(note.title)}</b><span class="spacer"></span><span class="badge soft">${esc(NOTE_KIND[note.kind] ?? note.kind)}</span></div>
    <p class="muted small">${esc(note.origin ?? "")} · ${esc(note.created ?? "")}${note.topic ? ` · ${esc(note.topic)}` : ""}</p>
    ${closure}<pre class="note-body">${esc(note.body ?? "")}</pre>
    ${note.sources?.length ? `<p class="small">${t`Fuentes: ${note.sources.map((source) => esc(source.path)).join(", ")}`}</p>` : ""}
  </article>`;
}

function notesSection(notes, ctx) {
  const params = ctx.route.params;
  const live = Boolean(ctx.source.notes);
  const query = params.get("buscar-nota") ?? "";
  const opened = params.get("nota");
  const found = query ? wantNotes(ctx, "search", query) : null;
  const shownNote = opened ? wantNotes(ctx, "show", opened) : null;
  const topics = Object.entries(notes.topics).sort(([left], [right]) => left.localeCompare(right))
    .map(([topic, count]) => `<span class="chip tone-muted">${esc(topic)} · ${count.abierta + count["en trabajo"]}</span>`).join(" ");
  const list = (rows, total, empty) => (rows.length ? `<ul class="note-list">${rows.map((note) => noteRow(note, params)).join("")}</ul>
    ${total > rows.length ? `<p class="muted small">${t`Se ven las ${rows.length} más recientes de ${total}; busca para encontrar las demás.`}</p>` : ""}` : `<div class="empty">${empty}</div>`);
  const results = !query ? "" : !live ? t('<p class="muted small">En la copia no se busca: ábrela con <code>nilo view</code>.</p>')
    : found?.error ? `<p class="muted small">${t`${icon("alert")} No se pudo buscar: ${esc(found.error)}`}</p>`
      : found?.data?.value === query ? `<h3 class="moment-title">${t`Resultados de «${esc(query)}»`}</h3>${list(found.data.results, found.data.results.length, t("Ninguna nota responde a esa búsqueda"))}`
        : `<div class="empty">${t("Buscando…")}</div>`;
  return `<section class="card section" data-section="notes" id="notas">
    <div class="card-head"><h2>${t("Lo que queda para después")}</h2><span class="badge soft">${notes.open_total}</span><span class="spacer"></span>
      <span class="muted small">${plural(notes.counts["en trabajo"], t("en trabajo"), t("en trabajo"))} · ${plural(notes.counts.to_check, t("por comprobar"), t("por comprobar"))} · ${plural(notes.closed_total, t`cerrada en ${notes.closed_days} días`, t`cerradas en ${notes.closed_days} días`)}</span></div>
    ${live ? `<div class="filters" role="search" aria-label="${t("Buscar notas")}"><label>${t("Buscar")}<input type="search" data-notes-search value="${esc(query)}" placeholder="${t("título, tema, ruta o texto")}"></label></div>` : ""}
    ${topics ? `<p class="small">${topics}</p>` : ""}
    ${opened ? noteDetail(shownNote, live) : ""}
    ${results}
    <h3 class="moment-title">${t("Abiertas")}</h3>${list(notes.open, notes.open_total, t("Ninguna nota abierta"))}
    <h3 class="moment-title">${t`Cerradas en los últimos ${notes.closed_days} días`}</h3>${list(notes.closed, notes.closed_total, t("Ninguna nota cerrada en estos días"))}
  </section>`;
}

/** La pregunta de una clave, tal como está ahora. */
function questionOf(view, key) {
  for (const entry of view.gate.initiatives) for (const question of entry.questions) if (questionKey(entry, question) === key) return { entry, question };
  return null;
}

const DecisionsView = {
  /** Un botón, una casilla o un formulario de una pregunta: nada se manda sin que el propietario lo lea y lo confirme. */
  async act(kind, key, value, ctx) {
    const draft = acting.draft(key);
    if (kind === "mark") { const marked = draft.choice ?? []; acting.update(key, { choice: marked.includes(value) ? marked.filter((label) => label !== value) : [...marked, value], other: null, error: null }); return; }
    if (kind === "choose") acting.update(key, { choice: [value], other: null, confirm: true, error: null });
    if (kind === "other") acting.update(key, { other: value.trim(), confirm: Boolean(value.trim()), error: null });
    if (kind === "review") acting.update(key, (draft.choice ?? []).length ? { other: null, confirm: true, error: null } : { error: t("Marca al menos una opción.") });
    if (kind === "back") acting.update(key, { confirm: false });
    if (kind !== "send") { ctx.repaint(); return; }
    const found = questionOf(ctx.view, key);
    if (!found) { acting.update(key, { confirm: false, error: t("Esa pregunta ya no espera respuesta.") }); ctx.repaint(); return; }
    const sending = acting.send(key, "gate:answer", { initiative: found.entry.initiative_id, question: found.question.id,
      ...(draft.other ? { other: draft.other } : { choice: found.question.multi_select ? draft.choice : draft.choice[0] }) });
    ctx.repaint();
    await sending;
    if (acting.draft(key).done) toast(t("Respuesta guardada"));
    ctx.repaint();
  },
  render(ctx) {
    const { gate, exploration, memory } = ctx.view;
    const units = new Set(allUnits(ctx.view.work).map((unit) => unit.ref));
    return `<div class="view-title"><h1>${t("Decisiones")}</h1><p>${t`${plural(gate.pending, t("pregunta espera"), t("preguntas esperan"))} tu respuesta · ${plural(exploration.findings.length, t("hallazgo"), t("hallazgos"))} · ${plural(memory.entries.length, t("memoria"), t("memorias"))}`}</p></div>
      ${gateSection(gate, units, acting.able(ctx))}
      ${explorationSection(exploration, ctx.route.params)}
      ${memorySection(memory)}
      ${ctx.view.notes ? notesSection(ctx.view.notes, ctx) : ""}`;
  },
  change(control, ctx) {
    if (!control.matches("[data-notes-search]")) return;
    const next = new URLSearchParams(ctx.route.params);
    if (control.value.trim()) next.set("buscar-nota", control.value.trim()); else next.delete("buscar-nota");
    location.hash = `#/decisiones${next.toString() ? `?${next}` : ""}`;
  },
};
