// «Ahora» (I2, 18.1.0): qué hace Nilo, dónde está el flujo, qué sigue y qué espera de ti, de un vistazo.

const ROLE_VERB = {
  developer: t("El developer trabaja en"),
  auditor: t("El auditor revisa"),
  debugger: t("El debugger investiga"),
  orchestrator: t("La sesión trabaja en"),
  explorer: t("El explorer recorre"),
  "ui-ux": t("El ui-ux diseña"),
  hack: t("El hack prueba la seguridad de"),
};

/** La frase grande: quién hace qué ahora mismo, o por qué no se mueve nada. */
function headline(view) {
  const { active, next, elsewhere } = view.now;
  const busy = elsewhere.filter((entry) => entry.open_units);
  if (next?.owner_decision) return { tone: "waiting", icon: "question", text: t("Nilo espera una decisión tuya") };
  const doing = active ? t`«${active.goal ?? active.unit_id}»` : null;
  // Lo elegido y sin empezar no lo trabaja nadie (F1, 1.8.0).
  if (active?.status === "READY") return { tone: "ready", icon: "clock", text: t`Lo siguiente es ${doing}` };
  if (active) {
    const verb = ROLE_VERB[active.actor_role] ?? t`El ${roleLabel(active.actor_role)} trabaja en`;
    return { tone: active.status === "BLOCKED" ? "blocked" : "active", icon: meta(ROLE, active.actor_role).icon, text: `${verb} ${doing}` };
  }
  if (busy.length) return { tone: "active", icon: meta(ROLE, "orchestrator").icon, text: t`${either(busy[0].unattended, "La sesión desatendida", "Otra sesión")} trabaja en ${busy.map((entry) => entry.title).join(", ")}` };
  if (!view.work.progress.total) return { tone: "ready", icon: "map", text: t("Todavía no hay trabajo planificado") };
  if (view.work.progress.closed === view.work.progress.total) return { tone: "done", icon: "check", text: t("Todo el trabajo planificado está hecho") };
  return { tone: "ready", icon: "clock", text: t("Nilo está esperando el siguiente paso") };
}

