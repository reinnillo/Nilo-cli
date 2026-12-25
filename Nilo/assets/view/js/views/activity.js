// «Actividad» (I5, 18.1.0): lo que pasó, agrupado por momento, con filtros y lo nuevo desde la última visita resaltado.

function momentOf(iso, now) {
  const date = new Date(iso);
  const minutes = (now - date.getTime()) / 60000;
  if (minutes < 10) return t("Hace un momento");
  if (minutes < 60) return t("En la última hora");
  const today = new Date(now); today.setHours(0, 0, 0, 0);
  if (date >= today) return t("Hoy");
  const yesterday = new Date(today); yesterday.setDate(today.getDate() - 1);
  if (date >= yesterday) return t("Ayer");
  return date.toLocaleDateString(pageLocale, { weekday: "long", day: "numeric", month: "long" });
}

const eventKey = (entry) => `${entry.at} ${entry.kind} ${entry.ref ?? ""} ${entry.title}`;

/** A dónde lleva un evento: una unit del árbol, a su detalle; las preguntas, respuestas y exploraciones, a Decisiones. */
function eventHref(entry, units) {
  if (units.has(entry.ref)) return `#/trabajo?unit=${encodeURIComponent(entry.ref)}`;
  if (entry.kind === "question" || entry.kind === "answer" || entry.kind === "exploration") return "#/decisiones";
  return null;
}

function eventRow(entry, ctx, units) {
  const fresh = ctx.isNew(entry.at);
  const link = eventHref(entry, units);
  return `<li class="event ${fresh ? "is-new" : ""}" data-key="${esc(eventKey(entry))}" data-text="${esc(`${entry.title} ${entry.actor ?? ""} ${entry.ref ?? ""}`.toLowerCase())}">
    <span class="kind-dot kind-${entry.kind}" title="${esc(ACTIVITY_LABEL[entry.kind] ?? entry.kind)}">${icon(ACTIVITY_ICON[entry.kind] ?? "pulse")}</span>
    <div class="event-body">
      <div class="event-title">${link ? `<a href="${link}">${esc(entry.title)}</a>` : esc(entry.title)}${fresh ? '<span class="chip tone-accent new-mark">${t("nuevo")}</span>' : ""}</div>
      <div class="muted small row">${entry.actor ? `<span>${esc(entry.actor)}</span>·` : ""}${timeTag(entry.at)}<span class="spacer"></span>${sourceLink(entry.source)}</div>
    </div>
  </li>`;
}

const ActivityView = {
  render(ctx) {
    const kind = ctx.route.params.get("kind") ?? "";
    const events = ctx.activity;
    const shown = kind ? events.filter((entry) => entry.kind === kind) : events;
    const counts = Object.fromEntries(Object.keys(ACTIVITY_LABEL).map((key) => [key, events.filter((entry) => entry.kind === key).length]));
    const filters = [`<a class="filter" href="#/actividad" aria-pressed="${!kind}">${t("Todo")} <span class="badge soft">${events.length}</span></a>`,
      ...Object.entries(ACTIVITY_LABEL).filter(([key]) => counts[key]).map(([key, label]) =>
        `<a class="filter" href="#/actividad?kind=${key}" aria-pressed="${kind === key}">${icon(ACTIVITY_ICON[key])}${esc(label)} <span class="badge soft">${counts[key]}</span></a>`)].join("");
    const now = ctx.source.live ? Date.now() : Date.parse(ctx.view.generated_at);
    const units = new Set(allUnits(ctx.view.work).map((unit) => unit.ref));
    const groups = [];
    for (const entry of shown) {
      const moment = momentOf(entry.at, now);
      if (groups.at(-1)?.moment !== moment) groups.push({ moment, entries: [] });
      groups.at(-1).entries.push(entry);
    }
    const fresh = events.filter((entry) => ctx.isNew(entry.at)).length;
    return `<div class="view-title"><h1>${t("Actividad")}</h1><p>${plural(events.length, t("momento registrado"), t("momentos registrados"))}</p></div>
      ${fresh ? `<div class="banner tone-accent">${t`${icon("star")}${plural(fresh, t("cosa nueva"), t("cosas nuevas"))} desde tu última visita (${esc(ago(ctx.lastVisit))})`}</div>` : ""}
      <div class="filters" data-keyed>${filters}<span class="spacer"></span><input class="search" type="search" placeholder="${t("Buscar en la actividad (/)")}" aria-label="${t("Buscar en la actividad")}"></div>
      <section data-section="activity" data-keyed>${groups.length ? groups.map((group) => `<div class="moment" data-key="${esc(group.moment)}" data-keyed>
          <h2 class="moment-title">${esc(group.moment)} <span class="badge soft">${group.entries.length}</span></h2>
          <ol class="events" data-keyed>${group.entries.map((entry) => eventRow(entry, ctx, units)).join("")}</ol>
        </div>`).join("") : t('<div class="empty">Todavía no pasó nada</div>')}</section>`;
  },
  // Al entrar, lo que se ve llega escalonado y lo de más abajo aparece al hacer scroll (M4, 22.3.0).
  enter(root) {
    const rows = $$(".event", root);
    motion.enter([...$$(".view-title, .filters", root), ...rows.filter((row) => row.getBoundingClientRect().top < innerHeight)], { stagger: true });
    motion.reveal(rows);
  },
  search(root, term) {
    for (const row of $$(".event", root)) row.hidden = Boolean(term) && !row.dataset.text.includes(term);
    for (const moment of $$(".moment", root)) moment.hidden = $$(".event", moment).every((row) => row.hidden);
  },
};
