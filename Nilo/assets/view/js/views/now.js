// «Ahora» (I2, 18.1.0): qué hace Nilo, dónde está el flujo, qué sigue y qué espera de ti, de un vistazo.

const ROLE_VERB = {
  developer: "El developer trabaja en",
  auditor: "El auditor revisa",
  debugger: "El debugger investiga",
  orchestrator: "La sesión trabaja en",
  explorer: "El explorer recorre",
  "ui-ux": "El ui-ux diseña",
  hack: "El hack prueba la seguridad de",
};

/** La frase grande: quién hace qué ahora mismo, o por qué no se mueve nada. */
function headline(view) {
  const { active, next, elsewhere } = view.now;
  const busy = elsewhere.filter((entry) => entry.open_units);
  if (next?.owner_decision) return { tone: "waiting", icon: "question", text: "Nilo espera una decisión tuya" };
  if (active) {
    const verb = ROLE_VERB[active.actor_role] ?? `El ${roleLabel(active.actor_role)} trabaja en`;
    return { tone: active.status === "BLOCKED" ? "blocked" : "active", icon: meta(ROLE, active.actor_role).icon, text: `${verb} ${active.unit_id}` };
  }
  if (busy.length) return { tone: "active", icon: meta(ROLE, "orchestrator").icon, text: `${busy[0].unattended ? "La sesión desatendida" : "Otra sesión"} trabaja en ${busy.map((entry) => entry.title).join(", ")}` };
  if (!view.work.progress.total) return { tone: "ready", icon: "map", text: "Todavía no hay trabajo planificado" };
  if (view.work.progress.closed === view.work.progress.total) return { tone: "done", icon: "check", text: "Todo el trabajo planificado está hecho" };
  return { tone: "ready", icon: "clock", text: "Nilo está esperando el siguiente paso" };
}

function rounds(run) {
  if (!run?.max_rounds) return "";
  const dots = Array.from({ length: run.max_rounds }, (_, index) =>
    `<span class="round ${index + 1 < run.round ? "used" : index + 1 === run.round ? "current" : ""}"></span>`).join("");
  return `<span class="rounds" title="Ronda ${run.round} de ${run.max_rounds}" aria-label="Ronda ${run.round} de ${run.max_rounds}">${dots}<span class="small muted">ronda ${run.round} de ${run.max_rounds}</span></span>`;
}

function hero(view) {
  const line = headline(view);
  const active = view.now.active;
  const place = active?.placement;
  const crumbs = place ? [place.initiative, place.phase, place.block, place.unit].filter(Boolean)
    .map((part, index) => `<span class="crumb">${index ? icon("chevron") : ""}${esc(part)}</span>`).join("") : "";
  return `<section class="card hero tone-${line.tone}" data-section="now" data-tilt>
    <div class="hero-icon ${line.tone === "active" ? "pulsing" : ""}" data-depth="14">${icon(line.icon)}</div>
    <div class="hero-body" data-depth="5">
      <h1 class="hero-line">${esc(line.text)}</h1>
      ${active?.goal ? `<p class="hero-goal">${esc(active.goal)}</p>` : ""}
      <div class="row hero-meta">
        ${active ? chip(UNIT_STATUS, active.status, { spin: true, stateKey: `unit:${active.unit_id}` }) : ""}
        ${active?.code_run ? chip(RUN_STATE, active.code_run.state, { spin: true, stateKey: `run:${active.unit_id}` }) : ""}
        ${rounds(active?.code_run)}
        ${crumbs ? `<a class="crumbs" href="#/trabajo?unit=${encodeURIComponent(active.unit_id)}">${crumbs}</a>` : ""}
      </div>
    </div>
  </section>`;
}

function nextStep(next) {
  if (!next) return "";
  return `<section class="card next ${next.owner_decision ? "tone-waiting owner" : ""}" data-section="now">
    <div class="card-head"><h2>Siguiente paso</h2><span class="spacer"></span>${next.owner_decision ? `<span class="chip tone-waiting" data-pulse-key="now:owner">${icon("question")}Te toca a ti</span>` : ""}</div>
    <p class="next-do">${esc(next.for_owner ?? next.do)}</p>
    ${next.owner_decision ? commandBox(next.command) : ""}
    ${next.for_owner ? `<details data-key="now:step"><summary class="small muted">Lo que Nilo le dice al agente</summary>
      <p class="small">${esc(next.do)}</p>${next.why ? `<p class="muted small next-why">${esc(next.why)}</p>` : ""}${next.owner_decision ? "" : commandBox(next.command)}</details>` : ""}
  </section>`;
}

