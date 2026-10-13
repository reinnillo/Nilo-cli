import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { listSessions } from "#agents/sessions";
import { processWakes } from "#agents/wake";
import { appendChain } from "#agents/relay-state";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { sendRequest } from "#work/requests";
import { ecosystemFixture } from "./support/ecosystem.mjs";

/**
 * `nilo agents:sessions` (N4, 12.2.0): de la lista de sesiones en segundo plano
 * del proveedor sólo se ven un nombre y un id corto. Esto dice de qué servicio
 * es cada una, dónde trabaja, qué peticiones atiende y si sigue viva.
 */

const SPEC = Object.freeze({ kind: "feature", summary: "Alta de empleados", acceptance: ["POST /employees crea el empleado"] });

/** Un `claude` falso: lanza con el id corto dado y lista las sesiones vivas. */
function fakeCli(short = "ab12cd34") {
  const sessions = [];
  return { sessions,
    run: async (args) => {
      if (args[0] === "--bg") {
        sessions.push({ sessionId: `${short}-0000-0000`, kind: "background", status: "busy", state: "working" });
        return { code: 0, stdout: `backgrounded · ${short} · ${args[4]}\n`, stderr: "" };
      }
      if (args[0] === "agents") return { code: 0, stdout: JSON.stringify(sessions), stderr: "" };
      return { code: 1, stdout: "", stderr: "desconocido" };
    },
    detached: () => {} };
}

test("en un proyecto, el relevo abierto con su servicio, si sigue vivo y cómo retomarlo; --all da también los cerrados", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "nilo-sessions-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "RRHH", docsProfile: "minimal" }));
  await appendChain(root, { event: "relay", host: "claude", n: 1, name: "nilo-rrhh-relevo-1", short_id: "feed0001" });
  await appendChain(root, { event: "stopped", short_id: "feed0001", reason: "relevada por nilo-rrhh-relevo-2" });
  await appendChain(root, { event: "relay", host: "claude", n: 2, name: "nilo-rrhh-relevo-2", short_id: "feed0002" });
  const cli = fakeCli();
  cli.sessions.push({ sessionId: "feed0002-1111", kind: "background", status: "busy", state: "working" });
  const listed = await listSessions({ project: root, deps: { cli } });
  assert.deepEqual(listed.services, ["rrhh"]);
  assert.deepEqual(listed.sessions.map(({ service, path, role, name, short_id, n, alive, status, attach }) => ({ service, path, role, name, short_id, n, alive, status, attach })),
    [{ service: "rrhh", path: root, role: "relevo", name: "nilo-rrhh-relevo-2", short_id: "feed0002", n: 2, alive: true, status: "busy", attach: "claude attach feed0002" }]);
  const all = await listSessions({ project: root, all: true, deps: { cli } });
  assert.deepEqual(all.sessions.map((session) => [session.name, session.alive]), [["nilo-rrhh-relevo-2", true], ["nilo-rrhh-relevo-1", false]]);
});

test("en un ecosistema, desde cualquier servicio, la despertada de otro con su ruta y las peticiones que absorbió", async (t) => {
  const { root, paths, cleanup } = await ecosystemFixture([{ dir: "billing", name: "billing" }, { dir: "rrhh", name: "rrhh" }]);
  t.after(cleanup);
  const cli = fakeCli();
  const first = await sendRequest({ project: paths.billing, to: "rrhh", spec: SPEC });
  assert.equal((await processWakes(paths.billing, { permissionMode: "auto", cli }))[0].status, "WOKEN");
  const second = await sendRequest({ project: paths.billing, to: "rrhh", spec: SPEC });
  assert.equal((await processWakes(paths.billing, { permissionMode: "auto", cli }))[0].status, "ABSORBED");
  for (const project of [paths.billing, paths.rrhh]) {
    const listed = await listSessions({ project, deps: { cli } });
    assert.equal(listed.scope, "ecosystem");
    assert.deepEqual(listed.services.sort(), ["billing", "rrhh"]);
    assert.deepEqual(listed.sessions.map(({ service, path, role, name, short_id, requests, alive, attach }) => ({ service, path, role, name, short_id, requests, alive, attach })),
      [{ service: "rrhh", path: paths.rrhh, role: "peticiones", name: "nilo-rrhh-peticiones", short_id: "ab12cd34",
        requests: [first.id, second.id], alive: true, attach: "claude attach ab12cd34" }]);
  }
  // Cuando el proveedor ya no la lista, sigue apareciendo hasta que alguien la cierra, pero dice que no vive.
  cli.sessions.length = 0;
  assert.deepEqual((await listSessions({ project: paths.billing, deps: { cli } })).sessions.map((session) => session.alive), [false]);
  assert.ok(root);
});
