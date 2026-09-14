import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import vm from "node:vm";
import { buildInstallPlan, applyInstallPlan } from "../src/install.mjs";
import { dashboardClientScript, dashboardHtml, startDashboard } from "../src/dashboard.mjs";

async function fixture() { const root = await mkdtemp(join(tmpdir(), "harness-dashboard-")); await applyInstallPlan(await buildInstallPlan({ project: root, name: "Dashboard test" })); return { root, cleanup: () => rm(root, { recursive: true, force: true }) }; }
async function get(url, options) { const response = await fetch(url, options); return { status: response.status, headers: response.headers, text: await response.text() }; }

function browserHarness() {
  const nodes = new Map();
  const app = element("app"), announcement = element("announcement");
  nodes.set("app", app); nodes.set("announcement", announcement);
  const document = {
    querySelector(selector) { if (selector.startsWith("#")) return nodes.get(selector.slice(1)) ?? null; if (selector === "[role=alert]") return app.alert; return null; },
    querySelectorAll(selector) { return app.groups[selector] ?? []; }
  };
  app.querySelector = (selector) => selector === "[role=alert]" ? app.alert : null;
  Object.defineProperty(app, "innerHTML", { get: () => app.html ?? "", set(value) {
    app.html = value; app.groups = {}; app.alert = value.includes('role="alert"') ? element("alert") : null;
    for (const match of value.matchAll(/<button id="([^"]+)"/g)) nodes.set(match[1], element(match[1]));
    const toggles = [...value.matchAll(/<button class="tree-toggle" data-target="([^"]+)" data-key="([^"]+)"[^>]*aria-expanded="(true|false)"/g)].map((match) => {
      const node = element(`toggle-${match[1]}`); node.dataset.target = match[1]; node.dataset.key = match[2]; node.setAttribute("aria-expanded", match[3]); nodes.set(match[1], element(match[1])); return node;
    });
    app.groups[".tree-toggle"] = toggles; app.groups[".unit-detail"] = []; app.groups["[data-dep]"] = [];
  } });
  return { document, app, nodes, announcement };
}

function element(id) {
  const attributes = new Map(), events = new Map();
  return { id, dataset: {}, hidden: false, style: {}, focused: 0, groups: {}, setAttribute(key, value) { attributes.set(key, String(value)); }, getAttribute(key) { return attributes.get(key) ?? null; }, addEventListener(type, callback) { events.set(type, callback); }, emit(type, event = {}) { events.get(type)?.({ preventDefault() { event.prevented = true; }, ...event }); }, focus() { this.focused += 1; } };
}

test("dashboard escucha exclusivamente en loopback y expone sólo consulta", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  await assert.rejects(startDashboard({ project: data.root, host: "0.0.0.0" }), /DASHBOARD_LOOPBACK_REQUIRED/);
  const dashboard = await startDashboard({ project: data.root }); t.after(dashboard.close);
  const page = await get(dashboard.url); assert.equal(page.status, 200); assert.match(page.text, /Cargando estado local/);
  const status = await get(new URL("api/v1/status", dashboard.url)); assert.equal(status.status, 200); const body = JSON.parse(status.text); assert.deepEqual(Object.keys(body).sort(), ["$schema", "current", "dependencies", "generated_at", "initiatives", "project", "schema_version", "summary"].sort());
  const post = await get(new URL("api/v1/status", dashboard.url), { method: "POST" }); assert.equal(post.status, 405); assert.equal(post.headers.get("allow"), "GET");
  assert.equal((await get(new URL("/no-write-route", dashboard.url))).status, 404);
});

test("consulta del dashboard no muta el Harness y errores se mantienen públicos", async (t) => {
  const data = await fixture(); t.after(data.cleanup); const config = join(data.root, ".harness", "config.json"); const before = await readFile(config, "utf8");
  const dashboard = await startDashboard({ project: data.root }); t.after(dashboard.close);
  await get(new URL("api/v1/status", dashboard.url)); assert.equal(await readFile(config, "utf8"), before);
  await rm(config); const failure = await get(new URL("api/v1/status", dashboard.url)); assert.equal(failure.status, 422); assert.deepEqual(JSON.parse(failure.text), { error: { code: "HARNESS_NOT_INSTALLED" } });
});

test("cliente contiene estados accesibles, vacíos, errores y no conoce archivos internos", () => {
  const page = dashboardHtml(), client = dashboardClientScript();
  for (const text of ["aria-live=\"polite\"", "Actualizar estado", "Aún no hay units que mostrar", "No se puede mostrar un estado confiable", "Esta versión del dashboard no entiende el estado recibido", "No se pudo conectar al dashboard local", "Ver comandos de Harness", "aria-expanded"]) assert.match(`${page}${client}`, new RegExp(text));
  assert.ok(!client.includes(".harness")); assert.ok(!client.includes("CURRENT.json")); assert.ok(!client.includes("localStorage"));
  assert.match(client, /button class="unit-detail/); assert.match(client, /fetch\('\/api\/v1\/status/);
});

test("cliente expande árbol con teclado, actualiza bajo demanda y enfoca el error", async () => {
  const browser = browserHarness(); let calls = 0;
  const status = { schema_version: "1.0.0", project: { name: "Demo", adoption_mode: "observe" }, generated_at: "2026-09-14T00:00:00.000Z", current: { work_item_id: "UNIT-CURRENT", status: "IN_PROGRESS" }, summary: { units_total: 2, units_done: 0, units_remaining: 2, blocked_units: 0, completion: { numerator: 0, denominator: 2 } }, initiatives: [{ id: "INIT-A", status: "READY", phases: [{ id: "PHASE-A", status: "READY", units: [{ id: "UNIT-CURRENT", status: "IN_PROGRESS", depends_on: [] }] }] }, { id: "INIT-B", status: "READY", phases: [{ id: "PHASE-B", status: "READY", units: [{ id: "UNIT-OTHER", status: "READY", depends_on: [] }] }] }], dependencies: [] };
  const context = { document: browser.document, fetch: async () => { calls += 1; return { ok: true, json: async () => status }; }, Map, Date, String, setTimeout };
  vm.runInNewContext(dashboardClientScript(), context); await new Promise((resolve) => setTimeout(resolve, 0));
  const toggles = browser.app.groups[".tree-toggle"];
  assert.equal(toggles.find((node) => node.dataset.key === "initiative:INIT-A").getAttribute("aria-expanded"), "true");
  const collapsed = toggles.find((node) => node.dataset.key === "initiative:INIT-B"); assert.equal(collapsed.getAttribute("aria-expanded"), "false");
  collapsed.emit("keydown", { key: "Enter" }); assert.equal(collapsed.getAttribute("aria-expanded"), "true"); assert.equal(browser.nodes.get(collapsed.dataset.target).hidden, false);
  collapsed.emit("keydown", { key: "Escape" }); assert.equal(collapsed.getAttribute("aria-expanded"), "false"); assert.equal(collapsed.focused, 1);
  browser.nodes.get("refresh").emit("click"); await new Promise((resolve) => setTimeout(resolve, 0)); assert.equal(calls, 2);
  context.fetch = async () => { throw new Error("offline"); }; browser.nodes.get("refresh").emit("click"); await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(browser.app.alert.focused, 1);
  browser.nodes.get("retry").onclick(); await new Promise((resolve) => setTimeout(resolve, 0)); assert.equal(browser.app.alert.focused, 0, "un error persistente no roba el foco por segunda vez");
});