/** Lo que trabajan otras sesiones (EI3, 1.8.0): quién y con qué, para quien sólo mira. */
function elsewhereCard(elsewhere) {
  const busy = elsewhere.filter((entry) => entry.open_units);
  if (!busy.length) return "";
  const who = (entry) => `${entry.unattended ? "La sesión desatendida" : "Una sesión"}${entry.provider ? ` de ${entry.provider === "codex" ? "Codex" : "Claude"}` : ""}`;
  return `<section class="card section" data-section="now"><div class="card-head"><h2>En otras sesiones</h2><span class="badge soft">${busy.length}</span></div>
    <ul class="findings">${busy.map((entry) => `<li><b>${esc(who(entry))}</b> trabaja en «${esc(entry.title)}»: ${plural(entry.open_units, "tarea abierta", "tareas abiertas")}.
      ${entry.working.map((unit) => `<div class="small"><a class="mono" href="#/trabajo?unit=${encodeURIComponent(unit.unit)}">${esc(unit.unit)}</a> <span class="muted">${esc(unit.goal)}</span></div>`).join("")}</li>`).join("")}</ul>
  </section>`;
}

function signals(view) {
  const { blockers, human_gate: gate, deploy } = view.now.signals;
  const deployTone = deploy === "FAILED" ? "blocked" : deploy === "DEPLOYED" ? "done" : deploy === "PENDING" ? "waiting" : "muted";
  const deployText = { FAILED: "Falló el último", DEPLOYED: "Desplegado", PENDING: "Pendiente" }[deploy] ?? "Sin despliegues";
  const tile = (href, tone, glyph, value, label) => `<a class="card stat tone-${tone}" href="${href}" data-section="now" data-tilt>
    <span class="stat-icon">${icon(glyph)}</span><span class="stat-text"><span class="stat-value ${typeof value === "number" ? "" : "words"}"${typeof value === "number" ? ` data-count-key="now:${esc(label)}" data-count="${value}"` : ""}>${value}</span><span class="stat-label">${esc(label)}</span></span></a>`;
  return `<div class="grid grid-3 signals">
    ${tile("#/trabajo?status=BLOCKED", blockers ? "blocked" : "done", blockers ? "block" : "check", blockers, blockers === 1 ? "bloqueo" : "bloqueos")}
    ${tile("#/decisiones", gate ? "waiting" : "done", gate ? "question" : "check", gate, gate === 1 ? "pregunta para ti" : "preguntas para ti")}
    ${tile("#/actividad?kind=deploy", deployTone, "rocket", esc(deployText), "despliegue")}
  </div>`;
}

/** El estado de un tipo de fase en la initiative: el de sus fases juntas. */
function kindState(phases, current) {
  if (!phases.length) return "absent";
  if (current) return "current";
  if (phases.every((phase) => phase.status === "DONE")) return "done";
  if (phases.some((phase) => phase.status === "BLOCKED")) return "blocked";
  if (phases.some((phase) => phase.status === "ACTIVE")) return "active";
  return "ready";
}

function stepper(flow) {
  const initiative = flow.initiatives.find((entry) => entry.id === flow.current?.initiative)
    ?? flow.initiatives.find((entry) => entry.status !== "DONE") ?? flow.initiatives.at(-1);
  if (!initiative) return "";
  const steps = flow.kinds.map((entry) => {
    const phases = initiative.phases.filter((phase) => phase.kind === entry.kind);
    const done = phases.reduce((sum, phase) => sum + phase.progress.closed, 0);
    const total = phases.reduce((sum, phase) => sum + phase.progress.total, 0);
    const state = kindState(phases, flow.current?.kind === entry.kind && flow.current?.initiative === initiative.id);
    const kind = meta(PHASE_KIND, entry.kind);
    const label = { absent: "no hay", current: "aquí", done: "hecha", blocked: "bloqueada", active: "en curso", ready: "por hacer" }[state];
    return `<li class="step step-${state}" data-tip="${esc(entry.purpose)}" data-tip-title="${esc(kind.label)}" tabindex="0">
      <span class="step-dot">${icon(state === "done" ? "check" : kind.icon)}</span>
      <span class="step-name">${esc(kind.label)}</span>
      <span class="step-meta">${phases.length ? `${done}/${total} · ${label}` : label}</span>
    </li>`;
  }).join("");
  return `<section class="card section" data-section="flow">
    <div class="card-head"><h2>Flujo</h2><span class="muted small">${esc(initiative.title)}</span>${flow.initiatives.length > 1 ? `<span class="spacer"></span><span class="chip plain">${plural(flow.initiatives.length, "initiative", "initiatives")}</span>` : ""}</div>
    <ol class="stepper">${steps}</ol>
  </section>`;
}

const STATUS_SEGMENTS = [
  ["DONE", "seg-done", "Hechas"], ["IN_PROGRESS", "seg-active", "En curso"], ["AWAITING_AUDIT", "seg-waiting", "Esperan auditoría"],
  ["AWAITING_SECURITY_RETEST", "seg-waiting", "Esperan retest"], ["BLOCKED", "seg-blocked", "Bloqueadas"], ["READY", "seg-ready", "Listas"],
  ["REMOVED", "seg-muted", "Retiradas"],
];

