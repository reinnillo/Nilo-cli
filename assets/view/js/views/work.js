// «Trabajo» (I3, 18.1.0): el árbol con su avance, las dependencias y el detalle de una unit con su ciclo de código.

const STATUS_GROUPS = [
  { id: "", label: t("Todas"), match: () => true },
  { id: "IN_PROGRESS", label: t("En curso"), tone: "active", match: (status) => status === "IN_PROGRESS" },
  { id: "AWAITING", label: t("Esperan"), tone: "waiting", match: (status) => status.startsWith("AWAITING") },
  { id: "BLOCKED", label: t("Bloqueadas"), tone: "blocked", match: (status) => status === "BLOCKED" },
  { id: "READY", label: t("Listas"), tone: "ready", match: (status) => status === "READY" },
  { id: "DONE", label: t("Cerradas"), tone: "done", match: (status) => status === "DONE" || status === "REMOVED" },
];

const allUnits = (work) => work.initiatives.flatMap((initiative) => initiative.phases.flatMap((phase) => phase.blocks.flatMap((block) =>
  block.units.map((unit) => ({ ...unit, initiative, phase, block })))));

/** Las partes en el orden de entrega, con las respuestas y la arquitectura que constan en el modelo. */
function partsTable(parts, past = false) {
  if (!parts?.length) return "";
  const answer = (value) => {
    const choice = value.choice?.other ?? value.choice;
    return [Array.isArray(choice) ? choice.join(", ") : choice, value.note].filter(Boolean).map(esc).join(" · ");
  };
  return `<section class="card section" data-section="work"><div class="card-head"><h2>${t("Partes")}</h2>${past ? `<span class="small muted">${t("Datos actuales")}</span>` : ""}</div>
    <div class="parts-scroll"><table class="parts-table"><thead><tr><th scope="col">${t("N.º")}</th><th scope="col">${t("Parte")}</th><th scope="col">${t("Qué resuelve")}</th><th scope="col">${t("Estado")}</th><th scope="col">${t("Tareas hechas")}</th><th scope="col">${t("Tus decisiones")}</th><th scope="col">${t("Arquitectura")}</th></tr></thead>
    <tbody>${parts.map((part, index) => `<tr><td>${index + 1}</td><th scope="row">${esc(part.title)}</th><td>${esc(part.purpose ?? t("Sin declarar"))}</td><td>${esc(meta(UNIT_STATUS, part.status).label)}</td><td>${part.progress.done}/${part.progress.total}</td>
      <td>${part.decisions.length ? part.decisions.map((decision) => `<p><strong>${esc(decision.question)}</strong><br>${answer(decision.answer)}</p>`).join("") : t("Sin decisiones respondidas")}</td>
      <td>${part.apps.length ? part.apps.map((app) => `<p><strong>${esc(app.app)}</strong><br>${esc(app.architecture_title ?? app.architecture ?? t("Sin contrato"))} · ${app.check ? (app.check.exit_code === 0 ? t("Comprobación aprobada") : t("Comprobación falló")) : t("Sin comprobación registrada")}</p>`).join("") : t("Sin apps identificadas")}</td></tr>`).join("")}</tbody></table></div></section>`;
}

function unitRow(unit, params) {
  const tone = toneOfUnit(unit.status);
  const status = meta(UNIT_STATUS, unit.status);
  const query = new URLSearchParams(params);
  query.set("unit", unit.ref);
  return `<li class="unit-row tone-${tone}" data-text="${esc(`${unit.ref} ${unit.id ?? ""} ${unit.title}`.toLowerCase())}">
    <a href="#/trabajo?${query}" class="unit-link">
      <span class="unit-status" title="${esc(status.label)}">${icon(status.icon, tone === "active" ? "spin" : "")}<span class="sr-only">${esc(status.label)}</span></span>
      <span class="unit-id mono">${esc(unit.id ?? unit.ref)}</span>
      <span class="unit-title ellipsis">${esc(unit.title)}</span>
      <span class="unit-tags">
        ${unit.code_run ? chip(RUN_STATE, unit.code_run.state, { spin: true, stateKey: `run:${unit.ref}` }) : `<span class="chip plain tone-${tone}" data-state-key="unit:${esc(unit.ref)}" data-state="${esc(unit.status)}">${esc(status.label)}</span>`}
        ${unit.role ? `<span class="chip plain" title="${t("Rol asignado")}">${icon(meta(ROLE, unit.role).icon)}${esc(roleLabel(unit.role))}</span>` : ""}
      </span>
    </a>
  </li>`;
}

