// «Agentes» (I4, 18.1.0): quién trabajó, en qué y cuánto, en carriles por rol sobre una línea de tiempo.

const ROLE_ORDER = ["orchestrator", "explorer", "ui-ux", "developer", "auditor", "debugger", "hack"];

function delegationTarget(delegation) {
  return delegation.unit ?? delegation.block ?? delegation.planning_context ?? t("el proyecto");
}

function timeline(delegations, now) {
  if (!delegations.length) return t('<div class="empty">Todavía no se delegó nada</div>');
  const since = (delegation) => delegation.dispatched_at ?? delegation.prepared_at;
  const times = delegations.map((delegation) => Date.parse(since(delegation))).filter(Number.isFinite);
  const start = Math.min(...times);
  const end = Math.max(now, ...delegations.map((delegation) => Date.parse(delegation.completed_at ?? "") || 0));
  const span = Math.max(end - start, 60_000);
  const at = (time) => ((time - start) / span) * 100;
  const roles = [...new Set(delegations.map((delegation) => delegation.role))]
    .sort((left, right) => (ROLE_ORDER.indexOf(left) + 1 || 99) - (ROLE_ORDER.indexOf(right) + 1 || 99));
  const nowMark = `<span class="now-mark" data-l="${at(now)}" title="${t("ahora")}"></span>`;
  const lanes = roles.map((role) => {
    const bars = delegations.filter((delegation) => delegation.role === role).map((delegation) => {
      const from = Date.parse(since(delegation));
      const to = delegation.completed_at ? Date.parse(delegation.completed_at) : now;
      const status = meta(DELEGATION_STATUS, delegation.status);
      const target = delegationTarget(delegation);
      const tip = [delegation.objective, `${delegation.model ?? t("modelo sin dato")}${delegation.effort ? t` · esfuerzo ${delegation.effort}` : ""}`,
        `${fullDate(since(delegation))} →${delegation.completed_at ? fullDate(delegation.completed_at) : t("sigue")} (${duration(to - from)})`].filter(Boolean).join("\n");
      const href = delegation.unit ? `#/trabajo?unit=${encodeURIComponent(delegation.unit)}` : "#/agentes";
      return `<a class="bar tone-${status.tone} ${delegation.status === "DISPATCHED" ? "open" : ""}" href="${href}" data-l="${at(from)}" data-w="${Math.max(at(to) - at(from), 0.8)}" data-bar-key="delegation:${esc(delegation.id)}"
        data-tip="${esc(tip)}" data-tip-title="${esc(`${roleLabel(role)} · ${target} · ${status.label}`)}" aria-label="${esc(t`${roleLabel(role)} en ${target}: ${status.label}`)}"><span>${esc(target)}</span></a>`;
    }).join("");
    return `<div class="lane"><div class="lane-name">${icon(meta(ROLE, role).icon)}${esc(roleLabel(role))}</div><div class="lane-track">${bars}${nowMark}</div></div>`;
  }).join("");
  const ticks = Array.from({ length: 5 }, (_, index) => {
    const time = start + (span * index) / 4;
    const label = new Date(time).toLocaleString(pageLocale, span > 36 * 3600_000 ? { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" } : { hour: "2-digit", minute: "2-digit" });
    return `<span class="tick" data-l="${(index / 4) * 100}">${esc(label)}</span>`;
  }).join("");
  return `<div class="lanes">${lanes}<div class="lane axis"><div class="lane-name"></div><div class="lane-track">${ticks}</div></div></div>
    <div class="legend">${["PREPARED", "DISPATCHED", "COMPLETED", "BLOCKED", "FAILED"].map((key) => `<span><i class="seg-${meta(DELEGATION_STATUS, key).tone}"></i>${esc(meta(DELEGATION_STATUS, key).label)}</span>`).join("")}</div>`;
}

function liveAgents(live, pending = []) {
  if (!live.length) return pendingReview(pending) || t('<div class="empty">Ningún subagente vivo ahora</div>');
  return `${pendingReview(pending)}<div class="live-grid">${live.map((agent) => `<div class="live-agent tone-${agent.stale ? "muted" : "active"}">
      <span class="flight-role">${icon(meta(ROLE, agent.role).icon)}</span>
      <span class="min0"><b>${esc(agent.role ?? agent.agent_type ?? t("subagente"))}</b><br><span class="muted small">${t`desde ${timeTag(agent.started_at)}${either(agent.background, " · en segundo plano", "")}`}</span></span>
      ${agent.stale ? t('<span class="chip tone-muted">Caído</span>') : `<span class="chip tone-active">${t`${icon("play", "spin")}Vivo`}</span>`}
    </div>`).join("")}</div>`;
}

/** Los runs de otro proveedor (W1, 21.5.0): vivos, sin entregar y los últimos, con el comando que los consulta. */
function externalRuns(runs = []) {
  if (!runs.length) return t('<div class="empty">Ningún agente de otro proveedor ha corrido todavía</div>');
  const rows = runs.map((run) => `<tr>
      <td>${chip(EXTERNAL_RUN_STATUS, run.status, { spin: true })}${run.delivered === false && run.status !== "RUNNING" ? t(' <span class="chip tone-waiting">Sin leer</span>') : ""}</td>
      <td>${esc(run.provider)}</td>
      <td class="mono">${run.unit ? `<a href="#/trabajo?unit=${encodeURIComponent(run.unit)}">${esc(run.unit)}</a>` : esc(run.initiative ?? "")}</td>
      <td class="muted small">${run.status === "RUNNING" ? t`latido hace ${esc(String(run.heartbeat_age_s ?? "—"))} s · ${esc(duration((run.elapsed_s ?? 0) * 1000))} de ${esc(String(run.timeout_minutes ?? "—"))} min` : timeTag(run.finished_at)}</td>
      <td class="muted small">${plural((run.produced ?? []).length, t("fichero"), t("ficheros"))}</td>
      <td><code>${esc(run.command)}</code></td>
    </tr>`).join("");
  return `<div class="table-scroll"><table class="table"><thead><tr><th>${t("Estado")}</th><th>${t("Proveedor")}</th><th>${t("Para")}</th><th>${t("Tiempo")}</th><th>${t("Producido")}</th><th>${t("Consultar")}</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

/**
 * Consumo por rol (X1, 22.2.0): de la sección `usage`, la misma que pinta el Observatorio, con todos los
 * proveedores. Lo sin medir se cuenta aparte, nunca como cero tokens.
 */
function usage(usageView) {
  const rows = Object.entries(usageView?.totals?.by_role ?? {}).map(([role, entry]) => ({ role, ...entry }));
  if (!rows.length) return t('<div class="empty">Sin consumo registrado todavía</div>');
  const max = Math.max(...rows.map((row) => row.total), 1);
  const href = (role) => (role === "sin-delegacion" ? "#/observatorio" : `#/observatorio?rol=${encodeURIComponent(role)}`);
  return `<ul class="usage">${rows.sort((left, right) => right.total - left.total).map((row) => `<li>
      <a class="usage-role" href="${esc(href(row.role))}">${icon(meta(ROLE, row.role).icon)}${esc(row.role === "sin-delegacion" ? t("sin delegación") : roleLabel(row.role))}</a>
      <span class="usage-bar"><span class="seg-active" data-w="${(row.total / max) * 100}" data-bar-key="usage:${esc(row.role)}"></span></span>
      <span class="usage-value"><b>${esc(compact(row.total))}</b> ${t`tok · ${plural(row.executions, t("ejecución"), t("ejecuciones"))}${row.unmeasured ? t` · ${row.unmeasured} sin medir` : ""}`}</span>
    </li>`).join("")}</ul>
    <p class="muted small">${t`Total: ${esc(compact(usageView.totals.total))} tokens en ${plural(usageView.totals.executions, t("ejecución"), t("ejecuciones"))} de todos los proveedores.`} <a href="#/observatorio">${t("Ver el Observatorio")}</a></p>`;
}

function delegationList(delegations) {
  if (!delegations.length) return "";
  const rows = [...delegations].reverse().map((delegation) => `<tr>
      <td>${chip(DELEGATION_STATUS, delegation.status, { spin: true, stateKey: `delegation:${delegation.id}` })}</td>
      <td>${icon(meta(ROLE, delegation.role).icon)} ${esc(roleLabel(delegation.role))}</td>
      <td class="mono">${delegation.unit ? `<a href="#/trabajo?unit=${encodeURIComponent(delegation.unit)}">${esc(delegation.unit)}</a>` : esc(delegationTarget(delegation))}</td>
      <td class="objective">${esc(delegation.objective ?? "")}</td>
      <td class="muted small">${esc([delegation.model, delegation.effort].filter(Boolean).join(" · "))}</td>
      <td class="muted small">${timeTag(delegation.dispatched_at)}</td>
    </tr>`).join("");
  return `<details class="card section" data-key="agents:list">
    <summary class="card-head"><span class="caret">${icon("chevron")}</span><h2>${t("Todas las delegaciones")}</h2><span class="badge soft">${delegations.length}</span></summary>
    <div class="table-scroll"><table class="table"><thead><tr><th>${t("Estado")}</th><th>${t("Rol")}</th><th>${t("Sobre")}</th><th>${t("Objetivo")}</th><th>${t("Modelo")}</th><th>${t("Lanzada")}</th></tr></thead><tbody>${rows}</tbody></table></div>
  </details>`;
}

const AgentsView = {
  // Las barras de las delegaciones abiertas crecen con el tiempo (M3, 22.3.0).
  ticking: (ctx) => ctx.view.agents.delegations.some((delegation) => delegation.status === "DISPATCHED"),
  render(ctx) {
    const { agents } = ctx.view;
    const now = ctx.source.live ? Date.now() : Date.parse(ctx.view.generated_at);
    const open = agents.delegations.filter((delegation) => delegation.status === "DISPATCHED").length;
    return `<div class="view-title"><h1>${t("Agentes")}</h1><p>${t`${plural(agents.delegations.length, t("delegación"), t("delegaciones"))} · ${open} en curso · ${plural(agents.live.length, t("subagente vivo"), t("subagentes vivos"))}`}</p></div>
      <section class="card" data-section="agents"><div class="card-head"><h2>${t("Quién trabajó en qué")}</h2><span class="muted small">${t("pasa el cursor por una barra para ver su objetivo")}</span></div>${timeline(agents.delegations, now)}</section>
      <div class="grid grid-2 section">
        <section class="card" data-section="agents now"><div class="card-head"><h2>${t("Vivos ahora")}</h2></div>${liveAgents(agents.live, agents.pending_review)}</section>
        <section class="card" data-section="usage"><div class="card-head"><h2>${t("Consumo por rol")}</h2></div>${usage(ctx.view.usage)}</section>
      </div>
      <section class="card section" data-section="agents external"><div class="card-head"><h2>${t("Agentes de otro proveedor")}</h2><span class="muted small">${t("su estado sale del registro de cada run")}</span></div>${externalRuns(agents.external_runs)}</section>
      ${delegationList(agents.delegations)}`;
  },
};
