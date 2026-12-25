// «Observatorio» (V1, 22.2.0): cuánto consume cada proveedor, modelo y rol, en el tiempo, cómo terminó cada
// ejecución y qué pausas siguen activas. Todo sale de la sección `usage` del modelo; las gráficas se dibujan en SVG
// con la paleta de la skill `dataviz`, y cada una lleva leyenda con nombre y su tabla equivalente. Los proveedores
// usan los primeros tonos; la composición de la caché, los últimos, para que un color no diga dos cosas.

const SERIES_SLOTS = 8;
const ENDING_LABEL = { "sin-final": { label: t("Sin final informado"), tone: "muted", icon: "minus" } };

/** La clase de color de un proveedor: su lugar en la lista sin filtrar, así un filtro no repinta a los demás. */
function seriesClass(name, order) {
  const index = order.indexOf(name);
  return index >= 0 && index < SERIES_SLOTS ? `series-${index + 1}` : "series-other";
}

const swatch = (cls) => `<i class="swatch ${cls}" aria-hidden="true"></i>`;

function legend(names, order) {
  return `<div class="legend">${names.map((name) => `<span>${swatch(seriesClass(name, order))}${esc(name)}</span>`).join("")}</div>`;
}

function asTable(head, rows, key) {
  return `<details class="as-table" data-key="${esc(key)}"><summary>${t("Ver como tabla")}</summary><div class="table-scroll"><table class="table">
    <thead><tr>${head.map((cell) => `<th>${esc(cell)}</th>`).join("")}</tr></thead>
    <tbody>${rows.map((row) => `<tr>${row.map((cell) => `<td>${cell}</td>`).join("")}</tr>`).join("")}</tbody></table></div></details>`;
}

function bucketLabel(iso, bucket) {
  const date = new Date(iso);
  return bucket === "hour" ? date.toLocaleString(pageLocale, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })
    : date.toLocaleDateString(pageLocale, { day: "numeric", month: "short" });
}

function kpis(usage) {
  const { totals } = usage;
  const tokens = totals.tokens ?? {};
  const input = (tokens.input ?? 0) + (tokens.cache_read ?? 0) + (tokens.cache_write ?? 0);
  const cache = input ? percent(tokens.cache_read ?? 0, input) : null;
  const tile = (label, value, note = "", count = null) => `<div class="card kpi" data-tilt><span class="kpi-label">${esc(label)}</span><span class="kpi-value"${count ? ` data-count-key="usage:${esc(label)}" data-count="${count.value}" data-count-format="${count.format}"` : ""}>${esc(value)}</span>${note ? `<span class="kpi-note">${note}</span>` : ""}</div>`;
  return `<div class="kpis section" data-section="usage">
    ${tile(t("Tokens medidos"), compact(totals.total), t`en ${plural(totals.measured, t("ejecución medida"), t("ejecuciones medidas"))}`, { value: totals.total, format: "compact" })}
    ${tile(t("Sin medir"), String(totals.unmeasured), totals.unmeasured ? t("no cuentan como cero: el proveedor no informó su uso") : t("todas las ejecuciones informaron su uso"), { value: totals.unmeasured, format: "integer" })}
    ${tile(t("Caché aprovechada"), cache === null ? "—" : `${cache} %`, t("de la entrada, leída de la caché"))}
    ${totals.cost_usd === null ? tile(t("Coste"), "—", t("ningún proveedor lo informó; Nilo no estima precios")) : tile(t("Coste informado"), `${totals.cost_usd.toFixed(2)} US$`, t("sólo lo que informó el proveedor"))}
    ${tile(t("Pausas activas"), String(usage.pauses.length), usage.pauses.length ? usage.pauses.map((pause) => esc(pause.provider)).join(", ") : t("ningún proveedor en pausa"))}
  </div>`;
}