function blockCard(block, units, params) {
  const verdict = block.audit ? `<span title="${t`Última auditoría ${esc(fullDate(block.audit.at))}`}">${chip(VERDICT, block.audit.verdict)}</span>` : "";
  return `<article class="block tone-${toneOfUnit(block.status)}" data-block="${esc(block.ref)}">
    <header class="block-head">
      <span class="mono small muted">${esc(block.id)}</span>
      <h4 class="ellipsis">${esc(block.title)}</h4>
      <span class="spacer"></span>${verdict}
      <span class="small muted">${block.progress.closed}/${block.progress.total}</span>
    </header>
    ${doneBar(block.progress, { key: `block:${block.ref ?? block.id}` })}
    <ul class="units">${units.map((unit) => unitRow(unit, params)).join("")}</ul>
  </article>`;
}

/** De dónde nace su frente cuando es lo investigado (SES2, 1.4.0): el resumen, y la nota o las fuentes. */
function initiativeOrigin(origin) {
  if (!origin) return "";
  const backing = origin.note ? t`nota ${origin.note}` : origin.sources.join(", ");
  return `<div><dt>${t("Nace de")}</dt><dd>${esc(origin.summary)} <span class="small muted">(${esc(backing)})</span></dd></div>`;
}

/** Lo que la initiative resuelve y lo que publica sola (19.0.0); sin declararlo, lo dice y cómo arreglarlo. */
function initiativeScope(initiative) {
  if (!initiative.declared) {
    return `<div class="initiative-scope undeclared"><p><span class="chip plain tone-waiting">${t("Sin propósito ni publicación")}</span>
      <span class="small muted">${t("La sesión los declara al reescribir el árbol:")}</span></p>${commandBox("nilo work:plan:write --plan PATH")}</div>`;
  }
  return `<dl class="initiative-scope">
    <div><dt>${t("Resuelve")}</dt><dd>${esc(initiative.purpose)}</dd></div>
    <div><dt>${t("Publica")}</dt><dd>${esc(initiative.release)}</dd></div>
    ${initiativeOrigin(initiative.origin)}
  </dl>`;
}

/** Su frente en pausa (FRE2, 1.4.0): desde cuándo y por qué, para que no se olvide. */
function pausedChip(paused) {
  const why = t`Frente ${paused.stream_title} en pausa desde ${fullDate(paused.since)}${paused.reason ? `: ${paused.reason}` : ""}. nilo stream:resume --stream ${paused.stream} lo retoma.`;
  return `<span class="chip plain tone-waiting" title="${esc(why)}">${t("En pausa")}</span>`;
}

/**
 * Pausar o retomar el frente de una initiative (IW4, 1.8.0). Un frente puede
 * llevar varias: se nombran todas antes de confirmar.
 */
function streamDecision(initiative, ctx) {
  if (!acting.able(ctx) || !initiative.stream || (initiative.status === "DONE" && !initiative.paused)) return "";
  const all = ctx.view.work.initiatives.filter((entry) => entry.stream === initiative.stream);
  const named = all.map((entry) => t`«${esc(entry.title)}»`).join(", ");
  const key = `stream:${initiative.stream}/${initiative.id}`;
  return `<div class="initiative-act">${initiative.paused
    ? decision(key, { label: t("Retomar"), name: "stream:resume", data: () => ({ stream: initiative.stream }), done: t("Retomado"), effect: () => [t`Nilo volverá a trabajar en ${named}, por donde se quedó.`] })
    : decision(key, { label: t("Pausar"), name: "stream:pause", data: () => ({ stream: initiative.stream }), done: t("En pausa"),
      effect: () => [t`Nilo dejará de trabajar en ${named} hasta que lo retomes. Lo que alguien esté haciendo ahora mismo termina su paso, y no se pierde nada.`] })}</div>`;
}

