import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { get } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { harnessPaths } from "#core/paths";
import { startViewServer } from "#view/server";
import { withClosedSibling } from "./support/planning.mjs";
import { UNIT, entregar, proyecto } from "./support/code-cycle.mjs";

/**
 * La vista en vivo (S2, 18.1.0): un cambio del estado llega a la página como un
 * `update` con las secciones que cambiaron; lo que no mueve el modelo (el
 * contexto de sesión de los hooks) no avisa.
 */

const settle = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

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