/** Tokens por proveedor en el tiempo: barras apiladas por hora o por día, con el valor de cada tramo al pasar el cursor. */
function timeChart(usage, order, barHref = () => null) {
  const { series } = usage;
  const names = Object.keys(series.by_provider);
  if (!series.buckets.length || !names.length) return t('<div class="empty">Todavía no hay tokens medidos en el tiempo</div>');
  const [width, height, left, bottom, top] = [720, 220, 52, 26, 8];
  const plot = { w: width - left - 8, h: height - bottom - top };
  const sums = series.buckets.map((_, index) => names.reduce((sum, name) => sum + series.by_provider[name][index], 0));
  const max = Math.max(...sums, 1);
  const step = plot.w / series.buckets.length;
  const barWidth = Math.max(1, Math.min(48, step - 2));
  const y = (value) => top + plot.h - (value / max) * plot.h;
  const grid = [0, 0.5, 1].map((fraction) => {
    const value = max * fraction;
    return `<line class="grid-line" x1="${left}" x2="${width - 8}" y1="${y(value)}" y2="${y(value)}"/><text x="${left - 6}" y="${y(value) + 4}" text-anchor="end">${esc(compact(Math.round(value)))}</text>`;
  }).join("");
  const bars = series.buckets.map((bucket, index) => {
    const x = left + index * step + (step - barWidth) / 2;
    let base = 0;
    const segments = names.filter((name) => series.by_provider[name][index] > 0).map((name) => {
      const value = series.by_provider[name][index];
      const [from, to] = [y(base), y(base + value)];
      base += value;
      // 2 px de superficie entre tramos apilados.
      return `<rect class="${seriesClass(name, order)}" x="${x}" y="${to}" width="${barWidth}" height="${Math.max(0.5, from - to - (base < sums[index] ? 2 : 0))}" rx="2"/>`;
    }).join("");
    const tip = [...names.filter((name) => series.by_provider[name][index] > 0).map((name) => t`${name}: ${compact(series.by_provider[name][index])} tok`),
      `${plural(series.executions[index], t("ejecución"), t("ejecuciones"))}${series.unmeasured[index] ? t` · ${series.unmeasured[index]} sin medir` : ""}`].join("\n");
    // Con servidor, cada barra es un enlace que filtra su tramo (V3); en la copia, sólo se enfoca.
    const href = barHref(bucket, series.bucket);
    const group = `<g class="bucket" ${href ? "" : 'tabindex="0"'} data-tip="${esc(tip)}" data-tip-title="${esc(bucketLabel(bucket, series.bucket))}"
      aria-label="${esc(`${bucketLabel(bucket, series.bucket)}: ${compact(sums[index])} tokens`)}"><rect class="hit" x="${left + index * step}" y="${top}" width="${step}" height="${plot.h}"/>${segments}</g>`;
    return href ? `<a href="${esc(href)}">${group}</a>` : group;
  }).join("");
  const ticks = [...new Set([0, Math.floor((series.buckets.length - 1) / 2), series.buckets.length - 1])].map((index) =>
    `<text x="${left + index * step + step / 2}" y="${height - 6}" text-anchor="middle">${esc(bucketLabel(series.buckets[index], series.bucket))}</text>`).join("");
  const svg = `<svg class="chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="${t`Tokens por proveedor ${either(series.bucket === "hour", "por hora", "por día")}`}">${grid}${bars}${ticks}</svg>`;
  const table = asTable([series.bucket === "hour" ? t("Hora") : t("Día"), ...names, t("Ejecuciones"), t("Sin medir")], series.buckets.map((bucket, index) =>
    [esc(bucketLabel(bucket, series.bucket)), ...names.map((name) => esc(compact(series.by_provider[name][index]))), String(series.executions[index]), String(series.unmeasured[index])]), "usage:time");
  return `${svg}${legend(names, order)}${table}`;
}

/** Tokens por modelo, tal como lo informa su proveedor: barras horizontales ordenadas por magnitud. */
function modelBars(usage) {
  const models = Object.entries(usage.totals.by_model).map(([model, entry]) => ({ model, ...entry })).sort((left, right) => right.total - left.total);
  if (!models.length) return t('<div class="empty">Sin ejecuciones registradas</div>');
  const max = Math.max(...models.map((entry) => entry.total), 1);
  const list = `<ul class="hbars">${models.map((entry) => `<li data-key="model:${esc(entry.model)}">
      <span class="hbar-name" title="${esc(entry.model)}">${esc(entry.model)}</span>
      <span class="hbar-track" role="img" aria-label="${esc(`${entry.model}: ${compact(entry.total)} tokens`)}"><span class="bar-neutral" data-w="${(entry.total / max) * 100}"></span></span>
      <span class="hbar-value">${esc(compact(entry.total))} tok${entry.unmeasured ? ` · <span class="muted">${t`${entry.unmeasured} sin medir`}</span>` : ""}</span>
    </li>`).join("")}</ul>`;
  return `${list}${asTable([t("Modelo"), "Tokens", t("Medidas"), t("Sin medir")], models.map((entry) => [esc(entry.model), esc(compact(entry.total)), String(entry.measured), String(entry.unmeasured)]), "usage:models")}`;
}

