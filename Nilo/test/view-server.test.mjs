import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { clearView, openView, registerView, viewRegistryPath } from "#runtime/view-registry";
import { SECURITY_HEADERS } from "#core/http";
import { startViewServer } from "#view/server";
import { nextAction } from "#work/next";
import { recordUsage } from "#runtime/usage-ledger";
import { writeExternalRun } from "#agents/external-runs";

/**
 * El servidor de la vista (S1, 18.1.0): sólo loopback, sólo GET, sólo para un
 * `Host` que es él mismo, con cabeceras de seguridad, y sin abrir nada fuera del
 * inventario de ficheros. `nilo view` registra la vista y el siguiente la reutiliza.
 */

const bin = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
const signalAdapter = fileURLToPath(new URL("./support/graceful-signal.cjs", import.meta.url));

/**
 * La limpieza de una prueba, de lo último abierto a lo primero: el servidor
 * observa el proyecto, y en Windows un directorio observado no se borra.
 */
function teardown(t) {
  const steps = [];
  t.after(async () => { for (const step of steps.reverse()) await step(); });
  return (step) => steps.push(step);
}

async function installed(t, defer = teardown(t)) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-servidor-"));
  defer(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "proyecto");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Servidor" }));
  return resolveProject(created);
}

async function served(t) {
  const defer = teardown(t);
  const root = await installed(t, defer);
  const view = await startViewServer({ project: root, port: 0 });
  defer(() => view.close());
  return { root, view, port: new URL(view.url).port };
}

/** Una petición con método y `Host` a elección, que `fetch` no deja cambiar. */
function call(port, path, { method = "GET", host = `127.0.0.1:${port}` } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method, headers: { host } }, (response) => {
      let body = "";
      response.on("data", (chunk) => { body += chunk; });
      response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("sólo escucha en loopback", async () => {
  await assert.rejects(startViewServer({ project: ".", host: "0.0.0.0", port: 0 }), /VIEW-LOOPBACK-REQUIRED/);
});

test("sirve la página, su frontend y el modelo con las cabeceras de seguridad", async (t) => {
  const { port } = await served(t);
  const page = await call(port, "/");
  assert.equal(page.status, 200);
  assert.match(page.headers["content-type"], /text\/html/);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) assert.equal(page.headers[name.toLowerCase()], value, name);
  assert.match(page.body, /<script src="\/app.js" defer><\/script>/);
  assert.doesNotMatch(page.body, /<script>(?!<)/, "sin scripts en línea: la CSP no los permite");
  assert.match((await call(port, "/app.js")).headers["content-type"], /javascript/);
  assert.match((await call(port, "/app.css")).headers["content-type"], /text\/css/);
  const view = JSON.parse((await call(port, "/api/view")).body);
  assert.equal(view.project.name, "Servidor");
  assert.ok(Array.isArray(JSON.parse((await call(port, "/api/activity?limit=2")).body)));
  assert.equal((await call(port, "/no-existe")).status, 404);
});

test("rechaza otro método que GET y un Host que no es él mismo", async (t) => {
  const { port } = await served(t);
  for (const method of ["POST", "PUT", "DELETE"]) {
    const answer = await call(port, "/api/view", { method });
    assert.equal(answer.status, 405, method);
    assert.equal(answer.headers.allow, "GET");
  }
  assert.equal((await call(port, "/api/view", { host: `atacante.example:${port}` })).status, 421);
  assert.equal((await call(port, "/api/view", { host: `localhost:${port}` })).status, 200);
});

test("no sirve un fichero fuera del inventario ni uno sensible", async (t) => {
  const { root, port } = await served(t);
  await writeFile(join(harnessPaths(root).runtime, "credentials.json"), "{\"password\":\"abc\"}\n");
  const files = JSON.parse((await call(port, "/api/files")).body);
  assert.ok(files.length > 0);
  assert.ok(files.every((file) => !file.path.includes("credentials")));
  for (const path of ["../fuera.json", ".Nilo/runtime/credentials.json", ".Nilo/runtime/locks/x.json", ""]) {
    const answer = await call(port, `/api/file?path=${encodeURIComponent(path)}`);
    assert.equal(answer.status, 404, path);
    assert.equal(JSON.parse(answer.body).error.code, "VIEW-FILE-NOT-LISTED");
  }
  const config = JSON.parse((await call(port, `/api/file?path=${encodeURIComponent(".Nilo/config.json")}`)).body);
  assert.equal(config.data.project.name, "Servidor");
});

