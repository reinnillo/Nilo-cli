import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { readJson, writeJsonAtomic } from "#core/json";
import { startAgentSession } from "#agents/agents";
import { listExternalAgents, runExternalAgent } from "#agents/external-agents";
import { EXTERNAL_DEFAULTS, activePauses, externalConfigProblems, externalSettings, providerPause, providerStatePath, providersDirectory, readProviderState, recordProviderEnding } from "#agents/external-providers";
import { providerAccountMigration } from "#install/release-21-6-migration";
import { applyUpgrade } from "#install/migrations";
import { AUTHORIZE, answerQuestions, requireExternalConsent } from "#work/human-gate";
import { harnessArea } from "#work/harness-areas";
import { nextAction } from "#work/next";
import { addAuthorizedWorkItem } from "./support/planning.mjs";
import { fakeClis } from "./support/fake-cli.mjs";

const TASK = "Genera una imagen de portada para la pantalla de inicio";

async function project(t) {
  const directory = await mkdtemp(join(tmpdir(), "nilo providers "));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const created = join(directory, "proyecto");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Providers" }));
  const root = await resolveProject(created);
  await addAuthorizedWorkItem({ project: root, id: "UNIT-UI", goal: "Pantalla de inicio con su imagen", risk: "medium",
    readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["ok"], tests: ["node --version"] });
  await startAgentSession({ project: root, provider: "claude", sessionId: "S-claude" });
  await requireExternalConsent(root, "fixture", { provider: "codex", name: "Codex" }).catch(() => {});
  await answerQuestions(root, "fixture", [{ question_id: "Q-001", choice: AUTHORIZE }]);
  const clis = await fakeClis(directory, ["codex", "claude"]);
  const run = (env = {}) => runExternalAgent({ project: root, sessionId: "S-claude", initiative: "fixture", provider: "codex", task: TASK, env: { ...clis.env, ...env } });
  const runs = async () => ((await exists(join(root, ".Nilo", "runtime", "external"))) ? (await readdir(join(root, ".Nilo", "runtime", "external"))).filter((name) => name.startsWith("ext-")) : []);
  return { root, run, runs, ...clis };
}

test("tras un agotado, el proveedor queda en pausa hasta que vuelve su cupo: dos runs seguidos lanzan una sola vez", async (t) => {
  const data = await project(t);
  const exhausted = await data.run({ FAKE_CLI_ERROR: "exhausted" });
  assert.equal(exhausted.status, "EXHAUSTED");
  assert.equal(exhausted.provider_paused.reason, "EXHAUSTED");
  assert.equal(exhausted.provider_paused.until, exhausted.resets_at, "hasta cuando el proveedor dijo que vuelve");
  assert.match(exhausted.provider_paused.why, /Codex agotó el cupo .* hasta /);
  await rm(data.log("codex"));
  await assert.rejects(data.run(), /EXTERNAL-PROVIDER-PAUSED: Codex agotó el cupo.*No se creó ningún run/s);
  assert.equal(await exists(data.log("codex")), false, "no se lanzó: no gasta ni falla otra vez");
  assert.equal((await data.runs()).length, 1);

  // La pausa vence sola a su hora; un run completado la levanta.
  const state = await readProviderState(data.root, "codex");
  await writeJsonAtomic(providerStatePath(data.root, "codex"), { ...state, pause: { ...state.pause, until: new Date(Date.now() - 1000).toISOString() } });
  assert.equal(await providerPause(data.root, "codex"), null);
  const done = await data.run();
  assert.equal(done.status, "COMPLETED");
  assert.equal((await readProviderState(data.root, "codex")).pause, null);
});

test("sin hora de vuelta, la pausa de un agotado es la configurada (external.pause_minutes), y un fallo de la tarea no pausa", async (t) => {
  const data = await project(t);
  assert.deepEqual(await externalSettings(data.root), EXTERNAL_DEFAULTS);
  const config = harnessPaths(data.root).config;
  await writeFile(config, JSON.stringify({ ...(await readJson(config)), external: { pause_minutes: 5, max_attempts: 2 } }, null, 2));
  assert.deepEqual(await externalSettings(data.root), { pause_minutes: 5, max_attempts: 2 });
  const now = Date.parse("2026-11-11T10:00:00.000Z");
  const pause = await recordProviderEnding(data.root, { run_id: "ext-a1-abc123", provider: "codex", status: "EXHAUSTED", resets_at: null }, { now });
  assert.equal(pause.until, "2026-11-11T10:05:00.000Z");
  assert.match(pause.until_source, /pause_minutes \(5\)/);
  assert.equal((await providerPause(data.root, "codex", { now: now + 4 * 60_000 })).reason, "EXHAUSTED");
  assert.equal(await providerPause(data.root, "codex", { now: now + 6 * 60_000 }), null);
  // FAILED, TIMED_OUT o UNAVAILABLE dicen algo de la tarea o del servicio, no del cupo ni de la sesión.
  await recordProviderEnding(data.root, { run_id: "ext-a2-abc123", provider: "claude", status: "FAILED" });
  assert.equal((await readProviderState(data.root, "claude")).pause, null);
  assert.deepEqual(externalConfigProblems({ pause_minutes: 0 }), ["external.pause_minutes es un entero mayor que 0"]);
  assert.deepEqual(externalConfigProblems({ retries: 2 }), ["external.retries no es un campo suyo"]);
  assert.deepEqual(externalConfigProblems(undefined), []);
});