/** De qué está hecho el total: entrada sin caché, leída de la caché, escrita en la caché y salida. */
function cacheBar(usage) {
  const tokens = usage.totals.tokens ?? {};
  const parts = [["input", t("Entrada sin caché")], ["cache_read", t("Leída de la caché")], ["cache_write", t("Escrita en la caché")], ["output", t("Salida")]];
  const total = parts.reduce((sum, [key]) => sum + (tokens[key] ?? 0), 0);
  if (!total) return t('<div class="empty">Sin tokens medidos</div>');
  const shown = parts.map(([key, label], index) => ({ key, label, value: tokens[key] ?? 0, cls: `series-${index + 5}` }));
  const bar = `<ul class="hbars"><li><span class="hbar-name">${t("Total")}</span><span class="hbar-track" role="img" aria-label="${esc(shown.map((part) => `${part.label}: ${compact(part.value)}`).join(", "))}">${shown.filter((part) => part.value)
    .map((part) => `<span class="${part.cls}" data-w="${(part.value / total) * 100}" data-tip="${esc(t`${compact(part.value)} tok · ${percent(part.value, total)} %`)}" data-tip-title="${esc(part.label)}"></span>`).join("")}</span>
    <span class="hbar-value">${esc(compact(total))} tok</span></li></ul>`;
  return `${bar}<div class="legend">${shown.map((part) => `<span>${swatch(part.cls)}${esc(part.label)} · ${percent(part.value, total)} %</span>`).join("")}</div>
    ${tokens.reasoning ? `<p class="muted small">${t`De la salida, ${esc(compact(tokens.reasoning))} tokens fueron razonamiento.`}</p>` : ""}
    ${asTable([t("Parte"), "Tokens", "%"], shown.map((part) => [esc(part.label), esc(compact(part.value)), `${percent(part.value, total)} %`]), "usage:cache")}`;
}

/** Una ventana del cupo de una cuenta: lo gastado y cuándo vuelve. Sin lectura no es un cero, y se dice. */
function quotaWindow(limits, minutes, label) {
  const window = limits?.windows.find((entry) => entry.minutes === minutes);
  if (!window || window.renewed) return `<li><span class="hbar-name">${esc(label)}</span><span class="muted small">${window ? t("se renovó después de la última lectura") : t("sin dato")}</span></li>`;
  const used = Math.round(window.used_percent);
  const tone = used >= 90 ? "quota-high" : used >= 70 ? "quota-mid" : "quota-low";
  return `<li><span class="hbar-name">${esc(label)}</span>
      <span class="hbar-track" role="img" aria-label="${esc(t`${label}: ${used} % gastado`)}"><span class="${tone}" data-w="${Math.min(100, used)}"></span></span>
      <span class="hbar-value"><b>${used} %</b>${window.resets_at ? ` · <span class="muted">${t`vuelve ${esc(fullDate(window.resets_at))}`}</span>` : ""}</span></li>`;
}

/** De dónde salió la lectura del cupo (CU1, 1.7.4). */
const LIMIT_SOURCES = { statusline: t("en la barra de estado"), asked: t("preguntando a la cuenta"), "session-log": t("en el registro de la sesión") };

/** Cada cuenta con lo que gastó en este proyecto y lo que le queda (MC5, 1.7.3). */
function accountsList(usage, accountHref) {
  const accounts = usage.accounts ?? [];
  if (!accounts.length) return t('<div class="empty">Sin ejecuciones registradas</div>');
  return `<ul class="plain accounts">${accounts.map((entry) => {
    const [provider, ...rest] = entry.account.split(":");
    const name = `<b>${esc(!entry.known ? t("Sin cuenta conocida") : rest.join(":") === "default" ? t("La sesión de su CLI") : rest.join(":"))}</b> <span class="muted small">${esc(provider)}</span>`;
    const href = entry.executions ? accountHref(entry.account) : null;
    return `<li data-key="account:${esc(entry.account)}"><div class="card-head"><span>${href ? `<a href="${esc(href)}">${name}</a>` : name}</span>
      <span>${entry.executions ? `${esc(compact(entry.total))} tok <span class="muted small">${t`en este proyecto${entry.unmeasured ? t` · ${entry.unmeasured} sin medir` : ""}`}</span>` : t('<span class="muted small">sin usar en este proyecto</span>')}</span></div>
      ${entry.limits ? `<ul class="hbars">${quotaWindow(entry.limits, 300, t("Límite de 5 horas"))}${quotaWindow(entry.limits, 10080, t("Límite semanal"))}</ul>
        <p class="muted small">${t`Leído ${esc(ago(entry.limits.at))}${LIMIT_SOURCES[entry.limits.source] ? `, ${LIMIT_SOURCES[entry.limits.source]}` : ""}.`}</p>` : entry.limits_problem ? `<p class="muted small">${t`Cupo sin dato: ${esc(entry.limits_problem.why)}.`}</p>`
        : entry.known ? t('<p class="muted small">Cupo sin dato: su proveedor aún no lo ha dicho en esta máquina. Lo pregunta <code>nilo account:list</code>.</p>')
        : t('<p class="muted small">La terminal no decía con qué cuenta se abrió.</p>')}</li>`;
  }).join("")}</ul>`;
}