function rounds(run) {
  if (!run?.max_rounds) return "";
  const dots = Array.from({ length: run.max_rounds }, (_, index) =>
    `<span class="round ${index + 1 < run.round ? "used" : index + 1 === run.round ? "current" : ""}"></span>`).join("");
  return `<span class="rounds" title="${t`Ronda ${run.round} de ${run.max_rounds}`}" aria-label="${t`Ronda ${run.round} de ${run.max_rounds}`}">${dots}<span class="small muted">${t`ronda ${run.round} de ${run.max_rounds}`}</span></span>`;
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
      ${active?.goal && !line.text.includes(active.goal) ? `<p class="hero-goal">${esc(active.goal)}</p>` : ""}
      <div class="row hero-meta">
        ${active ? chip(UNIT_STATUS, active.status, { spin: true, stateKey: `unit:${active.unit_id}` }) : ""}
        ${active?.code_run ? chip(RUN_STATE, active.code_run.state, { spin: true, stateKey: `run:${active.unit_id}` }) : ""}
        ${rounds(active?.code_run)}
        ${crumbs ? `<a class="crumbs" href="#/trabajo?unit=${encodeURIComponent(active.unit_id)}">${crumbs}</a>` : ""}
      </div>
    </div>
  </section>`;
}

/** Lo que puede hacer él para que siga, según la causa; las demás no le piden nada. */
const OWNER_LINK = { "human-gate": ["#/decisiones", t("Contestar")], "stream-paused": ["#/trabajo", t("Ver lo que está en pausa")] };
const ownerLink = (code, cls = "button primary") => (OWNER_LINK[code] ? `<p><a class="${cls}" href="${OWNER_LINK[code][0]}">${OWNER_LINK[code][1]}</a></p>` : "");

function nextStep({ next, together = [] }, units) {
  if (!next) return "";
  const beside = together.length ? `<p class="small muted">${t`A la vez puede empezar ${together.slice(0, 3).map((entry) => unitName(entry.unit, units)).join(", ")}${together.length > 3 ? t` y ${together.length - 3} más` : ""}.`}</p>` : "";
  return `<section class="card next ${next.owner_decision ? "tone-waiting owner" : ""}" data-section="now">
    <div class="card-head"><h2>${t("Siguiente paso")}</h2><span class="spacer"></span>${next.owner_decision ? `<span class="chip tone-waiting" data-pulse-key="now:owner">${t`${icon("question")}Te toca a ti`}</span>` : ""}</div>
    <p class="next-do">${esc(next.for_owner ?? next.do)}</p>
    ${evidenceText(next.cause, units)}${ownerLink(next.cause?.code) || (next.owner_decision ? commandBox(next.command) : "")}${beside}
    ${next.for_owner ? `<details data-key="now:step"><summary class="small muted">${t("Lo que Nilo le dice al agente")}</summary>
      <p class="small">${esc(next.do)}</p>${next.why ? `<p class="muted small next-why">${esc(next.why)}</p>` : ""}${next.owner_decision ? "" : commandBox(next.command)}</details>` : ""}
  </section>`;
}

/** Una tarea por lo que hace, con enlace a su detalle; si no está en el plan, su número. */
const unitName = (ref, units) => (units.has(ref) ? `<a href="#/trabajo?unit=${encodeURIComponent(ref)}">${esc(units.get(ref).title)}</a>` : `<span class="mono">${esc(ref)}</span>`);

/** Con qué se decidió una espera, en palabras y con enlace; lo que no se sabe no se dice. */
function evidenceText(cause, units) {
  const { on, with: other, questions, until, account, provider, phase, open, run } = cause?.evidence ?? {};
  const parts = [on ? t`espera a ${[on].flat().map((ref) => unitName(ref, units)).join(", ")}` : "", other ? t`va después de ${[other].flat().map((ref) => unitName(ref, units)).join(", ")}` : "",
    phase && open ? t`es de la fase ${esc(phase)} y sigue abierta la ${esc(open)}` : "", questions && !OWNER_LINK[cause.code] ? t('<a href="#/decisiones">ver la pregunta</a>') : "",
    provider ? t`cuenta de ${esc(provider === "codex" ? "Codex" : provider === "claude" ? "Claude" : provider)}${account && account !== "default" ? ` ${esc(account)}` : ""}` : "", run ? t`en ${esc(run)}` : "",
    until ? t`hasta ${esc(fullDate(until))}` : "", cause?.since ? t`desde ${timeTag(cause.since)}` : ""].filter(Boolean);
  return parts.length ? `<p class="small muted">${parts.join(" · ").replace(/^./, (first) => first.toUpperCase())}</p>` : "";
}

/** Las tareas que esperan lo mismo: a la vista si son pocas, plegadas si son muchas. */
function waitingUnits({ code, total, units: shown }, units) {
  const list = `<ul class="plain waiting-units">${shown.map((entry) => `<li>${unitName(entry.unit, units)}${evidenceText({ code, ...entry }, units)}</li>`).join("")}
    ${total > shown.length ? `<li class="muted small">${t`y ${total - shown.length} más`}</li>` : ""}</ul>`;
  return total <= 3 ? list : `<details data-key="wait:${esc(code)}:units"><summary class="small">${plural(total, t("tarea"), t("tareas"))}</summary>${list}</details>`;
}

/** Por qué no avanza lo que no avanza (F1, 1.8.0): primero lo que te toca, después lo que se resuelve solo. */
function waitingCard({ waits = [], blockers = [] }, units) {
  if (!waits.length && !blockers.length) return "";
  const stops = blockers.map((blocker, index) => `<li class="wait tone-${blocker.owner_decision ? "waiting" : "blocked"}" data-key="blocker:${index}:${esc(blocker.code ?? "")}"><span class="wait-icon">${icon(blocker.owner_decision ? "question" : "alert")}</span><div class="min0">
      <b>${esc(blocker.words ?? blocker.detail ?? blocker.code)}</b>${evidenceText(blocker.cause, units)}
      <details data-key="blocker:${index}:detail"><summary class="small muted">${t("Lo que Nilo le dice al agente")}</summary><p class="small">${esc(blocker.detail ?? blocker.message ?? blocker.code)}</p>${blocker.command ? commandBox(blocker.command) : ""}</details></div></li>`);
  const groups = waits.map((group) => `<li class="wait tone-${group.yours ? "waiting" : "muted"}" data-key="wait:${esc(group.code)}"><span class="wait-icon">${icon(group.yours ? "question" : "clock")}</span><div class="min0">
      <b>${esc(group.words)}</b>${waitingUnits(group, units)}${group.yours ? ownerLink(group.code, "button") : ""}</div></li>`);
  return `<section class="card section" data-section="now"><div class="card-head"><h2>${t("Qué está esperando")}</h2></div><ul class="plain waits">${[...stops, ...groups].join("")}</ul></section>`;
}

/** Lo que trabajan otras sesiones (EI3, 1.8.0): quién y con qué, para quien sólo mira. */
function elsewhereCard(elsewhere) {
  const busy = elsewhere.filter((entry) => entry.open_units);
  if (!busy.length) return "";
  const who = (entry) => `${entry.unattended ? t("La sesión desatendida") : t("Una sesión")}${entry.provider ? t` de ${entry.provider === "codex" ? "Codex" : "Claude"}` : ""}`;
  return `<section class="card section" data-section="now"><div class="card-head"><h2>${t("En otras sesiones")}</h2><span class="badge soft">${busy.length}</span></div>
    <ul class="findings">${busy.map((entry) => `<li><b>${esc(who(entry))}</b> ${t`trabaja en «${esc(entry.title)}»: ${plural(entry.open_units, t("tarea abierta"), t("tareas abiertas"))}.
      ${entry.working.map((unit) => `<div class="small"><a class="mono" href="#/trabajo?unit=${encodeURIComponent(unit.unit)}">${esc(unit.unit)}</a> <span class="muted">${esc(unit.goal)}</span></div>`).join("")}`}</li>`).join("")}</ul>
  </section>`;
}

function signals(view) {
  const { blockers, human_gate: gate, deploy } = view.now.signals;
  const published = DEPLOY_STATUS[deploy] ?? { label: t("Nada publicado"), tone: "muted" };
  const deployText = deploy === "FAILED" && view.deploy.last?.restored ? t("Falló; sigue la anterior") : published.label;
  const tile = (href, tone, glyph, value, label) => `<a class="card stat tone-${tone}" href="${href}" data-section="now" data-tilt>
    <span class="stat-icon">${icon(glyph)}</span><span class="stat-text"><span class="stat-value ${typeof value === "number" ? "" : "words"}"${typeof value === "number" ? ` data-count-key="now:${esc(label)}" data-count="${value}"` : ""}>${value}</span><span class="stat-label">${esc(label)}</span></span></a>`;
  return `<div class="grid grid-3 signals">
    ${tile(view.work.totals.BLOCKED ? "#/trabajo?status=BLOCKED" : "#/ahora", blockers ? "blocked" : "done", blockers ? "block" : "check", blockers, blockers === 1 ? t("bloqueo") : t("bloqueos"))}
    ${tile("#/decisiones", gate ? "waiting" : "done", gate ? "question" : "check", gate, gate === 1 ? t("pregunta para ti") : t("preguntas para ti"))}
    ${tile("#/actividad?kind=deploy", published.tone, "rocket", esc(deployText), t("publicación"))}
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
    const label = { absent: t("no hay"), current: t("aquí"), done: t("hecha"), blocked: t("bloqueada"), active: t("en curso"), ready: t("por hacer") }[state];
    return `<li class="step step-${state}" data-tip="${esc(entry.purpose)}" data-tip-title="${esc(kind.label)}" tabindex="0">
      <span class="step-dot">${icon(state === "done" ? "check" : kind.icon)}</span>
      <span class="step-name">${esc(kind.label)}</span>
      <span class="step-meta">${phases.length ? `${done}/${total} · ${label}` : label}</span>
    </li>`;
  }).join("");
  return `<section class="card section" data-section="flow">
    <div class="card-head"><h2>${t("Flujo")}</h2><span class="muted small">${esc(initiative.title)}</span>${flow.initiatives.length > 1 ? `<span class="spacer"></span><span class="chip plain">${plural(flow.initiatives.length, t("parte"), t("partes"))}</span>` : ""}</div>
    <ol class="stepper">${steps}</ol>
  </section>`;
}