function initiativeCard(initiative, keep, params, ctx) {
  const phases = initiative.phases.map((phase) => {
    const blocks = phase.blocks.map((block) => ({ block, units: block.units.filter(keep) })).filter((entry) => entry.units.length);
    if (!blocks.length) return "";
    const kind = meta(PHASE_KIND, phase.kind);
    const open = phase.status !== "DONE";
    return `<details class="phase" data-key="phase:${esc(initiative.id)}/${esc(phase.id)}" ${open ? "open" : ""}>
      <summary class="phase-head">
        <span class="caret">${icon("chevron")}</span>
        <span class="phase-kind">${icon(kind.icon)}${esc(kindLabel(phase.kind))}</span>
        <span class="mono small muted">${esc(phase.id)}</span>
        <span class="ellipsis phase-title">${esc(phase.title)}</span>
        <span class="spacer"></span>
        ${chip(UNIT_STATUS, phase.status)}
        <span class="phase-bar">${doneBar(phase.progress, { key: `phase:${initiative.id}/${phase.id}` })}</span>
        <span class="small muted">${phase.progress.closed}/${phase.progress.total}</span>
      </summary>
      <div class="blocks">${blocks.map((entry) => blockCard(entry.block, entry.units, params)).join("")}</div>
    </details>`;
  }).join("");
  if (!phases) return "";
  return `<section class="card initiative" data-section="work">
    <div class="initiative-head">
      <div class="min0"><h2 class="ellipsis">${esc(initiative.title)}</h2><span class="mono small muted">${esc(initiative.id)}</span></div>
      <span class="spacer"></span>${initiative.paused ? pausedChip(initiative.paused) : ""}${chip(UNIT_STATUS, initiative.status)}
      <span class="initiative-progress"><span class="small muted">${percent(initiative.progress.done, initiative.progress.total)}% · ${initiative.progress.done}/${initiative.progress.total}</span>${doneBar(initiative.progress, { size: "", key: `initiative:${initiative.id}` })}</span>
    </div>
    ${streamDecision(initiative, ctx)}
    ${initiativeScope(initiative)}
    ${phases}
  </section>`;
}

/** Las dependencias como grafo por capas: cada unit a la derecha de aquello de lo que depende. */
function dependencyGraph(work) {
  if (!work.edges.length) return "";
  const units = new Map(allUnits(work).map((unit) => [unit.ref, unit]));
  const involved = [...new Set(work.edges.flatMap((edge) => [edge.from, edge.to]))].filter((ref) => units.has(ref));
  const level = new Map();
  const depth = (ref, seen = new Set()) => {
    if (level.has(ref)) return level.get(ref);
    if (seen.has(ref)) return 0;
    seen.add(ref);
    const deps = work.edges.filter((edge) => edge.from === ref).map((edge) => edge.to);
    const value = deps.length ? 1 + Math.max(...deps.map((dep) => depth(dep, seen))) : 0;
    level.set(ref, value);
    return value;
  };
  involved.forEach((ref) => depth(ref));
  const columns = [];
  for (const ref of involved) (columns[level.get(ref)] ??= []).push(ref);
  const W = 176, H = 38, GX = 64, GY = 14, PAD = 12;
  const position = new Map();
  columns.forEach((column, x) => column.forEach((ref, y) => position.set(ref, { x: PAD + x * (W + GX), y: PAD + y * (H + GY) })));
  const width = PAD * 2 + columns.length * (W + GX) - GX;
  const height = PAD * 2 + Math.max(...columns.map((column) => column.length)) * (H + GY) - GY;
  const edges = work.edges.filter((edge) => position.has(edge.from) && position.has(edge.to)).map((edge) => {
    const from = position.get(edge.to); const to = position.get(edge.from);
    const x1 = from.x + W, y1 = from.y + H / 2, x2 = to.x, y2 = to.y + H / 2, mid = (x1 + x2) / 2;
    const cross = edge.cross ? `<title>${t`${esc(edge.from)} espera a ${esc(edge.to)}, de otra initiative y sin terminar`}</title>` : "";
    return `<path class="g-edge${edge.cross ? " cross" : ""}" d="M${x1},${y1} C${mid},${y1} ${mid},${y2} ${x2 - 4},${y2}" marker-end="url(#arrow)">${cross}</path>`;
  }).join("");
  const crossing = work.edges.some((edge) => edge.cross)
    ? `<p class="small graph-note tone-waiting">${t("Las líneas discontinuas esperan a una unit sin terminar de otra initiative: una initiative no espera a otra. Ponlas en la misma o quita la dependencia (degradación elegante).")}</p>`
    : "";
  const nodes = [...position].map(([ref, at]) => {
    const unit = units.get(ref);
    return `<a href="#/trabajo?unit=${encodeURIComponent(ref)}" class="g-node tone-${toneOfUnit(unit.status)}" data-tip="${esc(unit.title)}" data-tip-title="${esc(ref)} · ${esc(meta(UNIT_STATUS, unit.status).label)}">
      <rect x="${at.x}" y="${at.y}" width="${W}" height="${H}" rx="8"/><rect class="g-mark" x="${at.x}" y="${at.y}" width="5" height="${H}" rx="2"/>
      <text x="${at.x + 14}" y="${at.y + H / 2 + 4}">${esc((unit.id ?? ref).slice(0, 22))}</text></a>`;
  }).join("");
  return `<section class="card section" data-section="work">
    <div class="card-head"><h2>${t("Dependencias")}</h2><span class="muted small">${t("cada unit va a la derecha de lo que necesita terminado")}</span></div>
    <div class="graph-scroll"><svg class="graph" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${t("Grafo de dependencias entre units")}">
      <defs><marker id="arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="8" markerHeight="8" orient="auto"><path class="g-arrow" d="M0,0 L8,4 L0,8 z"/></marker></defs>
      ${edges}${nodes}</svg></div>
    ${crossing}
  </section>`;
}