/** Duración y turnos por proveedor y modelo: sólo de las ejecuciones que los informaron. */
function rowsTable(usage, order) {
  if (!usage.rows.length) return t('<div class="empty">Sin ejecuciones registradas</div>');
  const cost = usage.rows.some((row) => row.cost_usd !== null);
  return `<div class="table-scroll"><table class="table"><thead><tr><th>${t("Proveedor")}</th><th>${t("Modelo")}</th><th>${t("Ejecuciones")}</th><th>${t("Tokens")}</th><th>${t("Duración media")}</th><th>${t("Turnos medios")}</th>${cost ? `<th>${t("Coste informado")}</th>` : ""}</tr></thead>
    <tbody>${usage.rows.map((row) => `<tr>
      <td>${swatch(seriesClass(row.provider, order))}${esc(row.provider)}</td><td class="mono">${esc(row.model)}</td>
      <td>${row.measured}${row.unmeasured ? ` <span class="muted small">${t`+ ${row.unmeasured} sin medir`}</span>` : ""}</td>
      <td>${row.measured ? esc(compact(row.total)) : t('<span class="muted">sin medir</span>')}</td>
      <td>${row.duration.measured ? `${esc(duration(row.duration.avg_ms))} <span class="muted small">(${row.duration.measured})</span>` : "—"}</td>
      <td>${row.turns.measured ? `${row.turns.avg} <span class="muted small">(${row.turns.measured})</span>` : "—"}</td>
      ${cost ? `<td>${row.cost_usd === null ? "—" : `${row.cost_usd.toFixed(2)} US$`}</td>` : ""}
    </tr>`).join("")}</tbody></table></div>`;
}

function endingsList(usage) {
  const entries = Object.entries(usage.endings);
  if (!entries.length) return t('<div class="empty">Sin ejecuciones registradas</div>');
  const table = { ...EXTERNAL_RUN_STATUS, ...ENDING_LABEL };
  return `<div class="row">${entries.map(([ending, count]) => `${chip(table, ending)}<b>${count}</b>`).join(" ")}</div>
    <p class="muted small">${t("Sólo los runs de otro proveedor y las sesiones desatendidas informan cómo terminaron.")}</p>`;
}

function pausesList(usage) {
  if (!usage.pauses.length) return t('<div class="empty">Ningún proveedor en pausa</div>');
  return `<ul class="plain">${usage.pauses.map((pause) => `<li>${chip(EXTERNAL_RUN_STATUS, pause.reason)} <b>${esc(pause.provider)}</b>
    <span class="muted small">${esc(pause.account ?? "")} · ${pause.until ? t`vuelve ${esc(fullDate(pause.until))}` : t("hasta que se vuelva a iniciar sesión")}</span></li>`).join("")}</ul>`;
}

function unmeasuredList(usage) {
  const reasons = Object.entries(usage.unmeasured_reasons ?? {});
  if (!reasons.length) return "";
  return `<section class="card section" data-section="usage"><div class="card-head"><h2>${t("Por qué hay ejecuciones sin medir")}</h2></div>
    <ul class="plain">${reasons.map(([reason, count]) => `<li><b>${count}</b> · ${esc(reason)}</li>`).join("")}</ul></section>`;
}

// La matriz rol × modelo (V2, 22.2.0): tres métricas del resultado del trabajo, cada una con su escala.
const MATRIX_METRICS = {
  rondas: { label: t("Rondas por run"), note: t("rondas medias de los runs de código de sus units; menos es mejor"),
    value: (cell) => cell.rounds.avg, count: (cell) => plural(cell.rounds.runs, "run", "runs"), show: (value) => value.toFixed(1) },
  primera: { label: t("Auditorías a la primera"), note: t("de sus bloques auditados, cuántos pasaron la primera auditoría"),
    value: (cell) => cell.first_pass.rate, count: (cell) => t`${cell.first_pass.passed} de ${plural(cell.first_pass.audits, t("bloque"), t("bloques"))}`,
    show: (value) => `${Math.round(value * 100)} %`, scale: [0, 1] },
  tokens: { label: t("Tokens por unit terminada"), note: t("lo medido en sus units hechas, dividido entre esas units"),
    value: (cell) => cell.tokens_per_done_unit.value, count: (cell) => plural(cell.tokens_per_done_unit.units, "unit", "units"), show: (value) => compact(value) },
};
const HEAT_STEPS = 7;