const STATUS_SEGMENTS = [
  ["DONE", "seg-done", t("Hechas")], ["IN_PROGRESS", "seg-active", t("En curso")], ["AWAITING_AUDIT", "seg-waiting", t("Esperan auditoría")],
  ["AWAITING_SECURITY_RETEST", "seg-waiting", t("Esperan retest")], ["BLOCKED", "seg-blocked", t("Bloqueadas")], ["READY", "seg-ready", t("Listas")],
  ["REMOVED", "seg-muted", t("Retiradas")],
];

function overall(work) {
  const { totals, progress } = work;
  const parts = STATUS_SEGMENTS.map(([status, cls, label]) => ({ value: totals[status] ?? 0, cls, label }));
  return `<section class="card" data-section="work">
    <div class="card-head"><h2>${t("Avance")}</h2></div>
    <div class="big-number"><span data-count-key="now:percent" data-count="${percent(progress.done, progress.total)}">${percent(progress.done, progress.total)}</span><small>%</small></div>
    <p class="muted small">${t`${progress.done} de ${plural(progress.total, t("tarea hecha"), t("tareas hechas"))}`}</p>
    ${stackedBar(parts, progress.total, { size: "thick", key: "now:overall" })}
    <div class="legend">${parts.filter((part) => part.value).map((part) => `<span><i class="${part.cls}"></i>${esc(part.label)} ${part.value}</span>`).join("")}</div>
  </section>`;
}

