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
import { SECURITY_HEADERS, startViewServer } from "#view/server";
import { nextAction } from "#work/next";

/**
 * El servidor de la vista (S1, 18.1.0): sólo loopback, sólo GET, sólo para un
 * `Host` que es él mismo, con cabeceras de seguridad, y sin abrir nada fuera del
 * inventario de ficheros. `nilo view` registra la vista y el siguiente la reutiliza.
 */

const bin = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));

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

/** La primera salida JSON de `nilo view`, que imprime la URL antes de quedarse sirviendo. */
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

test("nilo view sirve la página y la registra, y un segundo nilo view abre la misma", async (t) => {
  const defer = teardown(t);
  const root = await installed(t, defer);
  const child = spawn(process.execPath, [bin, "view", "--no-open", "--port", "0", "--project", root], { stdio: ["ignore", "pipe", "pipe"] });
  const stopped = new Promise((resolve) => { child.once("exit", resolve); });
  const stop = async () => { if (child.exitCode === null) child.kill(); await stopped; };
  defer(stop);
  const first = await firstJson(child);
  assert.equal(first.reused, false);
  assert.match(first.url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
  assert.equal((await fetch(new URL("/api/view", first.url))).status, 200);
  assert.equal((await openView(root)).url, first.url);
  const second = spawnSync(process.execPath, [bin, "view", "--no-open", "--project", root], { encoding: "utf8" });
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual({ ...JSON.parse(second.stdout), browser: null }, { url: first.url, reused: true, pid: child.pid, browser: null });
});
