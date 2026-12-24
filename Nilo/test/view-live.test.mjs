import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { get } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { harnessPaths } from "#core/paths";
import { recordUsage } from "#runtime/usage-ledger";
import { startViewServer } from "#view/server";
import { watchState } from "#view/live";
import { withClosedSibling } from "./support/planning.mjs";
import { UNIT, auditar, entregar, proyecto } from "./support/code-cycle.mjs";

/**
 * La vista en vivo (S2, 18.1.0): un cambio del estado llega a la página como un
 * `update` con las secciones que cambiaron; lo que no mueve el modelo (el
 * contexto de sesión de los hooks) no avisa.
 */

const settle = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * Espera a que llegue el aviso y a que la ráfaga acabe. Con el equipo cargado,
 * observar, reconstruir y cruzar el socket tardan más que cualquier espera fija:
 * mirar por reloj encontraba 0 avisos unos milisegundos antes de que llegara.
 */
async function announced(view, stream, arrived) {
  const updates = () => stream.events.filter((event) => event.name === "update").map((event) => event.data);
  const limit = Date.now() + 60_000;
  while (!arrived(updates())) {
    assert.ok(Date.now() < limit, `el aviso no llegó; hay ${JSON.stringify(updates().map((update) => update.sections))}`);
    await settle(20);
  }
  await settle(800);
  await view.live.idle();
  return updates();
}

/** Los eventos SSE de `/api/events`, según llegan. */
function subscribe(url) {
  const events = [];
  return new Promise((resolve, reject) => {
    const target = new URL("/api/events", url);
    const request = get({ host: target.hostname, port: target.port, path: target.pathname, headers: { host: target.host } }, (response) => {
      let buffer = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => {
        buffer += chunk;
        let end;
        while ((end = buffer.indexOf("\n\n")) !== -1) {
          const block = buffer.slice(0, end); buffer = buffer.slice(end + 2);
          const name = /^event: (.*)$/m.exec(block)?.[1];
          const data = /^data: (.*)$/m.exec(block)?.[1];
          if (name) events.push({ name, data: data ? JSON.parse(data) : null });
          if (name === "ready") resolve({ events, close: () => request.destroy() });
        }
      });
    });
    request.on("error", reject);
  });
}

test("lo que desaparece mientras se observa es un cambio, no un error, y un bloqueo ni eso", async () => {
  const watchers = []; const changes = []; const errors = [];
  const observe = () => { const watcher = { on: (_, listener) => { watcher.fail = listener; }, close() {} }; watchers.push(watcher); return watcher; };
  const root = join(tmpdir(), "nilo-observado");
  const stop = watchState(root, { onChange: (paths) => changes.push(...paths), onError: (error) => errors.push(error.code), debounceMs: 5, observe });
  const gone = (...path) => Object.assign(new Error("ENOENT: scandir"), { code: "ENOENT", path: join(root, ".Nilo", ...path) });
  watchers[0].fail(gone("runtime", "locks", "control.lock"));
  watchers[0].fail(gone("work", "queue", "vieja"));
  watchers[0].fail(Object.assign(new Error("sin permiso"), { code: "EACCES" }));
  await settle(40); stop();
  assert.deepEqual([changes, errors], [[join(root, ".Nilo", "work", "queue", "vieja")], ["EACCES"]]);
});

test("el contexto de sesión no avisa; entregar una unit avisa de work y de la actividad, una vez por ráfaga", async (t) => {
  // Se limpia de lo último abierto a lo primero: en Windows un directorio observado no se borra.
  const steps = [];
  t.after(async () => { for (const step of steps.reverse()) await step(); });
  const parent = await mkdtemp(join(tmpdir(), "nilo-en-vivo-"));
  steps.push(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, "vivo");
  await withClosedSibling(root, UNIT);
  const rebuilds = [];
  const view = await startViewServer({ project: root, port: 0, onRebuild: (entry) => rebuilds.push(entry) });
  steps.push(() => view.close());
  const stream = await subscribe(view.url);
  steps.push(() => stream.close());

  await mkdir(join(harnessPaths(root).runtime, "context"), { recursive: true });
  await writeFile(join(harnessPaths(root).runtime, "context", "session-ruido.json"), JSON.stringify({ percent: 42 }));
  await settle(800);
  await view.live.idle();
  assert.ok(rebuilds.length >= 1, "el cambio se observó");
  assert.deepEqual(stream.events.filter((event) => event.name === "update"), [], "y no movió el modelo");

  await entregar(root);
  await settle(800);
  await view.live.idle();
  const updates = stream.events.filter((event) => event.name === "update");
  assert.ok(updates.length >= 1);
  const sections = new Set(updates.flatMap((event) => event.data.sections));
  for (const section of ["work", "activity", "now"]) assert.ok(sections.has(section), section);
  assert.ok(rebuilds.every((entry) => !entry.error), "ninguna reconstrucción falló");
  t.diagnostic(`reconstrucción: ${Math.max(...rebuilds.map((entry) => entry.ms))} ms la más lenta`);
});

