import test from "node:test";
import assert from "node:assert/strict";
import { processWakes, requestHook } from "#agents/wake";
import { readWakes } from "#agents/wake-state";
import { appendChain, configureAutonomy, recordPresence } from "#agents/relay-state";
import { sendRequest, showRequest } from "#work/requests";
import { ecosystemFixture } from "./support/ecosystem.mjs";

/**
 * El despertar (W1, 10.1.0): tras request:send, el hook de la sesión emisora
 * abre una sesión del destino con `claude --bg` en su raíz y el modo de permisos
 * de la emisora, salvo autonomía apagada, sesión viva o propietario presente.
 * Ninguna prueba abre sesiones reales: `claude` es un falso en proceso.
 */

const SPEC = Object.freeze({ kind: "feature", summary: "Endpoint de saldo por cliente", acceptance: ["GET /balances/:client devuelve el saldo"] });

/** Un `claude` falso: registra cada llamada con su cwd y lista las sesiones que lanzó. */
function fakeCli({ launch = { code: 0, stdout: "\u001b[36mbackgrounded · ab12cd34\u001b[0m · nilo-peticion\n", stderr: "" }, sessions = [] } = {}) {
  const calls = [];
  return { calls, sessions,
    run: async (args, { cwd } = {}) => {
      calls.push({ args, cwd });
      if (args[0] === "--bg") {
        if (launch.code === 0) sessions.push({ sessionId: `${launch.stdout.match(/([0-9a-f]{8})/)[1]}-0000-0000`, kind: "background", status: "busy" });
        return { stderr: "", ...launch };
      }
      if (args[0] === "agents") return { code: 0, stdout: JSON.stringify(sessions), stderr: "" };
      return { code: 1, stdout: "", stderr: "desconocido" };
    },
    detached: () => {} };
}

async function eco(t) {
  const fixture = await ecosystemFixture([{ dir: "billing", name: "billing" }, { dir: "core", name: "core-data" }]);
  t.after(fixture.cleanup);
  return fixture;
}

const launches = (cli) => cli.calls.filter((call) => call.args[0] === "--bg");

test("tras request:send el destino despierta con claude --bg en su raíz y el modo de la sesión emisora", async (t) => {
  const { root, paths } = await eco(t);
  const sent = await sendRequest({ project: paths.billing, to: "core-data", spec: SPEC });
  assert.equal((await showRequest({ project: paths.core, id: sent.id })).request.wake.status, "PENDING");
  const cli = fakeCli();
  const [result] = await processWakes(paths.billing, { permissionMode: "acceptEdits", cli });
  assert.equal(result.status, "WOKEN");
  assert.deepEqual(launches(cli).map((call) => call.cwd), [paths.core]);
  const [args] = launches(cli).map((call) => call.args);
  assert.deepEqual(args.slice(0, 5), ["--bg", "--permission-mode", "acceptEdits", "-n", `nilo-peticion-${sent.id}`]);
  assert.match(args[5], new RegExp(`^\\[nilo-peticion\\] ${sent.id} de billing: `));
  const { request } = await showRequest({ project: paths.billing, id: sent.id });
  assert.equal(request.wake.status, "WOKEN");
  assert.equal(request.wake.short_id, "ab12cd34");
  const chain = await readWakes(`${root}/_governance`);
  assert.deepEqual(chain.map((entry) => [entry.event, entry.service, entry.short_id, entry.request]), [["wake", "core-data", "ab12cd34", sent.id]]);
  // Ya no está pendiente: el siguiente hook no vuelve a despertar.
  assert.deepEqual(await processWakes(paths.billing, { permissionMode: "acceptEdits", cli }), []);
  assert.equal(launches(cli).length, 1);
});

test("la tabla del despertar: autonomía, propietario presente, sesión viva, modo y claude ausente", async (t) => {
  const cases = {
    "autonomía apagada": { setup: (paths) => configureAutonomy({ project: paths.core, enabled: false }), status: "SKIPPED", reason: /autonomía apagada/ },
    "propietario presente": { setup: (paths) => recordPresence(paths.core, "owner-session", "hola"), status: "SKIPPED", reason: /propietario está presente/ },
    "sesión viva en el destino": { setup: (paths) => appendChain(paths.core, { event: "relay", n: 1, name: "nilo-relevo-1", short_id: "feed0001" }),
      sessions: [{ sessionId: "feed0001-0000", kind: "background", status: "busy" }], status: "ABSORBED", reason: /sesión viva/ },
    "modo no reproducible": { mode: "inventado", status: "UNAVAILABLE", reason: /no se puede reproducir/ },
    "sin modo": { mode: null, status: "UNAVAILABLE", reason: /no se puede reproducir/ },
    "sin claude": { launch: { code: null, stdout: "", stderr: "spawn claude ENOENT" }, status: "UNAVAILABLE", reason: /no hay claude/, launched: true },
    "claude falla": { launch: { code: 1, stdout: "", stderr: "algo salió mal" }, status: "WAKE-FAILED", reason: /algo salió mal/, launched: true },
  };
  for (const [name, { setup, sessions = [], mode = "default", launch, status, reason, launched = false }] of Object.entries(cases)) {
    const fixture = await ecosystemFixture([{ dir: "billing", name: "billing" }, { dir: "core", name: "core-data" }]);
    try {
      await setup?.(fixture.paths);
      const sent = await sendRequest({ project: fixture.paths.billing, to: "core-data", spec: SPEC });
      const cli = fakeCli({ sessions, ...(launch ? { launch } : {}) });
      const [result] = await processWakes(fixture.paths.billing, { permissionMode: mode, cli });
      assert.equal(result.status, status, name);
      assert.match(result.reason, reason, name);
      assert.equal(launches(cli).length, launched ? 1 : 0, `${name}: ${launched ? "intentó" : "no intentó"} lanzar`);
      assert.equal((await showRequest({ project: fixture.paths.core, id: sent.id })).request.wake.status, status, name);
    } finally { await fixture.cleanup(); }
  }
});

test("el modo default de la sesión se reproduce como manual, nunca uno más alto", async (t) => {
  const { paths } = await eco(t);
  await sendRequest({ project: paths.billing, to: "core-data", spec: SPEC });
  const cli = fakeCli();
  const response = await requestHook({ project: paths.billing, input: { cwd: paths.billing, session_id: "s-1", permission_mode: "default" }, deps: { cli } });
  assert.deepEqual(launches(cli)[0].args.slice(1, 3), ["--permission-mode", "manual"]);
  assert.match(response.systemMessage, /WOKEN/);
});