test("el registro da la vista abierta sólo mientras vive su proceso, y sólo su proceso la quita", async (t) => {
  const root = await installed(t);
  assert.equal(await openView(root), null);
  await registerView(root, { url: "http://127.0.0.1:1/" });
  assert.equal((await openView(root)).url, "http://127.0.0.1:1/");
  const gone = spawnSync(process.execPath, ["-e", ""]).pid;
  await registerView(root, { url: "http://127.0.0.1:2/", pid: gone });
  assert.equal(await openView(root), null, "un proceso que ya terminó no tiene vista abierta");
  await clearView(root);
  assert.ok(await exists(viewRegistryPath(root)), "el registro de otro proceso no se quita");
  await registerView(root, { url: "http://127.0.0.1:1/" });
  await clearView(root);
  assert.equal(await exists(viewRegistryPath(root)), false);
});

test("un registro que viajó con una copia del proyecto no es la vista abierta de la copia, aunque su proceso viva", async (t) => {
  const original = await installed(t);
  const copy = await installed(t);
  await registerView(original, { url: "http://127.0.0.1:1/" });
  await mkdir(dirname(viewRegistryPath(copy)), { recursive: true });
  await copyFile(viewRegistryPath(original), viewRegistryPath(copy));
  assert.equal((await openView(original)).url, "http://127.0.0.1:1/");
  assert.equal(await openView(copy), null);
  assert.equal((await nextAction({ project: copy })).view, undefined, "next no da la vista de otra raíz");
  assert.deepEqual((await nextAction({ project: original })).view, { url: "http://127.0.0.1:1/" });
  await clearView(original);
  assert.equal((await nextAction({ project: original })).view, undefined, "sin vista abierta, next no trae view");
});

/** La primera salida JSON de `nilo view --foreground`, que imprime la URL antes de quedarse sirviendo. */
function firstJson(child) {
  return new Promise((resolve, reject) => {
    let text = "";
    child.stdout.on("data", (chunk) => {
      text += chunk;
      try { resolve(JSON.parse(text)); } catch { /* el JSON aún no está entero */ }
    });
    child.once("exit", (code) => reject(new Error(`nilo view terminó (${code}) sin imprimir la URL: ${text}`)));
  });
}