/** El paso de la rampa secuencial de un valor: 1 casi nada, 7 lo más alto de la escala. */
function heatStep(value, [low, high]) {
  if (high <= low) return 4;
  return Math.min(HEAT_STEPS, 1 + Math.floor(((value - low) / (high - low)) * (HEAT_STEPS - 1) + 0.5));
}

/** Qué configuración rinde más con lo medido aquí (PF2, 1.7.3): la propuesta y su comando, o por qué no hay ninguna. */
function adviceView(advice) {
  if (!advice) return "";
  const proposals = advice.proposals.map((entry) => `<li><b>${esc(entry.role)}</b> <span class="muted small">${esc({ low: t("riesgo bajo"), medium: t("riesgo medio"), high: t("riesgo alto") }[entry.risk])}</span>
    <p>${esc(entry.why)}.</p><p class="small">${t("Para aceptarlo:")} <code>${esc(entry.command)}</code></p></li>`).join("");
  return `<h3 class="small">${t("Qué te rinde más")}</h3>${proposals ? `<ul class="plain accounts">${proposals}</ul>` : ""}<p class="muted small">${esc(advice.why.charAt(0).toUpperCase() + advice.why.slice(1))}.</p>`;
}

/**
 * Perfiles y ejecutores comparados por unit (M1, 22.5.0): con su muestra y su
 * periodo; las medias son de las units terminadas, y mixto y sin-medir van aparte.
 */
function comparisonView(usage) {
  const rows = (groups) => Object.entries(groups ?? {}).map(([name, group]) => [esc(name), t`${group.units} units (${group.done_units} terminadas, ${group.in_progress} en curso)`,
    group.period ? `${esc(group.period.from.slice(0, 10))} — ${esc(group.period.to.slice(0, 10))}` : t("sin datos"),
    group.duration_ms === null ? t("sin datos") : `${Math.round(group.duration_ms / 60000)} min`, group.rounds === null ? t("sin datos") : group.rounds.toFixed(1),
    group.first_pass.rate === null ? t("sin datos") : t`${Math.round(group.first_pass.rate * 100)} % de ${group.first_pass.audits}`,
    group.tokens_per_done_unit === null ? t("sin datos") : compact(Math.round(group.tokens_per_done_unit))]);
  const head = ["", t("Muestra"), t("Periodo"), t("Duración activa"), t("Rondas"), t("A la primera"), t("Tokens por unit")];
  const comparison = usage.comparison ?? {};
  if (!Object.keys(comparison.by_profile ?? {}).length) return t('<div class="empty">Sin units con ejecuciones medidas todavía</div>');
  return `<h3 class="small">${t("Por perfil")}</h3>${asTable([t("Perfil"), ...head.slice(1)], rows(comparison.by_profile), "usage:comparison-profile")}
    <h3 class="small">${t("Por ejecutor")}</h3>${asTable([t("Ejecutor"), ...head.slice(1)], rows(comparison.by_executor), "usage:comparison-executor")}`;
}