const RUN_LAYOUT = { PENDING: [70, 60], DEVELOPING: [215, 60], AUDITING: [375, 60], COMPLETED: [530, 60], DEBUGGING: [295, 175], ESCALATED: [455, 175], FAILED: [610, 175] };

/** El ciclo de código de la unit: los estados y transiciones del modelo, el actual resaltado y lo que puede seguir. */
function runMachine(machine, run) {
  const W = 112, H = 36;
  const next = new Set(machine.transitions[run.state] ?? []);
  const has = (from, to) => (machine.transitions[from] ?? []).includes(to);
  const edges = [];
  for (const [from, targets] of Object.entries(machine.transitions)) {
    for (const to of targets) {
      const [x1, y1] = RUN_LAYOUT[from]; const [x2, y2] = RUN_LAYOUT[to];
      const bend = has(to, from) ? 18 : 0;
      const dx = x2 - x1, dy = y2 - y1, length = Math.hypot(dx, dy) || 1;
      const cx = (x1 + x2) / 2 - (dy / length) * bend, cy = (y1 + y2) / 2 + (dx / length) * bend;
      const trim = (x, y, towardX, towardY) => {
        const ux = towardX - x, uy = towardY - y, scale = Math.min((W / 2 + 4) / Math.abs(ux || 1), (H / 2 + 4) / Math.abs(uy || 1));
        return [x + ux * Math.min(scale, 0.9), y + uy * Math.min(scale, 0.9)];
      };
      const [sx, sy] = trim(x1, y1, cx, cy); const [ex, ey] = trim(x2, y2, cx, cy);
      edges.push(`<path class="m-edge ${from === run.state ? "m-next" : ""}" d="M${sx},${sy} Q${cx},${cy} ${ex},${ey}" marker-end="url(#m-arrow)"/>`);
    }
  }
  const nodes = machine.states.map((state) => {
    const [x, y] = RUN_LAYOUT[state] ?? [0, 0];
    const entry = meta(RUN_STATE, state);
    const cls = state === run.state ? "m-current" : next.has(state) ? "m-possible" : "";
    return `<g class="m-node tone-${entry.tone} ${cls}"><rect x="${x - W / 2}" y="${y - H / 2}" width="${W}" height="${H}" rx="18"/>
      <text x="${x}" y="${y + 4}" text-anchor="middle">${esc(entry.label)}</text></g>`;
  }).join("");
  return `<svg class="machine" viewBox="0 0 690 220" role="img" aria-label="${t`Ciclo de código: ahora ${esc(meta(RUN_STATE, run.state).label)}`}">
    <defs><marker id="m-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto"><path class="m-arrowhead" d="M0,0 L8,4 L0,8 z"/></marker></defs>
    ${edges.join("")}${nodes}</svg>
    <div class="legend"><span><i class="seg-active"></i>${t("ahora")}</span><span><i class="seg-ready"></i>${t("puede seguir")}</span></div>`;
}

/** El tiempo de la unit abierta, pedido una vez por cada estado de la unit; una respuesta tardía no pisa a la siguiente. */
const unitTime = { key: null, data: null, error: null };

