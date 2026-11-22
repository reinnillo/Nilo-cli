// «Observatorio» (V1, 22.2.0): cuánto consume cada proveedor, modelo y rol, en el tiempo, cómo terminó cada
// ejecución y qué pausas siguen activas. Todo sale de la sección `usage` del modelo; las gráficas se dibujan en SVG
// con la paleta de la skill `dataviz`, y cada una lleva leyenda con nombre y su tabla equivalente. Los proveedores
// usan los primeros tonos; la composición de la caché, los últimos, para que un color no diga dos cosas.

const SERIES_SLOTS = 8;
const ENDING_LABEL = { "sin-final": { label: "Sin final informado", tone: "muted", icon: "minus" } };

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
  return `<details class="as-table" data-key="${esc(key)}"><summary>Ver como tabla</summary><div class="table-scroll"><table class="table">
    <thead><tr>${head.map((cell) => `<th>${esc(cell)}</th>`).join("")}</tr></thead>
    <tbody>${rows.map((row) => `<tr>${row.map((cell) => `<td>${cell}</td>`).join("")}</tr>`).join("")}</tbody></table></div></details>`;
}

function bucketLabel(iso, bucket) {
  const date = new Date(iso);
  return bucket === "hour" ? date.toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })
    : date.toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

function kpis(usage) {
  const { totals } = usage;
  const tokens = totals.tokens ?? {};
  const input = (tokens.input ?? 0) + (tokens.cache_read ?? 0) + (tokens.cache_write ?? 0);
  const cache = input ? percent(tokens.cache_read ?? 0, input) : null;
  const tile = (label, value, note = "") => `<div class="card kpi"><span class="kpi-label">${esc(label)}</span><span class="kpi-value">${esc(value)}</span>${note ? `<span class="kpi-note">${note}</span>` : ""}</div>`;
  return `<div class="kpis section" data-section="usage">
    ${tile("Tokens medidos", compact(totals.total), `en ${plural(totals.measured, "ejecución medida", "ejecuciones medidas")}`)}
    ${tile("Sin medir", String(totals.unmeasured), totals.unmeasured ? "no cuentan como cero: el proveedor no informó su uso" : "todas las ejecuciones informaron su uso")}
    ${tile("Caché aprovechada", cache === null ? "—" : `${cache} %`, "de la entrada, leída de la caché")}
    ${totals.cost_usd === null ? tile("Coste", "—", "ningún proveedor lo informó; Nilo no estima precios") : tile("Coste informado", `${totals.cost_usd.toFixed(2)} US$`, "sólo lo que informó el proveedor")}
    ${tile("Pausas activas", String(usage.pauses.length), usage.pauses.length ? usage.pauses.map((pause) => esc(pause.provider)).join(", ") : "ningún proveedor en pausa")}
  </div>`;
}

/** Tokens por proveedor en el tiempo: barras apiladas por hora o por día, con el valor de cada tramo al pasar el cursor. */
function timeChart(usage, order) {
  const { series } = usage;
  const names = Object.keys(series.by_provider);
  if (!series.buckets.length || !names.length) return '<div class="empty">Todavía no hay tokens medidos en el tiempo</div>';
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
    const tip = [...names.filter((name) => series.by_provider[name][index] > 0).map((name) => `${name}: ${compact(series.by_provider[name][index])} tok`),
      `${plural(series.executions[index], "ejecución", "ejecuciones")}${series.unmeasured[index] ? ` · ${series.unmeasured[index]} sin medir` : ""}`].join("\n");
    return `<g class="bucket" tabindex="0" data-tip="${esc(tip)}" data-tip-title="${esc(bucketLabel(bucket, series.bucket))}"
      aria-label="${esc(`${bucketLabel(bucket, series.bucket)}: ${compact(sums[index])} tokens`)}"><rect class="hit" x="${left + index * step}" y="${top}" width="${step}" height="${plot.h}"/>${segments}</g>`;
  }).join("");
  const ticks = [...new Set([0, Math.floor((series.buckets.length - 1) / 2), series.buckets.length - 1])].map((index) =>
    `<text x="${left + index * step + step / 2}" y="${height - 6}" text-anchor="middle">${esc(bucketLabel(series.buckets[index], series.bucket))}</text>`).join("");
  const svg = `<svg class="chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="Tokens por proveedor ${series.bucket === "hour" ? "por hora" : "por día"}">${grid}${bars}${ticks}</svg>`;
  const table = asTable([series.bucket === "hour" ? "Hora" : "Día", ...names, "Ejecuciones", "Sin medir"], series.buckets.map((bucket, index) =>
    [esc(bucketLabel(bucket, series.bucket)), ...names.map((name) => esc(compact(series.by_provider[name][index]))), String(series.executions[index]), String(series.unmeasured[index])]), "usage:time");
  return `${svg}${legend(names, order)}${table}`;
}