function matrixView(usage, metricKey, cellHref = () => null) {
  const { roles, models, cells } = usage.matrix;
  if (!cells.length) return t('<div class="empty">Sin ejecuciones con rol y modelo todavía</div>');
  const metric = MATRIX_METRICS[metricKey] ?? MATRIX_METRICS.rondas;
  const values = cells.map(metric.value).filter((value) => value !== null);
  const scale = metric.scale ?? [Math.min(...values, 0), Math.max(...values, 0)];
  const byKey = new Map(cells.map((cell) => [JSON.stringify([cell.role, cell.model]), cell]));
  const body = roles.map((role) => `<tr><th scope="row">${icon(meta(ROLE, role).icon)} ${esc(roleLabel(role))}</th>${models.map((model) => {
    const cell = byKey.get(JSON.stringify([role, model]));
    if (!cell) return `<td class="empty-cell"><span aria-label="${t("sin ejecuciones")}">—</span></td>`;
    const value = metric.value(cell);
    const support = plural(cell.executions, t("ejecución"), t("ejecuciones"));
    const tip = t`${support} (${cell.measured} medidas) · ${compact(cell.total)} tok
${metric.label}: ${value === null ? t("sin datos") : metric.show(value)} · ${metric.count(cell)}`;
    const href = cellHref(cell);
    const inner = `${value === null ? t("sin datos") : `<b>${esc(metric.show(value))}</b>`}<small>${esc(support)}</small>`;
    const content = href ? `<a href="${esc(href)}">${inner}</a>` : `<span>${inner}</span>`;
    return `<td class="${value === null ? "empty-cell" : `heat-${heatStep(value, scale)}`}" data-tip="${esc(tip)}" data-tip-title="${esc(`${roleLabel(role)} · ${model}`)}" tabindex="0">${content}</td>`;
  }).join("")}</tr>`).join("");
  const tabs = Object.entries(MATRIX_METRICS).map(([key, entry]) => `<a class="button ${key === (MATRIX_METRICS[metricKey] ? metricKey : t("rondas")) ? "primary" : ""}" href="${esc(matrixHref(key))}">${esc(entry.label)}</a>`).join(" ");
  const legend = `<div class="heat-legend"><span>${esc(metric.show(scale[0]))}</span>${Array.from({ length: HEAT_STEPS }, (_, index) => `<i class="heat-${index + 1}"></i>`).join("")}<span>${esc(metric.show(scale[1]))}</span>
    <span class="muted">${t("· una celda gris no tiene datos para esta métrica: no es cero")}</span></div>`;
  const table = asTable([t("Rol"), t("Modelo"), t("Ejecuciones"), t("Rondas por run"), t("Auditorías a la primera"), t("Tokens por unit terminada")], cells.map((cell) => [esc(roleLabel(cell.role)), esc(cell.model),
    t`${cell.executions} (${cell.measured} medidas)`, cell.rounds.avg === null ? t("sin datos") : `${cell.rounds.avg.toFixed(1)} · ${cell.rounds.runs} runs`,
    cell.first_pass.rate === null ? t("sin datos") : t`${cell.first_pass.passed} de ${cell.first_pass.audits}`,
    cell.tokens_per_done_unit.value === null ? t("sin datos") : `${compact(cell.tokens_per_done_unit.value)} · ${cell.tokens_per_done_unit.units} units`]), "usage:matrix");
  return `<div class="row section-tight">${tabs}</div><p class="muted small">${esc(metric.note)}</p>
    <div class="table-scroll"><table class="heatmap"><thead><tr><th></th>${models.map((model) => `<th scope="col" class="mono">${esc(model)}</th>`).join("")}</tr></thead><tbody>${body}</tbody></table></div>
    ${legend}${table}`;
}

