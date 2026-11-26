import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { writeJsonAtomic } from "#core/json";
import { removeAgentIntegration, syncAgentIntegration } from "#agents/hooks";
import { providerStatePath, recordProviderEnding } from "#agents/external-providers";
import { OBSERVATION_TTL_MS, refreshObservations, roleExecutor } from "#agents/role-executor";
import { DELEGATE_ROLE_IDS, ROLE_EXECUTOR_ROLES } from "#agents/roles";
import { DENY, addQuestions, answerQuestions, externalConsentKey } from "#work/human-gate";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

/**
 * E1, 22.5.0: con dos o más CLIs verificadas, developer y explorer los ejecuta
 * la que no es la principal; si ninguna puede, el subagente de la principal con
 * el motivo. La decisión sólo lee lo observado.
 */

async function project(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo ejecutor "));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "proyecto");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Ejecutor" }));
  const root = await resolveProject(created);
  await syncAgentIntegration({ project: root, apply: true });
  return root;
}

/** Lo que dejaría una observación de la CLI en este proyecto. */
const observe = (root, provider, state = {}) => writeJsonAtomic(providerStatePath(root, provider), { provider, account: "default", pause: null,
  installed: true, version: "9.9.9", logged_in: true, confinement: { read: "enforced", write: "instructed" }, observed_at: new Date().toISOString(), ...state });

test("con Codex de principal, developer y explorer van a Claude, la otra CLI; el resto corre en la sesión principal (E1)", async (t) => {
  const root = await project(t);
  await observe(root, "claude");
  assert.deepEqual(ROLE_EXECUTOR_ROLES, ["developer", "explorer"]);
  for (const role of DELEGATE_ROLE_IDS) {
    const executor = await roleExecutor(root, { role, principal: "codex" });
    if (ROLE_EXECUTOR_ROLES.includes(role)) {
      assert.deepEqual([executor.provider, executor.surface], ["claude", "external-cli"], role);
      assert.match(executor.why, /decisión del propietario/);
    } else assert.deepEqual([executor.provider, executor.surface], ["codex", "subagent"], role);
  }
});

test("con Claude de principal, Codex ejecuta el rol sólo si el propietario confió el proyecto y aprobó los hooks de Nilo; Gemini no, sin su invocación (E1; K1, 22.8.0)", async (t) => {
  const root = await project(t);
  await observe(root, "gemini");
  const remedy = "confía el proyecto en Codex y aprueba los hooks de Nilo en su /hooks, una vez y por el propietario: Nilo no escribe esa confianza";
  // Sin confianza observada (una observación anterior a 22.8.0), sin confianza, sin aprobar o sin configuración: subagente con el remedio.
  for (const hooks of [undefined, "untrusted", "unknown"]) {
    await observe(root, "codex", hooks ? { hooks, hooks_trust: { hooks, why: `estado ${hooks}`, remedy } } : {});
    const executor = await roleExecutor(root, { role: "developer", principal: "claude" });
    assert.deepEqual([executor.provider, executor.surface], ["claude", "subagent"], String(hooks));
    assert.deepEqual(executor.candidates.map((entry) => [entry.provider, entry.code]), [["codex", "hooks-untrusted"], ["gemini", "not-verified"]]);
    assert.match(executor.why, /Codex no correrá los hooks de Nilo en este proyecto: .*una vez y por el propietario/);
  }
  await observe(root, "codex", { hooks: "trusted", hooks_trust: { hooks: "trusted", why: "de confianza" } });
  const executor = await roleExecutor(root, { role: "developer", principal: "claude" });
  assert.deepEqual([executor.provider, executor.surface], ["codex", "external-cli"]);
});

