import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { UNATTENDED_ENV } from "#autonomy/machine";
import { sessionHook } from "#agents/agents";
import { autonomyHook } from "#agents/relay";
import { carriedInitiatives, liveLeases, releaseLease, takeLease } from "#agents/relay-state";
import { setSessionPurpose } from "#agents/session-purpose";
import { renderStatusline } from "#agents/statusline";
import { toolDecision } from "#agents/tool-policy";
import { nextAction } from "#work/next";
import { writeDecision } from "#work/reservations";
import { SESSION_ENV } from "#work/planning-authority";
import { addAuthorizedWorkItem } from "./support/planning.mjs";
import { addQuestions } from "#work/human-gate";
import { claimHook, claimWorkItem, releaseClaim } from "#work/claims";
import { addWorkItem, updateWorkItem } from "#work/work-items";
import { createDelegation, startAgentSession } from "./support/simulated-delegation.mjs";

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

/** Lo que declara quien planifica una initiative nueva. */
const PLANNED = { initiativePurpose: "Atender el pedido nuevo", initiativeRelease: "Los documentos del pedido", phaseDeliverable: "El análisis", phaseExitCriteria: "Está escrito", blockScope: ["docs/**"] };

const open = (root, sessionId, host = "claude", env = {}) => sessionHook({ project: root, host, env,
  input: { hook_event_name: "SessionStart", session_id: sessionId, source: "startup" } });
const stop = (root, sessionId, env = {}) => autonomyHook({ project: root, env, input: { hook_event_name: "Stop", session_id: sessionId, stop_hook_active: false } });
const leasesOf = async (root, sessionId) => Object.entries(await liveLeases(root)).filter(([, lease]) => lease.holder === sessionId).map(([id]) => id);

test("SS1: Stop no empieza otra iniciativa cuando la propia espera al propietario", async (t) => {
  const { root } = await fixture(t);
  await open(root, "S-FINANZAS");
  await setSessionPurpose({ project: root, sessionId: "S-FINANZAS", purpose: "work", env: {} });
  await takeLease(root, "S-FINANZAS", { initiative: FINANCE });
  await addQuestions(root, FINANCE, [{ header: "Decisión", question: "¿Seguimos?", options: [{ label: "Sí", description: "Continuar" }, { label: "No", description: "Parar" }] }], { source: "orchestrator" });
  // La otra iniciativa queda disponible cuando su sesión termina.
  await releaseLease(root, { holder: "S-ROADMAP" });
  const result = await stop(root, "S-FINANZAS");
  assert.notEqual(result.decision, "block");
  assert.match(result.systemMessage, /no empieza sola otro trabajo.*pídelo/);
  assert.deepEqual(await leasesOf(root, "S-FINANZAS"), [FINANCE]);
  assert.deepEqual(await stop(root, "S-FINANZAS"), {}, "lo que queda fuera se nombra una vez, no en cada turno");
});

test("SS1: lo que lleva una sesión es lo que empezó: un lease vencido por un turno largo cuenta, y uno que soltó o que tomó otra no", async (t) => {
  const { root } = await fixture(t);
  await takeLease(root, "S-LARGA", { initiative: FINANCE });
  const past = new Date(Date.now() - 3 * 3_600_000).toISOString();
  await writeFile(join(root, ".Nilo", "runtime", "relay", "leases.json"), JSON.stringify({ schema_version: "2.0.0",
    initiatives: { [FINANCE]: { holder: "S-LARGA", unattended: null, taken_at: past, renewed_at: past, expires_at: past } } }), "utf8");
  assert.deepEqual(await carriedInitiatives(root, "S-LARGA"), [FINANCE], "vencido y sin soltar, sigue siendo lo suyo");
  await takeLease(root, "S-OTRA", { initiative: FINANCE });
  assert.deepEqual(await carriedInitiatives(root, "S-LARGA"), []);
  await releaseLease(root, { holder: "S-OTRA" });
  assert.deepEqual(await carriedInitiatives(root, "S-OTRA"), []);
});

for (const host of ["claude", "codex"]) {
  test(`SS1 (${host}): reclamar, delegar y planificar toman el lease sin esperar al Stop, sólo si está libre y en una sesión de trabajo`, async (t) => {
    const { root, estate, finance } = await fixture(t);
    const claimed = async (sessionId, unitId, extra = {}) => {
      const claim = await claimWorkItem({ project: root, id: unitId, owner: "orchestrator", role: "orchestrator" });
      const stdout = JSON.stringify({ claim_id: claim.claim_id });
      await claimHook({ project: root, env: {}, input: { hook_event_name: "PostToolUse", session_id: sessionId, tool_input: { command: `nilo claim --id ${unitId} --owner orchestrator --role orchestrator` },
        tool_response: host === "claude" ? { stdout, stderr: "" } : `Exit code: 0\n${stdout}`, ...extra } });
      await releaseClaim({ project: root, id: unitId, claimId: claim.claim_id, owner: "orchestrator" });
    };
    await open(root, "S-A", host);
    await claimed("S-A", finance.id);
    assert.deepEqual(await leasesOf(root, "S-A"), [], "sin propósito no toma nada");
    await setSessionPurpose({ project: root, sessionId: "S-A", purpose: "work", env: {} });
    await claimed("S-DE-NADIE", finance.id);
    assert.deepEqual(await leasesOf(root, "S-DE-NADIE"), [], "la sesión de un run externo no se queda la initiative de quien lo lanzó");
    await claimed("S-A", finance.id);
    assert.deepEqual(await leasesOf(root, "S-A"), [FINANCE]);
    await claimed("S-A", estate.id);
    assert.deepEqual(await leasesOf(root, "S-ROADMAP"), [ESTATE], "a otra sesión viva no se lo quita");

    await open(root, "S-B", host);
    await setSessionPurpose({ project: root, sessionId: "S-B", purpose: "work", env: {} });
    const planned = await addWorkItem({ project: root, sessionId: "S-B", ...unit("pedido-nuevo", "el pedido nuevo del propietario", { id: "pedido", title: "Pedido" }),
      ...PLANNED });
    assert.deepEqual(await leasesOf(root, "S-B"), ["pedido-nuevo"], "quien planifica lo lleva");
    assert.equal((await stop(root, "S-B")).decision, "block", "y el fin de turno sigue con ello");
    await updateWorkItem(root, planned.id, { status: "DONE" });
    await releaseLease(root, { holder: "S-A" });
    const done = await stop(root, "S-B");
    assert.notEqual(done.decision, "block", "cerrada su última initiative, para");
    assert.deepEqual(await leasesOf(root, "S-A"), []);
  });
}

test("SS1: delegar toma el lease de la initiative de lo delegado", async (t) => {
  const { root, finance } = await fixture(t);
  await startAgentSession({ project: root, provider: "claude", sessionId: "S-DELEGA" });
  await setSessionPurpose({ project: root, sessionId: "S-DELEGA", purpose: "work", env: {} });
  // Lo que se puede empezar: la fase anterior, cerrada.
  const code = await addAuthorizedWorkItem({ project: root, ...unit(FINANCE, "revisar el cierre", undefined), assignedRole: "auditor", phaseTitle: "Verificación", phaseKind: "verificacion" });
  await updateWorkItem(root, finance.id, { status: "DONE" });
  await createDelegation({ project: root, sessionId: "S-DELEGA", id: code.id, role: "auditor", agentId: "aud-1", objective: "Revisar el cierre contable entero" });
  assert.deepEqual(await leasesOf(root, "S-DELEGA"), [FINANCE]);
});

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
