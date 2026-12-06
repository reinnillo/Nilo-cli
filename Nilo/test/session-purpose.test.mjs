import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { UNATTENDED_ENV } from "#autonomy/machine";
import { sessionHook } from "#agents/agents";
import { autonomyHook } from "#agents/relay";
import { liveLeases, takeLease } from "#agents/relay-state";
import { setSessionPurpose } from "#agents/session-purpose";
import { renderStatusline } from "#agents/statusline";
import { toolDecision } from "#agents/tool-policy";
import { nextAction } from "#work/next";
import { writeDecision } from "#work/reservations";
import { SESSION_ENV } from "#work/planning-authority";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

process.env.NILO_HOME = join(tmpdir(), `nilo-home-proposito-${process.pid}`);
const bin = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));

const ESTATE = "inmuebles-fichas";
const FINANCE = "nominas-cierre";
const unit = (initiativeId, goal, stream) => ({ initiativeId, stream, goal: `Objetivo verificable: ${goal}`, kind: "general", assignedRole: "orchestrator",
  risk: "low", readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["Queda verificado"], tests: ['node -e "process.exit(0)"'],
  phaseTitle: "Análisis", phaseKind: "planeacion", blockTitle: "Bloque" });

/** Real Estate lo trabaja una sesión viva (su lease) y Finance está a medias, sin nadie. */
async function fixture(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-proposito-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "project");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Proposito" }));
  const root = await resolveProject(created);
  const estate = await addAuthorizedWorkItem({ project: root, ...unit(ESTATE, "fichas de inmuebles", { id: "real-estate", title: "Real Estate" }) });
  const finance = await addAuthorizedWorkItem({ project: root, ...unit(FINANCE, "cierre contable", { id: "finance", title: "Finance" }) });
  await takeLease(root, "S-ROADMAP", { initiative: ESTATE });
  return { root, estate, finance };
}

const open = (root, sessionId, host = "claude", env = {}) => sessionHook({ project: root, host, env,
  input: { hook_event_name: "SessionStart", session_id: sessionId, source: "startup" } });
const stop = (root, sessionId, env = {}) => autonomyHook({ project: root, env, input: { hook_event_name: "Stop", session_id: sessionId, stop_hook_active: false } });
const leasesOf = async (root, sessionId) => Object.entries(await liveLeases(root)).filter(([, lease]) => lease.holder === sessionId).map(([id]) => id);

for (const host of ["claude", "codex"]) {
  test(`SES1 (${host}): una sesión nueva recibe un resumen y ningún paso; en consulta no sigue, no toma frentes, no reclama ni escribe código`, async (t) => {
    const { root, finance } = await fixture(t);
    const opened = (await open(root, "S-NUEVA", host)).hookSpecificOutput.additionalContext;
    assert.match(opened, /Aún no dice a qué viene/);
    assert.match(opened, /nilo session:purpose work --session-id S-NUEVA/);
    // Hasta 1.3.0 la segunda sesión recibía el frente a medias como orden, y el Stop la hacía seguir con su lease.
    const summary = await nextAction({ project: root, sessionId: "S-NUEVA" });
    assert.equal(summary.next, null, "ningún paso como orden");
    assert.equal(summary.session_purpose.state, "sin propósito");
    assert.deepEqual(summary.summary.streams.map((stream) => [stream.id, stream.worked_by]).sort(), [["finance", []], ["real-estate", ["S-ROADMAP"]]]);
    assert.deepEqual(await stop(root, "S-NUEVA"), {}, "el turno termina");
    assert.deepEqual(await leasesOf(root, "S-NUEVA"), []);

    await setSessionPurpose({ project: root, sessionId: "S-NUEVA", purpose: "consult", env: {} });
    assert.equal((await nextAction({ project: root, sessionId: "S-NUEVA" })).session_purpose.state, "consult");
    assert.deepEqual(await stop(root, "S-NUEVA"), {});
    assert.deepEqual(await leasesOf(root, "S-NUEVA"), []);
    const code = await writeDecision(root, "docs/cierre.md", { sessionId: "S-NUEVA" });
    assert.equal(code.decision, "deny");
    assert.match(code.reason, /consulta/);
    assert.equal((await writeDecision(root, ".Nilo/exploration/drafts/nota.md", { sessionId: "S-NUEVA" })).decision, "allow", "lo que redacta un agente en .Nilo/, sí");
    const claim = spawnSync(process.execPath, [bin, "claim", "--project", root, "--id", finance.id, "--owner", "dev", "--role", "developer", "--ttl", "60"],
      { encoding: "utf8", env: { ...process.env, [SESSION_ENV]: "S-NUEVA" } });
    assert.notEqual(claim.status, 0);
    assert.match(claim.stderr, /SESSION-CONSULT.*session:purpose work/);
    const gate = await toolDecision(root, { tool_name: "Bash", session_id: "S-NUEVA", tool_input: { command: `nilo claim --id ${finance.id} --owner dev --role developer` } });
    assert.equal(gate.decision, "deny", "Codex no lleva la sesión en el entorno: el gate de su shell la mira");
  });
}

test("SES1: con session:purpose work --stream, la sesión trabaja sólo su frente, como hasta ahora; las desatendidas son de trabajo", async (t) => {
  const { root, finance } = await fixture(t);
  await open(root, "S-FINANZAS");
  const work = await setSessionPurpose({ project: root, sessionId: "S-FINANZAS", purpose: "work", stream: "finance", env: {} });
  assert.deepEqual(work.leases.taken, [FINANCE]);
  const payload = await nextAction({ project: root, sessionId: "S-FINANZAS" });
  assert.equal(payload.active?.unit_id, finance.id, "su frente");
  assert.equal(payload.session_purpose, undefined);
  await assert.rejects(setSessionPurpose({ project: root, sessionId: "S-FINANZAS", purpose: "work", stream: "inexistente", env: {} }), /SESSION-PURPOSE-STREAM/);
  // Pasar a consulta suelta lo que tomó.
  await setSessionPurpose({ project: root, sessionId: "S-FINANZAS", purpose: "consult", env: {} });
  assert.deepEqual(await leasesOf(root, "S-FINANZAS"), []);

  const env = { [UNATTENDED_ENV]: "una-test-abc123" };
  await open(root, "S-DESATENDIDA", "claude", env);
  assert.equal((await nextAction({ project: root, sessionId: "S-DESATENDIDA" })).session_purpose, undefined, "la desatendida trabaja");
  await assert.rejects(setSessionPurpose({ project: root, sessionId: "S-DESATENDIDA", purpose: "consult", env }), /SESSION-PURPOSE-UNATTENDED/);
  const session = JSON.parse(await readFile(join(root, ".Nilo", "runtime", "agents", "sessions", "S-DESATENDIDA.json"), "utf8"));
  assert.equal(session.purpose, "work");
});

test("SES1: la barra de estado dice a qué viene una sesión que no trabaja la cola", () => {
  assert.match(renderStatusline({ purpose: "consult" }, { color: false }), /Nilo \{orchestrator\} • consult/);
  assert.match(renderStatusline({ purpose: "sin propósito" }, { color: false }), /• sin propósito/);
});