const cli = (root, ...args) => {
  const result = spawnSync(process.execPath, [bin, "view", ...args, "--project", root], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
};

const answers = async (url) => { try { return (await fetch(new URL("/api/view", url))).status === 200; } catch { return false; } };

test("nilo view --foreground sirve en la terminal y la registra, y un nilo view abre la misma", async (t) => {
  const defer = teardown(t);
  const root = await installed(t, defer);
  const child = spawn(process.execPath, ["--require", signalAdapter, bin, "view", "--foreground", "--no-open", "--port", "0", "--project", root], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
  const stopped = new Promise((resolve) => { child.once("exit", resolve); });
  const stop = async () => { if (child.exitCode === null && child.connected) child.send("shutdown"); await stopped; };
  defer(stop);
  const first = await firstJson(child);
  assert.equal(first.reused, false);
  assert.equal(first.pid, child.pid);
  assert.match(first.url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
  assert.equal(await answers(first.url), true);
  assert.equal((await openView(root)).url, first.url);
  assert.deepEqual({ ...cli(root, "--no-open"), browser: null }, { url: first.url, reused: true, pid: child.pid, browser: null });
});

test("nilo view deja la vista sirviendo y devuelve la terminal; otro la reutiliza y --stop la cierra (L1, 22.2.0)", async (t) => {
  const defer = teardown(t);
  const root = await installed(t, defer);
  defer(async () => { if (await openView(root)) cli(root, "--stop"); });
  const launched = cli(root, "--no-open", "--port", "0");
  assert.equal(launched.reused, false);
  assert.notEqual(launched.pid, process.pid);
  assert.equal(await answers(launched.url), true, "el proceso de la vista sigue sirviendo después de que nilo view terminó");
  assert.equal((await openView(root)).pid, launched.pid);
  assert.deepEqual({ ...cli(root, "--no-open"), browser: null }, { url: launched.url, reused: true, pid: launched.pid, browser: null });
  const stopped = cli(root, "--stop");
  assert.deepEqual(stopped, { stopped: true, url: launched.url, pid: launched.pid, exited: true });
  assert.equal(await openView(root), null);
  assert.equal(await exists(viewRegistryPath(root)), false, "--stop quita el registro");
  assert.equal(await answers(launched.url), false, "la URL deja de responder");
  assert.equal(cli(root, "--stop").stopped, false, "sin vista abierta, --stop lo dice sin fallar");
});

test("/api/usage da el detalle del consumo con cada filtro, rechaza uno inválido y sólo atiende GET (O2, 22.2.0)", async (t) => {
  const { root, port } = await served(t);
  const tokens = (output) => ({ input: 1, output, cache_read: 0, cache_write: 0, reasoning: 0 });
  await recordUsage(root, { source: "subagent", provider: "claude", model: "claude-opus-5-5", agent_id: "a-1", role: "developer", initiative: "ini",
    delegation_id: "D-1", unit: "ini/U-1", tokens: tokens(10), recorded_at: "2026-11-20T09:00:00.000Z" });
  await recordUsage(root, { source: "external-run", provider: "codex", model: "gpt-5.5", run_id: "ext-1", initiative: "otra", tokens: tokens(20),
    recorded_at: "2026-11-21T09:00:00.000Z" });
  await recordUsage(root, { source: "external-run", provider: "gemini", run_id: "ext-2", initiative: "otra", recorded_at: "2026-11-22T09:00:00.000Z" });
  const get = async (query) => { const answer = await call(port, `/api/usage${query}`); return { status: answer.status, body: JSON.parse(answer.body) }; };

  const all = await get("");
  assert.equal(all.status, 200);
  assert.deepEqual(all.body.executions.map((entry) => entry.provider), ["gemini", "codex", "claude"], "las más recientes primero");
  assert.equal(all.body.executions_total, 3);
  assert.deepEqual(all.body.executions[2].sources, { ledger: ".Nilo/runtime/metrics/usage.jsonl", delegation: ".Nilo/runtime/agents/delegations/D-1.json",
    external_run: null, code_run: null }, "una unit sin run de código no enlaza ningún run");
  assert.equal(all.body.executions[1].sources.external_run, null, "un run sin registro no enlaza ningún fichero");
  assert.deepEqual([all.body.executions[0].total, all.body.executions[0].unmeasured], [null, "el proveedor no informó su uso"], "sin medir no es cero");

  const by = async (query) => (await get(query)).body.executions.map((entry) => entry.provider);
  assert.deepEqual(await by("?provider=codex"), ["codex"]);
  assert.deepEqual(await by("?model=claude-opus-5-5"), ["claude"]);
  assert.deepEqual(await by("?initiative=otra"), ["gemini", "codex"]);
  assert.deepEqual(await by("?role=developer"), ["claude"]);
  assert.deepEqual(await by("?since=2026-11-21T00:00:00.000Z"), ["gemini", "codex"]);
  assert.deepEqual(await by("?until=2026-11-21T00:00:00.000Z"), ["claude"]);
  assert.deepEqual(await by("?limit=1"), ["gemini"]);
  const filtered = await get("?provider=codex");
  assert.deepEqual([filtered.body.totals.executions, filtered.body.totals.total, filtered.body.filters], [1, 21, { provider: "codex" }], "los agregados también se filtran");

  for (const query of ["?since=ayer", "?proveedor=codex", "?limit=0", "?since=2026-11-22T00:00:00Z&until=2026-11-20T00:00:00Z"]) {
    const rejected = await get(query);
    assert.equal(rejected.status, 400, query);
    assert.equal(rejected.body.error.code, "VIEW-USAGE-FILTER", query);
  }
  for (const method of ["POST", "PUT", "DELETE"]) assert.equal((await call(port, "/api/usage", { method })).status, 405, method);
});

test("del detalle de una ejecución se llega al fichero de su run externo, que la vista sirve (V3, 22.2.0)", async (t) => {
  const { root, port } = await served(t);
  await writeExternalRun(root, { schema_version: "1.0.0", run_id: "ext-v3-aaaaaa", provider: "codex", initiative_id: "otra", access: "write", status: "COMPLETED",
    started_at: "2026-11-20T10:00:00.000Z", finished_at: "2026-11-20T10:05:00.000Z", out: ".Nilo/runtime/external/ext-v3-aaaaaa/out", produced: [], timeout_minutes: 30, delivered_at: null });
  await mkdir(join(root, ".Nilo", "runtime", "external", "ext-v3-aaaaaa", "out"), { recursive: true });
  await writeFile(join(root, ".Nilo", "runtime", "external", "ext-v3-aaaaaa", "out", "informe.md"), "# salida del agente");
  await recordUsage(root, { source: "external-run", provider: "codex", model: "gpt-5.5", run_id: "ext-v3-aaaaaa", initiative: "otra", role: "developer",
    tokens: { input: 1, output: 2, cache_read: 0, cache_write: 0, reasoning: 0 } });
  const detail = JSON.parse((await call(port, "/api/usage?provider=codex&role=developer")).body);
  const [execution] = detail.executions;
  assert.equal(execution.sources.external_run, ".Nilo/runtime/external/ext-v3-aaaaaa/run.json");
  for (const path of [execution.sources.external_run, execution.sources.ledger]) {
    const answer = await call(port, `/api/file?path=${encodeURIComponent(path)}`);
    assert.equal(answer.status, 200, path);
  }
  const listed = JSON.parse((await call(port, "/api/files")).body).map((file) => file.path);
  assert.ok(listed.includes(".Nilo/runtime/external/ext-v3-aaaaaa/run.json"));
  assert.ok(!listed.some((path) => path.includes("/out/")), "lo que produjo el agente no es estado de Nilo y no se lista");
});

test("NT6: las notas están en la vista con su estado derivado, y se buscan y se abren por /api/notes sin cargarlas todas", async (t) => {
  const { root, port } = await served(t);
  const { addNote, closeNote } = await import("#knowledge/notes");
  const { projectView } = await import("#view/project-view");
  const now = () => new Date();
  await addNote({ project: root, title: "Revisar el timeout del proxy de facturas", kind: "mejora", body: "Las exportaciones grandes fallan a los 30 s." });
  await addNote({ project: root, title: "Pintar la portada de verde", body: "Una idea para la portada." });
  await addNote({ project: root, title: "Cachear el proxy de facturas", body: "Lo pidió el cliente." });
  await addNote({ project: root, title: "Redondeo de céntimos en negativos", kind: "error", body: "Math.round redondea -0,5 hacia arriba." });
  await closeNote({ project: root, id: "N-003", as: "descartada", reason: "El cliente lo retiró", now });
  await closeNote({ project: root, id: "N-004", as: "descartada", reason: "Ya no aplica", now: () => new Date(Date.now() - 40 * 86_400_000) });
  // Hasta NT6 la vista no tenía notas: sólo se veían preguntando al agente.
  const { notes } = await projectView(root);
  assert.deepEqual(notes.open.map((note) => [note.id, note.state]).sort(), [["N-001", "abierta"], ["N-002", "abierta"]]);
  assert.deepEqual(notes.closed.map((note) => [note.id, note.closed_as]), [["N-003", "descartada"]], "sólo las cerradas de los últimos 30 días");
  assert.deepEqual([notes.open_total, notes.closed_total, notes.total], [2, 1, 4]);
  const get = async (path) => { const answer = await call(port, path); return { status: answer.status, body: JSON.parse(answer.body) }; };
  const found = await get(`/api/notes/search?q=${encodeURIComponent("proxy facturas")}`);
  assert.equal(found.status, 200);
  assert.deepEqual(found.body.results.map((note) => note.id).sort(), ["N-001", "N-003"], "busca en todas, abiertas y cerradas");
  const shown = await get("/api/notes/show?id=N-001");
  assert.match(shown.body.notes[0].body, /30 s/);
  assert.equal((await get("/api/notes/search?q=")).status, 400);
  assert.equal((await get("/api/notes/show?id=N-999")).status, 404);
  for (const method of ["POST", "PUT", "DELETE"]) assert.equal((await call(port, "/api/notes/search?q=x", { method })).status, 405, method);
});