test("la otra CLI no instalada, sin sesión, con el aislamiento caído, en pausa, sin la protección al día, con un «no» en la initiative o con la observación caducada: subagente con el motivo (E1)", async (t) => {
  const root = await project(t);
  const reason = async () => (await roleExecutor(root, { role: "explorer", principal: "codex", initiative: "INIT-A" })).candidates?.find((entry) => entry.provider === "claude");
  await observe(root, "claude", { installed: false, missing: { reason: "claude no arrancó" } });
  assert.equal((await reason()).code, "not-installed");
  await observe(root, "claude", { logged_in: false });
  assert.equal((await reason()).code, "logged-out");
  await observe(root, "claude", { confinement: { read: "enforced", write: "unavailable" } });
  assert.equal((await reason()).code, "confinement-down");
  await observe(root, "claude", { observed_at: new Date(Date.now() - OBSERVATION_TTL_MS - 60_000).toISOString() });
  assert.equal((await reason()).code, "observation-stale");
  await observe(root, "claude");
  await recordProviderEnding(root, { run_id: "ext-a-abc123", provider: "claude", status: "EXHAUSTED", resets_at: new Date(Date.now() + 3_600_000).toISOString() });
  const paused = await reason();
  assert.equal(paused.code, "paused");
  assert.ok(paused.until);
  await recordProviderEnding(root, { run_id: "ext-b-abc123", provider: "claude", status: "COMPLETED" });
  assert.equal(await reason(), undefined, "sin pausa vuelve a la otra CLI en la delegación siguiente");

  // Un «no» del propietario a Claude en una initiative se respeta en ella.
  await addAuthorizedWorkItem({ project: root, id: "UNIT-E1", goal: "Unit de la initiative con un no previo", risk: "low",
    readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["ok"], tests: ["node --version"] });
  const gate = await addQuestions(root, "fixture", [{ kind: "authorization", key: externalConsentKey("claude"), retains: false, header: "Claude", question: "¿Usar Claude en esta initiative?" }],
    { source: "nilo", openedBy: { role: "nilo", agent_id: "nilo" } });
  await answerQuestions(root, "fixture", [{ question_id: gate.questions.at(-1).id, choice: DENY }]);
  const inFixture = await roleExecutor(root, { role: "developer", principal: "codex", initiative: "fixture" });
  assert.equal(inFixture.candidates.find((entry) => entry.provider === "claude").code, "denied");
  assert.equal((await roleExecutor(root, { role: "developer", principal: "codex", initiative: "INIT-OTRA" })).surface, "external-cli", "en otra initiative sí");

  // Sin la protección de Nilo instalada en el proyecto, no.
  await removeAgentIntegration({ project: root, apply: true });
  assert.equal((await reason()).code, "protection-missing");
});

test("refrescar observa sólo las CLIs que pueden ejecutar roles y cuya observación caducó; decidir nunca arranca una (E1)", async (t) => {
  const root = await project(t);
  const observed = [];
  const fake = async (where, provider) => { observed.push(provider); await observe(where, provider); };
  assert.deepEqual(await refreshObservations(root, { principal: "codex", observe: fake }), ["claude"]);
  assert.deepEqual(await refreshObservations(root, { principal: "codex", observe: fake }), [], "vigente: no se vuelve a observar");
  // Codex ejecuta roles desde 22.8.0 (K2): se observa para eso, con su confianza (K1). Gemini no.
  assert.deepEqual(await refreshObservations(root, { principal: "claude", observe: fake }), ["codex"]);
  assert.deepEqual(observed, ["claude", "codex"]);
});

test("next propone el ejecutor de lo que delega: Claude para el developer desde una sesión de Codex, con su motivo (E1)", async (t) => {
  const { startAgentSession, declareSubagentCapability } = await import("#agents/agents");
  const { nextAction } = await import("#work/next");
  const root = await project(t);
  await observe(root, "claude");
  await addAuthorizedWorkItem({ project: root, id: "UNIT-NEXT", goal: "Unit lista para delegar al developer", risk: "low", assignedRole: "developer",
    readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["ok"], tests: ["node --version"] });
  const session = await startAgentSession({ project: root, provider: "codex", sessionId: "codex-principal" });
  await declareSubagentCapability({ project: root, sessionId: session.session_id, state: "reported_available", runtime: "collaboration", evidence: ["Superficie simulada en la prueba"] });
  const payload = await nextAction({ project: root, sessionId: session.session_id });
  const delegation = payload.next?.delegation ?? payload.launch?.units?.[0]?.delegation;
  assert.ok(delegation, JSON.stringify(payload.next));
  assert.deepEqual([delegation.role, delegation.executor.provider, delegation.executor.surface], ["developer", "claude", "external-cli"]);
});