/** El enlace que cambia la métrica de la matriz conservando el resto de la ruta. */
function matrixHref(metric) {
  const [path, query = ""] = location.hash.replace(/^#\/?/, "").split("?");
  const params = new URLSearchParams(query);
  params.set("metrica", metric);
  return `#/${path || "observatorio"}?${params}`;
}

// Filtros y detalle (V3, 22.2.0): los filtros viven en el hash para compartir el enlace; el detalle lo da
// /api/usage con el mismo lector que la sección `usage`. La copia exportada no tiene servidor: muestra lo agregado.
const FILTER_PARAMS = { desde: "since", hasta: "until", proveedor: "provider", modelo: "model", rol: "role", initiative: "initiative", perfil: "profile", ejecutor: "executor", cuenta: "account" };
const BUCKET_MS = { hour: 3_600_000, day: 86_400_000 };
const SHOWN_EXECUTIONS = 50;

/** Un día suelto (`2026-11-20`) es el día entero: desde su inicio o hasta su final. */
function filterValue(name, value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  return name === "hasta" ? `${value}T23:59:59.999Z` : `${value}T00:00:00.000Z`;
}

/** Los filtros del hash, en los nombres de la página, y su consulta para /api/usage. */
function activeFilters(params) {
  const filters = Object.fromEntries(Object.keys(FILTER_PARAMS).map((name) => [name, params.get(name) ?? ""]).filter(([, value]) => value));
  const query = new URLSearchParams(Object.entries(filters).map(([name, value]) => [FILTER_PARAMS[name], filterValue(name, value)])).toString();
  return { filters, query };
}

function withParams(params, changes) {
  const next = new URLSearchParams(params);
  for (const [name, value] of Object.entries(changes)) { if (value === null || value === "") next.delete(name); else next.set(name, value); }
  return `#/observatorio${next.toString() ? `?${next}` : ""}`;
}

/**
 * Lo último pedido a /api/usage: la consulta y la huella de `usage` con que se
 * pidió. Si cambia cualquiera de las dos se vuelve a pedir, y una respuesta que
 * llega tarde no pisa a la siguiente.
 */
const detail = { key: null, data: null, error: null, pending: null };

function wantDetail(ctx, query) {
  if (!ctx.source.usage) return null;
  const key = `${query}|${ctx.view.section_hash?.usage ?? ""}`;
  if (detail.key === key) return detail;
  detail.key = key;
  detail.error = null;
  const pending = ctx.source.usage(query)
    .then((data) => { if (detail.pending === pending) { detail.data = { query, ...data }; detail.pending = null; ctx.repaint(); } })
    .catch((error) => { if (detail.pending === pending) { detail.error = error.message; detail.pending = null; ctx.repaint(); } });
  detail.pending = pending;
  return detail;
}

function filtersBar(model, params, filters, live) {
  if (!live) return t('<p class="muted small section">En la copia no se filtra: lleva el consumo agregado de cuando se exportó. Ábrela con <code>nilo view</code> para filtrar y ver cada ejecución.</p>');
  const select = (name, label, options) => `<label>${esc(label)}<select data-filter="${name}"><option value="">${t("Todos")}</option>${options.map((option) =>
    `<option value="${esc(option)}" ${params.get(name) === option ? "selected" : ""}>${esc(option)}</option>`).join("")}</select></label>`;
  const day = (name, label) => `<label>${esc(label)}<input type="date" data-filter="${name}" value="${esc((params.get(name) ?? "").slice(0, 10))}"></label>`;
  const role = params.get("rol");
  return `<div class="filters" role="search" aria-label="${t("Filtros del consumo")}">${day("desde", t("Desde"))}${day("hasta", t("Hasta"))}
    ${select("proveedor", t("Proveedor"), model.providers)}${select("modelo", t("Modelo"), model.models)}${select("initiative", "Initiative", model.initiatives)}${select("perfil", t("Perfil"), model.profiles ?? [])}${select("ejecutor", t("Ejecutor"), model.executors ?? [])}
    ${params.get("cuenta") ? `<a class="chip tone-accent" href="${esc(withParams(params, { cuenta: null }))}" title="${t("Quitar el filtro de cuenta")}">${t`cuenta: ${esc(params.get("cuenta"))} ${icon("close")}`}</a>` : ""}
    ${role ? `<a class="chip tone-accent" href="${esc(withParams(params, { rol: null }))}" title="${t("Quitar el filtro de rol")}">${t`rol: ${esc(roleLabel(role))} ${icon("close")}`}</a>` : ""}
    ${Object.keys(filters).length ? t('<a class="button" href="#/observatorio">Quitar filtros</a>') : ""}</div>`;
}

/** Cada ejecución con su delegación, su run y el fichero que guarda su medición. */
function executionsList(found, params) {
  if (!found) return t('<div class="empty">Cargando las ejecuciones…</div>');
  if (!found.executions.length) return t('<div class="empty">Ninguna ejecución con estos filtros</div>');
  const rows = found.executions.slice(0, SHOWN_EXECUTIONS).map((entry) => `<tr data-key="exec:${esc(entry.key ?? entry.recorded_at)}">
      <td class="muted small">${timeTag(entry.recorded_at)}</td>
      <td>${esc(entry.provider)}<br><span class="mono small muted">${esc(entry.model ?? t("sin modelo"))}</span></td>
      <td>${entry.role ? `<a href="${esc(withParams(params, { rol: entry.role }))}">${esc(roleLabel(entry.role))}</a>` : t('<span class="muted">sesión</span>')}</td>
      <td class="mono">${entry.unit ? `<a href="#/trabajo?unit=${encodeURIComponent(entry.unit)}">${esc(entry.unit)}</a>` : esc(entry.block ?? entry.initiative ?? "")}</td>
      <td>${entry.total === null ? `<span class="chip tone-muted" title="${esc(entry.unmeasured ?? "")}">${t("Sin medir")}</span>` : `<b>${esc(compact(entry.total))}</b> tok`}${entry.cost_usd === null ? "" : ` · ${entry.cost_usd.toFixed(2)} US$`}</td>
      <td>${entry.ending ? chip(EXTERNAL_RUN_STATUS, entry.ending) : ""} <span class="muted small">${entry.duration_ms === null ? "" : esc(duration(entry.duration_ms))}${entry.turns === null ? "" : t` · ${entry.turns} turnos`}</span></td>
      <td class="small">${[sourceLink(entry.sources.delegation, t("delegación")), sourceLink(entry.sources.external_run, t("run externo")), sourceLink(entry.sources.code_run, t("run de código")),
        sourceLink(entry.sources.ledger, t("medición"))].filter(Boolean).join("<br>")}</td>
    </tr>`).join("");
  const more = found.executions_total > SHOWN_EXECUTIONS ? `<p class="muted small">${t`Se ven las ${SHOWN_EXECUTIONS} más recientes de ${found.executions_total}; filtra para acotar.`}</p>` : "";
  return `<div class="table-scroll"><table class="table"><thead><tr><th>${t("Cuándo")}</th><th>${t("Proveedor y modelo")}</th><th>${t("Rol")}</th><th>${t("Sobre")}</th><th>${t("Consumo")}</th><th>${t("Final")}</th><th>${t("Fuente")}</th></tr></thead><tbody>${rows}</tbody></table></div>${more}`;
}

const ObservatoryView = {
  render(ctx) {
    const model = ctx.view.usage;
    const params = ctx.route.params;
    const { filters, query } = activeFilters(params);
    const live = Boolean(ctx.source.usage);
    const state = live ? wantDetail(ctx, query) : null;
    // Con filtros, las cifras son las de la consulta; mientras no llega, las del modelo, dicho así.
    const filtered = Boolean(query) && state?.data?.query === query;
    const usage = filtered ? state.data : model;
    const order = model.providers;
    const range = usage.range ? t`del ${fullDate(usage.range.from)} al ${fullDate(usage.range.to)}` : t("sin mediciones todavía");
    const barHref = live ? (bucket, size) => withParams(params, { desde: bucket, hasta: new Date(Date.parse(bucket) + BUCKET_MS[size] - 1).toISOString() }) : () => null;
    const cellHref = live ? (cell) => withParams(params, { rol: cell.role === "sin-rol" ? null : cell.role, modelo: cell.model === "sin-modelo" ? null : cell.model }) : () => null;
    const accountHref = live ? (account) => withParams(params, { cuenta: account }) : () => null;
    const note = query && !filtered ? `<p class="muted small">${state?.error ? t`${icon("alert")} No se pudo filtrar: ${esc(state.error)}` : t("Aplicando los filtros… mientras tanto se ve todo el consumo.")}</p>` : "";
    const found = state?.data?.query === query ? state.data : null;
    return `<div class="view-title"><h1>${t("Observatorio")}</h1><p>${plural(usage.totals.executions, t("ejecución"), t("ejecuciones"))} · ${plural(Object.keys(usage.totals.by_provider).length, t("proveedor"), t("proveedores"))} · ${esc(range)}${filtered ? t(" · filtrado") : ""}</p></div>
      ${filtersBar(model, params, filters, live)}${note}
      ${kpis(usage)}
      <section class="card section" data-section="usage"><div class="card-head"><h2>${t("Cuentas")}</h2><span class="muted small">${t`lo que gasta cada una y lo que lleva de su cupo${either(live, "; una cuenta filtra su consumo", "")}`}</span></div>${accountsList(usage, accountHref)}</section>
      <section class="card section" data-section="usage"><div class="card-head"><h2>${t("Tokens por proveedor en el tiempo")}</h2><span class="muted small">${usage.series.bucket === "day" ? t("por día") : t("por hora")} · ${live ? t("una barra filtra ese tramo") : t("pasa el cursor por una barra")}</span></div>${timeChart(usage, order, barHref)}</section>
      <div class="grid grid-2 section">
        <section class="card" data-section="usage"><div class="card-head"><h2>${t("Tokens por modelo")}</h2><span class="muted small">${t("el modelo tal como lo informa su proveedor")}</span></div>${modelBars(usage)}</section>
        <section class="card" data-section="usage"><div class="card-head"><h2>${t("Caché aprovechada")}</h2></div>${cacheBar(usage)}</section>
      </div>
      <section class="card section" data-section="usage"><div class="card-head"><h2>${t("Duración y turnos")}</h2><span class="muted small">${t("entre paréntesis, cuántas ejecuciones lo informaron")}</span></div>${rowsTable(usage, order)}</section>
      <div class="grid grid-2 section">
        <section class="card" data-section="usage"><div class="card-head"><h2>${t("Cómo terminaron")}</h2></div>${endingsList(usage)}</section>
        <section class="card" data-section="usage"><div class="card-head"><h2>${t("Pausas activas")}</h2></div>${pausesList(usage)}</section>
      </div>
      <section class="card section" data-section="usage"><div class="card-head"><h2>${t("Rol × modelo")}</h2><span class="muted small">${t`cada celda dice cuántas ejecuciones la sostienen${either(live, "; una celda filtra sus ejecuciones", "")}`}</span></div>${matrixView(usage, params.get("metrica"), cellHref)}</section>
      <section class="card section" data-section="usage"><div class="card-head"><h2>${t("Perfiles y ejecutores")}</h2><span class="muted small">${t("por unit; una trabajada con dos va en mixto")}</span></div>${adviceView(model.advice)}${comparisonView(usage)}</section>
      ${live ? `<section class="card section" data-section="usage" id="ejecuciones"><div class="card-head"><h2>${t("Ejecuciones")}</h2><span class="muted small">${t("cada una lleva a su delegación, su run y el fichero que guarda su medición")}</span></div>${executionsList(found, params)}</section>` : ""}
      ${unmeasuredList(usage)}
      <p class="muted small section">${t`Fuente: ${sourceLink(model.source, model.source)}. Se mide lo que informa cada proveedor y nunca se estima.`}</p>`;
  },
  change(control, ctx) {
    if (control.dataset.filter) location.hash = withParams(ctx.route.params, { [control.dataset.filter]: control.value });
  },
};