function timeSection(ctx, unit) {
  if (!ctx.source.time) return "";
  const key = `${unit.ref}|${ctx.view.section_hash?.work ?? ""}`;
  if (unitTime.key !== key) {
    const kept = unitTime.key?.startsWith(`${unit.ref}|`) ? unitTime.data : null;
    Object.assign(unitTime, { key, data: kept, error: null });
    ctx.source.time(unit.ref).then((data) => ({ data }), (error) => ({ error: error.message })).then((result) => {
      if (unitTime.key !== key) return;
      Object.assign(unitTime, result);
      ctx.repaint();
    });
  }
  const { data, error } = unitTime;
  const body = error ? `<p class="muted small">${t`${icon("alert")} No se pudo leer: ${esc(error)}`}</p>`
    : !data ? t('<p class="muted small">Leyendo los tiempos…</p>')
      : !data.measured ? t('<p class="muted small">Nadie midió tiempos en esta tarea.</p>')
        : `<p class="small">${t`${duration(data.wall_ms)} desde que empezó; se explica el ${data.coverage.percent} %.${data.queued_ms ? t` Antes esperó ${duration(data.queued_ms)} en la cola.` : ""}`}</p>
      <table class="time-table"><thead><tr><th scope="col">${t("En qué")}</th><th scope="col">${t("Tiempo")}</th><th scope="col">${t("Del total")}</th></tr></thead><tbody>
      ${Object.values(data.kinds).map((kind) => `<tr><td>${esc(sentence(kind.what))}${kind.failed ? ` <span class="muted small">(${plural(kind.failed, t("falló"), t("fallaron"))})</span>` : ""}</td><td>${duration(kind.ms)}</td><td>${kind.percent} %</td></tr>`).join("")}
      <tr class="muted"><td>${t("Sin medir")}</td><td>${duration(data.unknown.ms)}</td><td>${data.unknown.percent} %</td></tr></tbody></table>
      <p class="muted small">${t`Varias cosas pueden pasar a la vez, así que no suman el total.${data.account_pauses_ms ? t` La cuenta estuvo en pausa ${duration(data.account_pauses_ms)}.` : ""}`}</p>`;
  return `<h3 class="drawer-section">${t("En qué se fue el tiempo")}</h3>${body}`;
}
const sentence = (text) => text.charAt(0).toUpperCase() + text.slice(1);

function drawer(ctx, ref) {
  const unit = allUnits(ctx.view.work).find((entry) => entry.ref === ref);
  const close = new URLSearchParams(ctx.route.params);
  close.delete("unit");
  const back = `#/trabajo${close.toString() ? `?${close}` : ""}`;
  if (!unit) return `<a class="drawer-backdrop" href="${back}" aria-label="${t("Cerrar")}"></a><aside class="drawer" role="dialog" aria-label="Unit"><div class="drawer-head"><h2>${esc(ref)}</h2><a class="icon-button" href="${back}" aria-label="${t("Cerrar")}">${icon("close")}</a></div><div class="empty">${t("Esta unit ya no está en el árbol.")}</div></aside>`;
  const events = ctx.activity.filter((entry) => entry.ref === unit.ref || entry.ref === unit.block.ref);
  const audit = unit.block.audit;
  const facts = [
    ["Initiative", `${esc(unit.initiative.title)} <span class="mono muted">${esc(unit.initiative.id)}</span>`],
    [t("Fase"), `${esc(kindLabel(unit.phase.kind))} · ${esc(unit.phase.title)}`],
    [t("Bloque"), `${esc(unit.block.title)} <span class="mono muted">${esc(unit.block.id)}</span>`],
    [t("Tipo"), esc(unit.kind ?? "—")], [t("Riesgo"), esc(unit.risk ?? "—")], [t("Rol"), esc(unit.role ? roleLabel(unit.role) : "—")],
    [t("Depende de"), unit.depends_on.length ? unit.depends_on.map((dep) => `<a class="mono" href="#/trabajo?unit=${encodeURIComponent(dep)}">${esc(dep)}</a>`).join(", ") : t("nada")],
  ];
  return `<a class="drawer-backdrop" href="${back}" aria-label="${t("Cerrar el detalle")}"></a>
  <aside class="drawer" role="dialog" aria-label="${t`Detalle de ${esc(unit.ref)}`}">
    <div class="drawer-head"><div class="min0"><span class="mono small muted">${esc(unit.ref)}</span><h2>${esc(unit.title)}</h2></div>
      <a class="icon-button" href="${back}" aria-label="${t("Cerrar")}">${icon("close")}</a></div>
    <div class="row">${chip(UNIT_STATUS, unit.status, { spin: true })}${unit.code_run ? chip(RUN_STATE, unit.code_run.state, { spin: true }) : ""}${unit.code_run ? rounds(unit.code_run) : ""}<span class="spacer"></span>${sourceLink(unit.source)}</div>
    ${unit.goal && unit.goal !== unit.title ? `<p class="drawer-goal">${esc(unit.goal)}</p>` : ""}
    <dl class="facts">${facts.map(([key, value]) => `<dt>${esc(key)}</dt><dd>${value}</dd>`).join("")}</dl>
    ${unit.code_run ? `<h3 class="drawer-section">${t("Ciclo de código")}</h3>${runMachine(ctx.view.work.run_machine, unit.code_run)}` : ""}
    ${audit ? `<h3 class="drawer-section">${t("Última auditoría del bloque")}</h3><div class="row">${chip(VERDICT, audit.verdict)}<span class="muted small">${audit.actor ? t`por ${esc(audit.actor)} · ` : ""}${timeTag(audit.at)}</span>${audit.culprits.length ? `<span class="small">${t`señala a ${audit.culprits.map((culprit) => `<span class="mono">${esc(culprit)}</span>`).join(", ")}`}</span>` : ""}</div>` : ""}
    ${timeSection(ctx, unit)}
    <h3 class="drawer-section">${t("Lo que le pasó")}</h3>
    ${events.length ? `<ol class="mini-timeline">${events.map((entry) => `<li><span class="kind-dot kind-${entry.kind}">${icon(ACTIVITY_ICON[entry.kind] ?? "pulse")}</span><span>${esc(entry.title)}<br><span class="muted small">${entry.actor ? `${esc(entry.actor)} · ` : ""}${timeTag(entry.at)}</span></span></li>`).join("")}</ol>` : t('<div class="empty">Sin actividad registrada</div>')}
  </aside>`;
}