test("cada aviso lleva su orden, el contenido de lo que cambió y los cambios de estado del trabajo (E1, 22.2.0)", async (t) => {
  const steps = [];
  t.after(async () => { for (const step of steps.reverse()) await step(); });
  const parent = await mkdtemp(join(tmpdir(), "nilo-en-vivo-"));
  steps.push(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, "orden");
  await withClosedSibling(root, UNIT);
  const view = await startViewServer({ project: root, port: 0 });
  steps.push(() => view.close());
  const stream = await subscribe(view.url);
  steps.push(() => stream.close());

  const ready = stream.events.find((event) => event.name === "ready").data;
  assert.equal(ready.seq, 0);
  const unitIn = (work) => work.initiatives.flatMap((initiative) => initiative.phases.flatMap((phase) => phase.blocks.flatMap((block) => block.units)))
    .find((unit) => unit.ref.endsWith(UNIT));
  const before = unitIn(ready.view.work).status;

  // Dos cambios seguidos del mismo trabajo: entregar y auditar.
  await entregar(root);
  const delivered = await announced(view, stream, (all) => all.some((update) => update.content.work && unitIn(update.content.work).status !== before));
  await auditar(root);
  const updates = await announced(view, stream, (all) => all.length > delivered.length);
  assert.ok(updates.length >= 2, "un aviso por cambio");
  assert.deepEqual(updates.map((update) => update.seq), updates.map((_, index) => index + 1), "el orden crece de uno en uno");
  for (const update of updates) {
    for (const section of update.sections.filter((name) => name !== "activity")) assert.ok(update.content[section], `${section} viaja en el aviso`);
    assert.ok(update.section_hash?.work, "con las huellas del modelo que se calculó");
  }
  const last = updates.findLast((update) => update.content.work);
  const after = unitIn(last.content.work).status;
  assert.notEqual(after, before, "la unit cambió de estado");
  const changes = updates.flatMap((update) => update.changes);
  const ofUnit = changes.filter((change) => change.entity === "unit" && change.id.endsWith(UNIT));
  assert.ok(ofUnit.length >= 1, JSON.stringify(changes));
  assert.equal(ofUnit[0].from, before);
  assert.equal(ofUnit.at(-1).to, after);
  assert.ok(changes.some((change) => change.entity === "code_run" && change.field === "state"), "el ciclo de código dice de qué estado a cuál");
});

test("una medición nueva del registro de consumo avisa sólo de usage (O1, 22.2.0)", async (t) => {
  const steps = [];
  t.after(async () => { for (const step of steps.reverse()) await step(); });
  const parent = await mkdtemp(join(tmpdir(), "nilo-en-vivo-"));
  steps.push(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, "consumo");
  const view = await startViewServer({ project: root, port: 0 });
  steps.push(() => view.close());
  const stream = await subscribe(view.url);
  steps.push(() => stream.close());
  await recordUsage(root, { source: "external-run", provider: "codex", model: "gpt-5.5", run_id: "ext-vivo", tokens: { input: 1, output: 2, cache_read: 0, cache_write: 0, reasoning: 0 } });
  const updates = await announced(view, stream, (all) => all.length > 0);
  assert.equal(updates.length, 1);
  assert.deepEqual(updates[0].sections, ["usage"]);
  assert.equal(updates[0].content.usage.totals.executions, 1);
  assert.deepEqual(updates[0].changes, [], "una medición no es un cambio de estado del trabajo");
});