/** Tokens por modelo, tal como lo informa su proveedor: barras horizontales ordenadas por magnitud. */
function modelBars(usage) {
  const models = Object.entries(usage.totals.by_model).map(([model, entry]) => ({ model, ...entry })).sort((left, right) => right.total - left.total);
  if (!models.length) return '<div class="empty">Sin ejecuciones registradas</div>';
  const max = Math.max(...models.map((entry) => entry.total), 1);
  const list = `<ul class="hbars">${models.map((entry) => `<li data-anchor="model:${esc(entry.model)}">
      <span class="hbar-name" title="${esc(entry.model)}">${esc(entry.model)}</span>
      <span class="hbar-track" role="img" aria-label="${esc(`${entry.model}: ${compact(entry.total)} tokens`)}"><span class="bar-neutral" data-w="${(entry.total / max) * 100}"></span></span>
      <span class="hbar-value">${esc(compact(entry.total))} tok${entry.unmeasured ? ` · <span class="muted">${entry.unmeasured} sin medir</span>` : ""}</span>
    </li>`).join("")}</ul>`;
  return `${list}${asTable(["Modelo", "Tokens", "Medidas", "Sin medir"], models.map((entry) => [esc(entry.model), esc(compact(entry.total)), String(entry.measured), String(entry.unmeasured)]), "usage:models")}`;
}

/** De qué está hecho el total: entrada sin caché, leída de la caché, escrita en la caché y salida. */
function cacheBar(usage) {
  const tokens = usage.totals.tokens ?? {};
  const parts = [["input", "Entrada sin caché"], ["cache_read", "Leída de la caché"], ["cache_write", "Escrita en la caché"], ["output", "Salida"]];
  const total = parts.reduce((sum, [key]) => sum + (tokens[key] ?? 0), 0);
  if (!total) return '<div class="empty">Sin tokens medidos</div>';
  const shown = parts.map(([key, label], index) => ({ key, label, value: tokens[key] ?? 0, cls: `series-${index + 5}` }));
  const bar = `<ul class="hbars"><li><span class="hbar-name">Total</span><span class="hbar-track" role="img" aria-label="${esc(shown.map((part) => `${part.label}: ${compact(part.value)}`).join(", "))}">${shown.filter((part) => part.value)
    .map((part) => `<span class="${part.cls}" data-w="${(part.value / total) * 100}" data-tip="${esc(`${compact(part.value)} tok · ${percent(part.value, total)} %`)}" data-tip-title="${esc(part.label)}"></span>`).join("")}</span>
    <span class="hbar-value">${esc(compact(total))} tok</span></li></ul>`;
  return `${bar}<div class="legend">${shown.map((part) => `<span>${swatch(part.cls)}${esc(part.label)} · ${percent(part.value, total)} %</span>`).join("")}</div>
    ${tokens.reasoning ? `<p class="muted small">De la salida, ${esc(compact(tokens.reasoning))} tokens fueron razonamiento.</p>` : ""}
    ${asTable(["Parte", "Tokens", "%"], shown.map((part) => [esc(part.label), esc(compact(part.value)), `${percent(part.value, total)} %`]), "usage:cache")}`;
}

/** Duración y turnos por proveedor y modelo: sólo de las ejecuciones que los informaron. */
function rowsTable(usage, order) {
  if (!usage.rows.length) return '<div class="empty">Sin ejecuciones registradas</div>';
  const cost = usage.rows.some((row) => row.cost_usd !== null);
  return `<div class="table-scroll"><table class="table"><thead><tr><th>Proveedor</th><th>Modelo</th><th>Ejecuciones</th><th>Tokens</th><th>Duración media</th><th>Turnos medios</th>${cost ? "<th>Coste informado</th>" : ""}</tr></thead>
    <tbody>${usage.rows.map((row) => `<tr>
      <td>${swatch(seriesClass(row.provider, order))}${esc(row.provider)}</td><td class="mono">${esc(row.model)}</td>
      <td>${row.measured}${row.unmeasured ? ` <span class="muted small">+ ${row.unmeasured} sin medir</span>` : ""}</td>
      <td>${row.measured ? esc(compact(row.total)) : '<span class="muted">sin medir</span>'}</td>
      <td>${row.duration.measured ? `${esc(duration(row.duration.avg_ms))} <span class="muted small">(${row.duration.measured})</span>` : "—"}</td>
      <td>${row.turns.measured ? `${row.turns.avg} <span class="muted small">(${row.turns.measured})</span>` : "—"}</td>
      ${cost ? `<td>${row.cost_usd === null ? "—" : `${row.cost_usd.toFixed(2)} US$`}</td>` : ""}
    </tr>`).join("")}</tbody></table></div>`;
}

