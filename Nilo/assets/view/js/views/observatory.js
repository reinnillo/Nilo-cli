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
      ${unmeasuredList(usage)}
      <p class="muted small section">Fuente: ${sourceLink(usage.source, usage.source)}. Se mide lo que informa cada proveedor y nunca se estima.</p>`;
  },
};