test("una sesión cerrada no vence por tiempo: la levanta una detección que la ve iniciada, y next y external:list dicen qué hace el propietario", async (t) => {
  const data = await project(t);
  const auth = await data.run({ FAKE_CLI_ERROR: "auth" });
  assert.equal(auth.status, "AUTH");
  assert.equal(auth.provider_paused.until, null);
  // Mucho después, con la sesión todavía cerrada: sigue en pausa y dice cómo iniciarla.
  const state = await readProviderState(data.root, "codex");
  await writeJsonAtomic(providerStatePath(data.root, "codex"), { ...state, pause: { ...state.pause, since: "2026-01-01T00:00:00.000Z" } });
  await assert.rejects(data.run({ FAKE_CLI_LOGGED_OUT: "1" }), /EXTERNAL-PROVIDER-PAUSED: la sesión de Codex .* \(`codex login`\)/);
  const listed = await listExternalAgents({ project: data.root, env: { ...data.env, FAKE_CLI_LOGGED_OUT: "1" } });
  assert.equal(listed.agents.find((agent) => agent.provider === "codex").pause.reason, "AUTH");
  const payload = await nextAction({ project: data.root, sessionId: "S-claude" });
  assert.deepEqual(payload.external_paused.map((entry) => [entry.provider, entry.reason]), [["codex", "AUTH"]]);
  assert.match(payload.external_paused[0].why, /hasta que el propietario la inicie \(`codex login`\)/);
  // El propietario la inició: la siguiente detección lo ve y levanta la pausa.
  const relisted = await listExternalAgents({ project: data.root, env: data.env });
  assert.equal(Object.hasOwn(relisted.agents.find((agent) => agent.provider === "codex"), "pause"), false);
  assert.equal((await data.run()).status, "COMPLETED");
});

test("el estado de un proveedor sólo lo escribe la CLI", () => {
  const area = harnessArea(".Nilo/runtime/external/providers/codex.json");
  assert.equal(area.id, "external-providers");
  assert.equal(area.writer, "cli");
  assert.match(area.reason(".Nilo/runtime/external/providers/codex.json"), /external:run/);
});

test("la pausa es de una cuenta: otra cuenta del mismo proveedor no la hereda, y next nombra la cuenta (R1, 21.6.0)", async (t) => {
  const data = await project(t);
  const now = Date.parse("2026-11-21T10:00:00.000Z");
  await recordProviderEnding(data.root, { run_id: "ext-a1-abc123", provider: "claude", account: "cuenta-a", status: "EXHAUSTED", resets_at: "2026-11-21T15:00:00.000Z" }, { now });
  assert.equal((await providerPause(data.root, "claude", { now, account: "cuenta-a" })).reason, "EXHAUSTED");
  assert.equal(await providerPause(data.root, "claude", { now, account: "cuenta-b" }), null, "otra cuenta de Claude no está en pausa");
  assert.equal(await providerPause(data.root, "claude", { now }), null, "ni la cuenta default");
  assert.equal(await exists(join(providersDirectory(data.root), "claude@cuenta-a.json")), true);
  assert.deepEqual((await activePauses(data.root, { now })).map((pause) => [pause.key, pause.reason]), [["claude:cuenta-a", "EXHAUSTED"]]);
  assert.throws(() => providerStatePath(data.root, "claude", "../fuera"), /PROVIDER-ACCOUNT-INVALID/);
});

test("upgrade lleva el estado de un proveedor a su cuenta default sin perder la pausa (R1, 21.6.0)", async (t) => {
  const data = await project(t);
  const legacy = join(providersDirectory(data.root), "codex.json");
  const until = new Date(Date.now() + 3_600_000).toISOString();
  await writeJsonAtomic(legacy, { provider: "codex", pause: { reason: "EXHAUSTED", run_id: "ext-a1-abc123", since: new Date().toISOString(), until } });
  const planned = await providerAccountMigration(data.root);
  assert.deepEqual(planned.targets.map((entry) => entry.relative_path), [".Nilo/runtime/external/providers/codex@default.json"]);
  assert.deepEqual(planned.retirements.map((entry) => entry.relative_path), [".Nilo/runtime/external/providers/codex.json"]);
  await applyUpgrade({ project: data.root, apply: true });
  assert.equal(await exists(legacy), false);
  const state = await readProviderState(data.root, "codex");
  assert.equal(state.account, "default");
  assert.equal((await providerPause(data.root, "codex")).until, until);
  assert.deepEqual((await providerAccountMigration(data.root)).targets, [], "una segunda pasada no tiene nada que mover");
});