/** De qué cuenta gasta un agente vivo (CU3, 1.7.4); si no consta, se dice: no se supone la principal. */
const spendsFrom = (worker) => `<span class="flight-account">${esc(worker?.account ?? t("cuenta sin identificar"))}</span>`;

function inFlight(view, units) {
  const workerOf = (entry) => (view.now.workers ?? []).find((worker) => worker.target === entry.unit && worker.role === entry.role);
  const rows = view.now.in_flight.map((entry) => `<li class="flight">
      <span class="flight-role tone-active">${icon(meta(ROLE, entry.role).icon)}</span>
      <span class="flight-who"><span class="ellipsis">${unitName(entry.unit, units)} <span class="muted">· ${esc(roleLabel(entry.role))}${entry.agent ? ` ${esc(entry.agent)}` : ""}</span></span>${workerOf(entry) ? spendsFrom(workerOf(entry)) : ""}</span>
      ${entry.run ? chip(RUN_STATE, entry.run, { spin: true, stateKey: `run:${entry.unit}` }) : chip(UNIT_STATUS, entry.status, { stateKey: `unit:${entry.unit}` })}
    </li>`);
  const live = view.now.live.map((agent) => `<li class="flight">
      <span class="flight-role ${agent.stale ? "tone-muted" : "tone-active"}">${icon(meta(ROLE, agent.role).icon)}</span>
      <span class="flight-who"><span class="ellipsis">${esc(agent.role ?? agent.agent_type ?? t("subagente"))} <span class="muted">${t`· desde ${timeTag(agent.started_at)}`}</span></span>${spendsFrom({ account: agent.account ? `${agent.provider}:${agent.account}` : null })}</span>
      ${agent.stale ? t('<span class="chip tone-muted">Caído</span>') : t('<span class="chip tone-active">Vivo</span>')}
    </li>`);
  return `<section class="card" data-section="now agents">
    <div class="card-head"><h2>${t("En marcha")}</h2><span class="spacer"></span><a class="small" href="#/agentes">${t`Agentes ${icon("arrow")}`}</a></div>
    ${pendingReview(view.now.live_pending_review)}
    ${rows.length || live.length ? `<ul class="flights">${[...rows, ...live].join("")}</ul>` : view.now.live_pending_review?.length ? "" : t('<div class="empty">Ningún agente trabaja ahora</div>')}
  </section>`;
}

function recent(activity) {
  const items = activity.slice(0, 5).map((entry) => `<li><span class="kind-dot kind-${entry.kind}">${icon(ACTIVITY_ICON[entry.kind] ?? "pulse")}</span>
    <span class="ellipsis">${esc(entry.title)}</span><span class="muted small">${timeTag(entry.at)}</span></li>`).join("");
  return `<section class="card" data-section="activity">
    <div class="card-head"><h2>${t("Lo último")}</h2><span class="spacer"></span><a class="small" href="#/actividad">${t`Actividad ${icon("arrow")}`}</a></div>
    ${items ? `<ul class="recent">${items}</ul>` : t('<div class="empty">Todavía no pasó nada</div>')}
  </section>`;
}

const NowView = {
  render(ctx) {
    const view = ctx.view;
    const owner = view.now.owner ?? {};
    const details = [[t("Nombre"), owner.name], [t("Organización"), owner.organization], [t("Rol"), owner.role],
      [t("Ubicación"), owner.location], [t("Zona horaria"), owner.timezone], [t("Correo"), owner.email], [t("Teléfono"), owner.phone],
      ...Object.entries(owner.links ?? {}).map(([network, value]) => [network, value])].filter(([, value]) => value);
    const units = new Map(allUnits(view.work).map((unit) => [unit.ref, unit]));
    const profile = details.length ? `<details class="card section" data-section="now" data-key="now:owner"><summary class="small">${t("Lo que Nilo sabe de ti")}</summary><dl class="facts">${details.map(([label, value]) => `<dt>${esc(label)}</dt><dd>${esc(value)}</dd>`).join("")}</dl></details>` : "";
    return `${hero(view)}
      <div class="grid grid-2 section">${nextStep(view.now, units)}${overall(view.work)}</div>
      ${waitingCard(view.now, units)}
      ${elsewhereCard(view.now.elsewhere)}
      <div class="section">${signals(view)}</div>
      ${stepper(view.flow)}
      <div class="grid grid-2 section">${inFlight(view, units)}${recent(ctx.activity)}</div>
      ${profile}`;
  },
};