function endingsList(usage) {
  const entries = Object.entries(usage.endings);
  if (!entries.length) return '<div class="empty">Sin ejecuciones registradas</div>';
  const table = { ...EXTERNAL_RUN_STATUS, ...ENDING_LABEL };
  return `<div class="row">${entries.map(([ending, count]) => `${chip(table, ending)}<b>${count}</b>`).join(" ")}</div>
    <p class="muted small">Sólo los runs de otro proveedor y las sesiones desatendidas informan cómo terminaron.</p>`;
}

function pausesList(usage) {
  if (!usage.pauses.length) return '<div class="empty">Ningún proveedor en pausa</div>';
  return `<ul class="plain">${usage.pauses.map((pause) => `<li>${chip(EXTERNAL_RUN_STATUS, pause.reason)} <b>${esc(pause.provider)}</b>
    <span class="muted small">${esc(pause.account ?? "")} · ${pause.until ? `vuelve ${esc(fullDate(pause.until))}` : "hasta que se vuelva a iniciar sesión"}</span></li>`).join("")}</ul>`;
}

function unmeasuredList(usage) {
  const reasons = Object.entries(usage.unmeasured_reasons ?? {});
  if (!reasons.length) return "";
  return `<section class="card section" data-section="usage"><div class="card-head"><h2>Por qué hay ejecuciones sin medir</h2></div>
    <ul class="plain">${reasons.map(([reason, count]) => `<li><b>${count}</b> · ${esc(reason)}</li>`).join("")}</ul></section>`;
}

// La matriz rol × modelo (V2, 22.2.0): tres métricas del resultado del trabajo, cada una con su escala.
const MATRIX_METRICS = {
  rondas: { label: "Rondas por run", note: "rondas medias de los runs de código de sus units; menos es mejor",
    value: (cell) => cell.rounds.avg, count: (cell) => plural(cell.rounds.runs, "run", "runs"), show: (value) => value.toFixed(1) },
  primera: { label: "Auditorías a la primera", note: "de sus bloques auditados, cuántos pasaron la primera auditoría",
    value: (cell) => cell.first_pass.rate, count: (cell) => `${cell.first_pass.passed} de ${plural(cell.first_pass.audits, "bloque", "bloques")}`,
    show: (value) => `${Math.round(value * 100)} %`, scale: [0, 1] },
  tokens: { label: "Tokens por unit terminada", note: "lo medido en sus units hechas, dividido entre esas units",
    value: (cell) => cell.tokens_per_done_unit.value, count: (cell) => plural(cell.tokens_per_done_unit.units, "unit", "units"), show: (value) => compact(value) },
};
const HEAT_STEPS = 7;

/** El paso de la rampa secuencial de un valor: 1 casi nada, 7 lo más alto de la escala. */
function heatStep(value, [low, high]) {
  if (high <= low) return 4;
  return Math.min(HEAT_STEPS, 1 + Math.floor(((value - low) / (high - low)) * (HEAT_STEPS - 1) + 0.5));
}