const WorkView = {
  act: decide,
  render(ctx) {
    const work = ctx.view.work;
    const params = ctx.route.params;
    const group = STATUS_GROUPS.find((entry) => entry.id === (params.get("status") ?? "")) ?? STATUS_GROUPS[0];
    const units = allUnits(work);
    const keep = (unit) => group.match(unit.status);
    const base = Object.fromEntries([...params].filter(([key]) => key !== "unit"));
    const filters = STATUS_GROUPS.map((entry) => {
      const count = units.filter((unit) => entry.match(unit.status)).length;
      const query = new URLSearchParams(base);
      if (entry.id) query.set("status", entry.id); else query.delete("status");
      return `<a class="filter ${entry.tone ? `tone-${entry.tone}` : ""}" href="#/trabajo${query.toString() ? `?${query}` : ""}" aria-pressed="${entry === group}">${esc(entry.label)} <span class="badge soft">${count}</span></a>`;
    }).join("");
    const cards = work.initiatives.map((initiative) => initiativeCard(initiative, keep, base, ctx)).join("");
    return `<div class="view-title"><h1>${t("Trabajo")}</h1><p>${t`${plural(work.progress.total, "unit", "units")} · ${percent(work.progress.done, work.progress.total)}% hecho`}</p></div>
      ${partsTable(work.parts, ctx.view.past)}
      <div class="filters" data-keyed>${filters}<span class="spacer"></span><input class="search" type="search" placeholder="${t("Buscar unit (/)")}" aria-label="${t("Buscar unit")}"></div>
      ${cards || `<div class="empty">${units.length ? t("Ninguna unit en este filtro") : t("Todavía no hay trabajo planificado")}</div>`}
      ${dependencyGraph(work)}
      ${params.get("unit") ? drawer(ctx, params.get("unit")) : ""}`;
  },
  search(root, term) {
    for (const row of $$(".unit-row", root)) row.hidden = Boolean(term) && !row.dataset.text.includes(term);
    for (const block of $$(".block", root)) block.hidden = $$(".unit-row", block).every((row) => row.hidden);
    for (const phase of $$(".phase", root)) { phase.hidden = $$(".block", phase).every((block) => block.hidden); if (term) phase.open = true; }
  },
  // El cajón que se acaba de abrir recibe el foco; uno que sólo se conservó al repintar, no lo roba.
  settled(root, ctx, { fresh }) {
    const drawer = ctx.route.params.get("unit") ? $(".drawer", root) : null;
    if (drawer && fresh.some((node) => node.contains(drawer))) $(".icon-button", drawer)?.focus();
  },
  escape(ctx) {
    if (!ctx.route.params.get("unit")) return;
    const params = Object.fromEntries([...ctx.route.params].filter(([key]) => key !== "unit"));
    ctx.navigate("trabajo", params);
  },
};
