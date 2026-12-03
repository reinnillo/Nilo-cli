import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInstallWorker } from "../desktop/worker-client.mjs";

test("la preparación de escritorio ejecuta init con Node y registra ese ejecutable en la integración", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "nilo worker ")));
  const packageRoot = fileURLToPath(new URL("..", import.meta.url));
  const worker = createInstallWorker({ node: process.execPath, packageRoot });
  t.after(async () => { await worker.close(); await rm(root, { recursive: true, force: true }); });
  const preview = await worker.request("preview", { project: root });
  assert.equal(preview.root, root);
  await worker.request("confirm");
  const settings = JSON.parse(await readFile(join(root, ".claude", "settings.local.json"), "utf8"));
  // Los hooks corren con el Node que ejecutó init, en exec form (1.3.0), nunca con el ejecutable de la app.
  const hooks = Object.values(settings.hooks).flat().flatMap((entry) => entry.hooks);
  assert.ok(hooks.length && hooks.every((hook) => hook.command === process.execPath), JSON.stringify(hooks[0]));
  assert.ok(!settings.statusLine.command.toLowerCase().includes("electron.exe"));
  const integration = JSON.parse(await readFile(join(root, ".Nilo", "runtime", "agents", "integration.json"), "utf8"));
  assert.equal(integration.cli, join(packageRoot, "bin", "nilo.mjs"));
});

test("el proceso devuelve el código estructurado cuando la carpeta pertenece a otro repositorio", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "nilo worker repo ")));
  await mkdir(join(root, ".git"));
  await mkdir(join(root, "subcarpeta"));
  const packageRoot = fileURLToPath(new URL("..", import.meta.url));
  const worker = createInstallWorker({ node: process.execPath, packageRoot });
  t.after(async () => { await worker.close(); await rm(root, { recursive: true, force: true }); });
  await assert.rejects(worker.request("preview", { project: join(root, "subcarpeta") }), { code: "NILO_REPOSITORY_ROOT_REQUIRED" });
});

test("detener el proceso rechaza la operación pendiente y permite cerrarlo sin dejarlo vivo", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "nilo worker cancelar ")));
  const worker = createInstallWorker({ node: process.execPath, packageRoot: fileURLToPath(new URL("..", import.meta.url)) });
  t.after(async () => { await worker.close(); await rm(root, { recursive: true, force: true }); });
  const rejected = assert.rejects(worker.request("preview", { project: root }), /cancelada/);
  await worker.terminate();
  await rejected;
  assert.deepEqual(await readdir(root), []);
  await assert.rejects(worker.request("confirm"), /no está disponible/);
});