function matrixView(usage, metricKey, cellHref = () => null) {
  const { roles, models, cells } = usage.matrix;
  if (!cells.length) return '<div class="empty">Sin ejecuciones con rol y modelo todavía</div>';
  const metric = MATRIX_METRICS[metricKey] ?? MATRIX_METRICS.rondas;
  const values = cells.map(metric.value).filter((value) => value !== null);
  const scale = metric.scale ?? [Math.min(...values, 0), Math.max(...values, 0)];
  const byKey = new Map(cells.map((cell) => [`${cell.role} ${cell.model}`, cell]));
  const body = roles.map((role) => `<tr><th scope="row">${icon(meta(ROLE, role).icon)} ${esc(roleLabel(role))}</th>${models.map((model) => {
    const cell = byKey.get(`${role} ${model}`);
    if (!cell) return '<td class="empty-cell"><span aria-label="sin ejecuciones">—</span></td>';
    const value = metric.value(cell);
    const support = plural(cell.executions, "ejecución", "ejecuciones");
    const tip = `${support} (${cell.measured} medidas) · ${compact(cell.total)} tok
${metric.label}: ${value === null ? "sin datos" : metric.show(value)} · ${metric.count(cell)}`;
    const href = cellHref(cell);
    const inner = `${value === null ? "sin datos" : `<b>${esc(metric.show(value))}</b>`}<small>${esc(support)}</small>`;
    const content = href ? `<a href="${esc(href)}">${inner}</a>` : `<span>${inner}</span>`;
    return `<td class="${value === null ? "empty-cell" : `heat-${heatStep(value, scale)}`}" data-tip="${esc(tip)}" data-tip-title="${esc(`${roleLabel(role)} · ${model}`)}" tabindex="0">${content}</td>`;
  }).join("")}</tr>`).join("");
  const tabs = Object.entries(MATRIX_METRICS).map(([key, entry]) => `<a class="button ${key === (MATRIX_METRICS[metricKey] ? metricKey : "rondas") ? "primary" : ""}" href="${esc(matrixHref(key))}">${esc(entry.label)}</a>`).join(" ");
  const legend = `<div class="heat-legend"><span>${esc(metric.show(scale[0]))}</span>${Array.from({ length: HEAT_STEPS }, (_, index) => `<i class="heat-${index + 1}"></i>`).join("")}<span>${esc(metric.show(scale[1]))}</span>
    <span class="muted">· una celda gris no tiene datos para esta métrica: no es cero</span></div>`;
  const table = asTable(["Rol", "Modelo", "Ejecuciones", "Rondas por run", "Auditorías a la primera", "Tokens por unit terminada"], cells.map((cell) => [esc(roleLabel(cell.role)), esc(cell.model),
    `${cell.executions} (${cell.measured} medidas)`, cell.rounds.avg === null ? "sin datos" : `${cell.rounds.avg.toFixed(1)} · ${cell.rounds.runs} runs`,
    cell.first_pass.rate === null ? "sin datos" : `${cell.first_pass.passed} de ${cell.first_pass.audits}`,
    cell.tokens_per_done_unit.value === null ? "sin datos" : `${compact(cell.tokens_per_done_unit.value)} · ${cell.tokens_per_done_unit.units} units`]), "usage:matrix");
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

const ObservatoryView = {
  render(ctx) {
    const usage = ctx.view.usage;
    const order = usage.providers;
    const range = usage.range ? `del ${fullDate(usage.range.from)} al ${fullDate(usage.range.to)}` : "sin mediciones todavía";
    return `<div class="view-title"><h1>Observatorio</h1><p>${plural(usage.totals.executions, "ejecución", "ejecuciones")} · ${plural(order.length, "proveedor", "proveedores")} · ${esc(range)}</p></div>
      ${kpis(usage)}
      <section class="card section" data-section="usage"><div class="card-head"><h2>Tokens por proveedor en el tiempo</h2><span class="muted small">${usage.series.bucket === "day" ? "por día" : "por hora"} · pasa el cursor por una barra</span></div>${timeChart(usage, order)}</section>
      <div class="grid grid-2 section">
        <section class="card" data-section="usage"><div class="card-head"><h2>Tokens por modelo</h2><span class="muted small">el modelo tal como lo informa su proveedor</span></div>${modelBars(usage)}</section>
        <section class="card" data-section="usage"><div class="card-head"><h2>Caché aprovechada</h2></div>${cacheBar(usage)}</section>
      </div>
      <section class="card section" data-section="usage"><div class="card-head"><h2>Duración y turnos</h2><span class="muted small">entre paréntesis, cuántas ejecuciones lo informaron</span></div>${rowsTable(usage, order)}</section>
      <div class="grid grid-2 section">
        <section class="card" data-section="usage"><div class="card-head"><h2>Cómo terminaron</h2></div>${endingsList(usage)}</section>
        <section class="card" data-section="usage"><div class="card-head"><h2>Pausas activas</h2></div>${pausesList(usage)}</section>
      </div>
      <section class="card section" data-section="usage"><div class="card-head"><h2>Rol × modelo</h2><span class="muted small">cada celda dice cuántas ejecuciones la sostienen</span></div>${matrixView(usage, ctx.route.params.get("metrica"))}</section>
      ${unmeasuredList(usage)}
      <p class="muted small section">Fuente: ${sourceLink(usage.source, usage.source)}. Se mide lo que informa cada proveedor y nunca se estima.</p>`;
  },
};