function overall(work) {
  const { totals, progress } = work;
  const parts = STATUS_SEGMENTS.map(([status, cls, label]) => ({ value: totals[status] ?? 0, cls, label }));
  return `<section class="card" data-section="work">
    <div class="card-head"><h2>Avance</h2></div>
    <div class="big-number"><span data-count-key="now:percent" data-count="${percent(progress.done, progress.total)}">${percent(progress.done, progress.total)}</span><small>%</small></div>
    <p class="muted small">${progress.done} de ${plural(progress.total, "unit hecha", "units hechas")}</p>
    ${stackedBar(parts, progress.total, { size: "thick", key: "now:overall" })}
    <div class="legend">${parts.filter((part) => part.value).map((part) => `<span><i class="${part.cls}"></i>${esc(part.label)} ${part.value}</span>`).join("")}</div>
  </section>`;
}

/** De qué cuenta gasta un agente vivo (CU3, 1.7.4); si no consta, se dice: no se supone la principal. */
const spendsFrom = (worker) => `<span class="flight-account">${esc(worker?.account ?? "cuenta sin identificar")}</span>`;

function inFlight(view) {
  const workerOf = (entry) => (view.now.workers ?? []).find((worker) => worker.target === entry.unit && worker.role === entry.role);
  const rows = view.now.in_flight.map((entry) => `<li class="flight">
      <span class="flight-role tone-active">${icon(meta(ROLE, entry.role).icon)}</span>
      <span class="flight-who"><span class="ellipsis"><a href="#/trabajo?unit=${encodeURIComponent(entry.unit)}">${esc(entry.unit)}</a> <span class="muted">· ${esc(roleLabel(entry.role))}${entry.agent ? ` ${esc(entry.agent)}` : ""}</span></span>${workerOf(entry) ? spendsFrom(workerOf(entry)) : ""}</span>
      ${entry.run ? chip(RUN_STATE, entry.run, { spin: true, stateKey: `run:${entry.unit}` }) : chip(UNIT_STATUS, entry.status, { stateKey: `unit:${entry.unit}` })}
    </li>`);
  const live = view.now.live.map((agent) => `<li class="flight">
      <span class="flight-role ${agent.stale ? "tone-muted" : "tone-active"}">${icon(meta(ROLE, agent.role).icon)}</span>
      <span class="flight-who"><span class="ellipsis">${esc(agent.role ?? agent.agent_type ?? "subagente")} <span class="muted">· desde ${timeTag(agent.started_at)}</span></span>${spendsFrom({ account: agent.account ? `${agent.provider}:${agent.account}` : null })}</span>
      ${agent.stale ? '<span class="chip tone-muted">Caído</span>' : '<span class="chip tone-active">Vivo</span>'}
    </li>`);
  return `<section class="card" data-section="now agents">
    <div class="card-head"><h2>En marcha</h2><span class="spacer"></span><a class="small" href="#/agentes">Agentes ${icon("arrow")}</a></div>
    ${pendingReview(view.now.live_pending_review)}
    ${rows.length || live.length ? `<ul class="flights">${[...rows, ...live].join("")}</ul>` : view.now.live_pending_review?.length ? "" : '<div class="empty">Ningún agente trabaja ahora</div>'}
  </section>`;
}

function recent(activity) {
  const items = activity.slice(0, 5).map((entry) => `<li><span class="kind-dot kind-${entry.kind}">${icon(ACTIVITY_ICON[entry.kind] ?? "pulse")}</span>
    <span class="ellipsis">${esc(entry.title)}</span><span class="muted small">${timeTag(entry.at)}</span></li>`).join("");
  return `<section class="card" data-section="activity">
    <div class="card-head"><h2>Lo último</h2><span class="spacer"></span><a class="small" href="#/actividad">Actividad ${icon("arrow")}</a></div>
    ${items ? `<ul class="recent">${items}</ul>` : '<div class="empty">Todavía no pasó nada</div>'}
  </section>`;
}

const NowView = {
  render(ctx) {
    const view = ctx.view;
    const owner = view.now.owner ?? {};
    const details = [["Nombre", owner.name], ["Organización", owner.organization], ["Rol", owner.role],
      ["Ubicación", owner.location], ["Zona horaria", owner.timezone], ["Correo", owner.email], ["Teléfono", owner.phone],
      ...Object.entries(owner.links ?? {}).map(([network, value]) => [network, value])].filter(([, value]) => value);
    const profile = details.length ? `<section class="card section" data-section="now"><div class="card-head"><h2>Propietario</h2></div><dl>${details.map(([label, value]) => `<dt>${esc(label)}</dt><dd>${esc(value)}</dd>`).join("")}</dl></section>` : "";
    return `${hero(view)}
      ${profile}
      <div class="grid grid-2 section">${nextStep(view.now.next)}${overall(view.work)}</div>
      ${elsewhereCard(view.now.elsewhere)}
      <div class="section">${signals(view)}</div>
      ${stepper(view.flow)}
      <div class="grid grid-2 section">${inFlight(view)}${recent(ctx.activity)}</div>`;
  },
};
